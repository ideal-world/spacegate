use spacegate_model::{PluginConfig, PluginInstanceId, SgRoute};

use super::Fs;
use crate::model::gateway::SgGateway;
use crate::service::config_format::ConfigFormat;
use crate::BoxError;

use crate::service::{InvalidConfigItem, PluginLoadReport, Retrieve, RouteLoadReport};

impl<F> Retrieve for Fs<F>
where
    F: ConfigFormat + Send + Sync,
{
    async fn retrieve_all_plugins(&self) -> Result<Vec<PluginConfig>, BoxError> {
        self.collect_plugin_configs().await
    }

    async fn retrieve_plugin(&self, id: &PluginInstanceId) -> Result<Option<PluginConfig>, BoxError> {
        self.read_plugin_config(id).await
    }

    async fn retrieve_plugin_report(&self) -> Result<PluginLoadReport, BoxError> {
        let mut report = PluginLoadReport::default();
        let mut directory = match tokio::fs::read_dir(self.plugin_dir()).await {
            Ok(directory) => directory,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(report),
            Err(error) => return Err(error.into()),
        };
        while let Some(entry) = directory.next_entry().await? {
            let path = entry.path();
            if !entry.file_type().await?.is_file() || path.extension() != Some(self.format.extension()) {
                continue;
            }
            let stem = path.file_stem().and_then(std::ffi::OsStr::to_str).ok_or("invalid plugin file name")?;
            let id = PluginInstanceId::from_file_stem(stem);
            let bytes = tokio::fs::read(path).await?;
            match self.format.de(&bytes).and_then(|value| crate::service::decode_stored_plugin_config(&id, value, false)) {
                Ok(plugin) => report.plugins.push(plugin),
                Err(error) => report.invalid_plugins.push(InvalidConfigItem {
                    name: id.to_string(),
                    error: error.to_string(),
                }),
            }
        }
        let config: spacegate_model::Config = self.format.de(&tokio::fs::read(self.entrance_config_path()).await?)?;
        for plugin in config.plugins.into_config_vec() {
            if !report.plugins.iter().any(|stored| stored.id == plugin.id) && !report.invalid_plugins.iter().any(|stored| stored.name == plugin.id.to_string()) {
                report.plugins.push(plugin);
            }
        }
        Ok(report)
    }

    async fn retrieve_config_item_gateway(&self, gateway_name: &str) -> Result<Option<SgGateway>, BoxError> {
        if let Some(item) = self.read_gateway_config(gateway_name).await? {
            return Ok(Some(item.gateway));
        }
        let config: spacegate_model::Config = self.format.de(&tokio::fs::read(self.entrance_config_path()).await?)?;
        Ok(config.gateways.get(gateway_name).map(|item| item.gateway.clone()))
    }

    async fn retrieve_config_item_route(&self, gateway_name: &str, route_name: &str) -> Result<Option<SgRoute>, BoxError> {
        let mut report = self.retrieve_config_item_route_report(gateway_name).await?;
        if let Some(issue) = report.invalid_routes.into_iter().find(|issue| issue.name == route_name) {
            return Err(Box::new(issue));
        }
        Ok(report.routes.remove(route_name))
    }

    async fn retrieve_config_item_route_names(&self, name: &str) -> Result<Vec<String>, BoxError> {
        let report = self.retrieve_config_item_route_report(name).await?;
        Ok(report.routes.into_keys().chain(report.invalid_routes.into_iter().map(|issue| issue.name)).collect())
    }

    async fn retrieve_config_item_route_report(&self, name: &str) -> Result<RouteLoadReport, BoxError> {
        let mut report = RouteLoadReport::default();
        let config: spacegate_model::Config = self.format.de(&tokio::fs::read(self.entrance_config_path()).await?)?;
        if let Some(item) = config.gateways.get(name) {
            report.routes = item.routes.clone();
        }
        if let Some(item) = self.read_gateway_config(name).await? {
            report.routes.extend(item.routes);
        }
        let mut directory = match tokio::fs::read_dir(self.routes_dir(name)).await {
            Ok(directory) => Some(directory),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        if let Some(directory) = &mut directory {
            while let Some(entry) = directory.next_entry().await? {
                let path = entry.path();
                if path.extension() != Some(self.format.extension()) || !entry.file_type().await?.is_file() {
                    continue;
                }
                let route_name = path.file_stem().and_then(std::ffi::OsStr::to_str).ok_or("invalid route file name")?.to_string();
                let bytes = tokio::fs::read(&path).await?;
                match self.format.de::<SgRoute>(&bytes) {
                    Ok(route) => {
                        report.routes.insert(route_name, route);
                    }
                    Err(error) => {
                        report.routes.remove(&route_name);
                        report.invalid_routes.push(InvalidConfigItem {
                            name: route_name,
                            error: error.to_string(),
                        });
                    }
                }
            }
        }
        let mut valid = std::collections::BTreeMap::new();
        for (route_name, route) in report.routes {
            match crate::service::validate_route(name, &route_name, &route) {
                Ok(()) => {
                    valid.insert(route_name, route);
                }
                Err(error) => report.invalid_routes.push(InvalidConfigItem {
                    name: route_name,
                    error: error.to_string(),
                }),
            }
        }
        report.routes = valid;
        Ok(report)
    }

    async fn retrieve_config_names(&self) -> Result<Vec<String>, BoxError> {
        let config: spacegate_model::Config = self.format.de(&tokio::fs::read(self.entrance_config_path()).await?)?;
        let mut names = config.gateways.into_keys().collect::<std::collections::BTreeSet<_>>();
        let mut directory = match tokio::fs::read_dir(self.gateway_dir()).await {
            Ok(directory) => directory,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(names.into_iter().collect()),
            Err(error) => return Err(error.into()),
        };
        while let Some(entry) = directory.next_entry().await? {
            let path = entry.path();
            if entry.file_type().await?.is_dir() || path.extension() == Some(self.format.extension()) {
                names.insert(path.file_stem().and_then(std::ffi::OsStr::to_str).ok_or("invalid gateway file name")?.to_string());
            }
        }
        Ok(names.into_iter().collect())
    }

    async fn retrieve_config(&self) -> Result<spacegate_model::Config, BoxError> {
        self.retrieve_cached(Clone::clone).await
    }

    async fn retrieve_plugins_by_code(&self, code: &str) -> Result<Vec<PluginConfig>, BoxError> {
        Ok(self.collect_plugin_configs().await?.into_iter().filter(|config| config.id.code == code).collect())
    }
}
