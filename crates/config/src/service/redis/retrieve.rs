use std::collections::HashMap;

use super::{decode_plugin_config_entry, decode_plugin_config_value, Redis, CONF_GATEWAY_KEY, CONF_HTTP_ROUTE_KEY, CONF_PLUGIN_KEY};
use crate::{
    model::{SgGateway, SgRoute},
    service::config_format::ConfigFormat,
    BoxResult,
};
use redis::AsyncCommands as _;
use spacegate_model::{PluginConfig, PluginInstanceId};

use crate::service::{InvalidConfigItem, PluginLoadReport, Retrieve};

impl<F> Retrieve for Redis<F>
where
    F: ConfigFormat + Send + Sync,
{
    async fn retrieve_config_item_gateway(&self, gateway_name: &str) -> BoxResult<Option<SgGateway>> {
        let gateway_config: Option<String> = self.get_con().await?.hget(CONF_GATEWAY_KEY, gateway_name).await?;
        gateway_config.map(|config| self.format.de::<SgGateway>(config.as_bytes()).map_err(|e| format!("[SG.Config] Gateway Config parse error {}", e).into())).transpose()
    }

    async fn retrieve_config_item_route(&self, gateway_name: &str, route_name: &str) -> BoxResult<Option<SgRoute>> {
        let http_route_config: Option<Vec<u8>> = self.get_con().await?.hget(format!("{CONF_HTTP_ROUTE_KEY}{}", gateway_name), route_name).await?;
        http_route_config
            .map(|config| {
                self.format.de::<SgRoute>(&config).map_err(|error| -> spacegate_model::BoxError {
                    Box::new(crate::service::InvalidConfigItem {
                        name: route_name.into(),
                        error: error.to_string(),
                    })
                })
            })
            .transpose()
    }

    async fn retrieve_config_item_route_names(&self, name: &str) -> BoxResult<Vec<String>> {
        Ok(self.get_con().await?.hkeys(format!("{CONF_HTTP_ROUTE_KEY}{}", name)).await?)
    }

    async fn retrieve_config_names(&self) -> BoxResult<Vec<String>> {
        let gateway_configs: HashMap<String, String> = self.get_con().await?.hgetall(CONF_GATEWAY_KEY).await?;

        let gateway_names = gateway_configs.into_keys().collect();
        Ok(gateway_names)
    }

    async fn retrieve_all_plugins(&self) -> BoxResult<Vec<PluginConfig>> {
        let report = self.retrieve_plugin_report().await?;
        if let Some(issue) = report.invalid_plugins.into_iter().next() {
            return Err(Box::new(issue));
        }
        Ok(report.plugins)
    }

    async fn retrieve_plugin_report(&self) -> BoxResult<PluginLoadReport> {
        let values: HashMap<String, Vec<u8>> = self.get_con().await?.hgetall(CONF_PLUGIN_KEY).await?;
        let mut report = PluginLoadReport::default();
        for (key, value) in values {
            match self.format.de(&value).and_then(|value| decode_plugin_config_entry(&key, value)) {
                Ok(plugin) => report.plugins.push(plugin),
                Err(error) => report.invalid_plugins.push(InvalidConfigItem {
                    name: key,
                    error: error.to_string(),
                }),
            }
        }
        Ok(report)
    }

    async fn retrieve_plugin(&self, id: &PluginInstanceId) -> BoxResult<Option<PluginConfig>> {
        let plugin_config: Option<Vec<u8>> = self.get_con().await?.hget(CONF_PLUGIN_KEY, id.to_string()).await?;
        plugin_config
            .map(|config| {
                self.format.de(&config).and_then(|value| decode_plugin_config_value(id, value)).map_err(|error| -> spacegate_model::BoxError {
                    Box::new(InvalidConfigItem {
                        name: id.to_string(),
                        error: error.to_string(),
                    })
                })
            })
            .transpose()
    }

    async fn retrieve_plugins_by_code(&self, code: &str) -> Result<Vec<PluginConfig>, spacegate_model::BoxError> {
        Ok(self.retrieve_all_plugins().await?.into_iter().filter(|config| config.id.code == code).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncWriteExt, BufReader},
        net::TcpListener,
    };

    #[tokio::test]
    async fn route_report_separates_binary_decode_failure_from_storage_error() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend = Redis::new(format!("redis://{}/", server.local_addr().unwrap()), crate::service::config_format::Json::default()).unwrap();
        let failed = Arc::new(AtomicBool::new(false));
        let task = tokio::spawn({
            let failed = failed.clone();
            async move {
                while let Ok((socket, _)) = server.accept().await {
                    let failed = failed.clone();
                    tokio::spawn(async move {
                        let mut reader = BufReader::new(socket);
                        while let Some(parts) = super::super::listen::tests::command(&mut reader).await {
                            let response = match parts[0].to_uppercase().as_str() {
                                "HKEYS" => b"*2\r\n$4\r\ngood\r\n$3\r\nbad\r\n".to_vec(),
                                "HGET" if failed.load(Ordering::SeqCst) => b"-ERR storage read failed\r\n".to_vec(),
                                "HGET" => {
                                    let bytes = if parts[2] == "good" {
                                        serde_json::to_vec(&spacegate_model::SgHttpRoute::<spacegate_model::PluginBinding> {
                                            route_name: "good".into(),
                                            ..Default::default()
                                        })
                                        .unwrap()
                                    } else {
                                        vec![255]
                                    };
                                    let mut response = format!("${}\r\n", bytes.len()).into_bytes();
                                    response.extend(bytes);
                                    response.extend(b"\r\n");
                                    response
                                }
                                "PING" => b"+PONG\r\n".to_vec(),
                                _ => b"+OK\r\n".to_vec(),
                            };
                            reader.get_mut().write_all(&response).await.unwrap();
                        }
                    });
                }
            }
        });
        let report = backend.retrieve_config_item_route_report("edge").await.unwrap();
        assert!(report.routes.contains_key("good"));
        assert_eq!(report.invalid_routes[0].name, "bad");
        assert!(backend.retrieve_config_item_all_routes("edge").await.is_err());
        failed.store(true, Ordering::SeqCst);
        let error = backend.retrieve_config_item_route_report("edge").await.unwrap_err();
        assert!(!error.is::<InvalidConfigItem>());
        task.abort();
    }

    #[tokio::test]
    async fn malformed_plugin_surfaces_in_by_code_and_structured_report() {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend = Redis::new(format!("redis://{}/", server.local_addr().unwrap()), crate::service::config_format::Json::default()).unwrap();
        let task = tokio::spawn(async move {
            while let Ok((socket, _)) = server.accept().await {
                tokio::spawn(async move {
                    let mut reader = BufReader::new(socket);
                    while let Some(parts) = super::super::listen::tests::command(&mut reader).await {
                        let response: &[u8] = match parts[0].to_uppercase().as_str() {
                            "HGETALL" => b"*2\r\n$8\r\nauth-n-a\r\n$8\r\nnot-json\r\n",
                            "PING" => b"+PONG\r\n",
                            _ => b"+OK\r\n",
                        };
                        reader.get_mut().write_all(response).await.unwrap();
                    }
                });
            }
        });
        assert!(backend.retrieve_plugins_by_code("auth").await.is_err());
        let report = backend.retrieve_plugin_report().await.unwrap();
        assert!(report.plugins.is_empty());
        assert_eq!(report.invalid_plugins[0].name, "auth-n-a");
        task.abort();
    }
}
