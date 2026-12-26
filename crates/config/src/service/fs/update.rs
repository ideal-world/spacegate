use spacegate_model::{Config, ConfigItem, PluginConfig, SgGateway, SgRoute};

use crate::{
    service::{config_format::ConfigFormat, encode_stored_plugin_config, Update},
    BoxError,
};

use super::Fs;

impl<F> Update for Fs<F>
where
    F: ConfigFormat + Send + Sync,
{
    async fn update_plugin(&self, config: PluginConfig) -> Result<(), BoxError> {
        crate::service::validate_plugin(&config)?;
        // 仅更新单个插件 JSON，避免 modify_cached 清空整棵配置树（Docker 共享挂载会 EBUSY/EROFS）
        tokio::fs::create_dir_all(self.plugin_dir()).await?;
        let path = self.plugin_path(&config.id);
        let b_spec = self.format.ser(&encode_stored_plugin_config(config)?)?;
        tokio::fs::write(&path, &b_spec).await?;
        Ok(())
    }
    async fn update_config_item_gateway(&self, gateway_name: &str, gateway: SgGateway) -> Result<(), BoxError> {
        crate::service::validate_gateway(gateway_name, &gateway)?;
        let Some(path) = self.existing_gateway_config_path(gateway_name) else {
            return Err("item not exists".into());
        };
        let config = ConfigItem {
            gateway,
            routes: Default::default(),
        };
        tokio::fs::write(path, self.format.ser(&config)?).await?;
        Ok(())
    }
    async fn update_config_item_route(&self, gateway_name: &str, route_name: &str, route: SgRoute) -> Result<(), BoxError> {
        crate::service::validate_route(gateway_name, route_name, &route)?;
        if self.existing_gateway_config_path(gateway_name).is_none() {
            return Err("item not exists".into());
        }
        let path = self.route_path(gateway_name, route_name);
        if !path.exists() {
            return Err("route not exists".into());
        }
        tokio::fs::write(path, self.format.ser(&route)?).await?;
        Ok(())
    }

    async fn update_config_item(&self, gateway_name: &str, item: ConfigItem) -> Result<(), BoxError> {
        crate::service::validate_item(gateway_name, &item)?;
        self.modify_cached(|config| {
            if let Some(prev_item) = config.gateways.get_mut(gateway_name) {
                *prev_item = item;
                Ok(())
            } else {
                Err("item not exists".into())
            }
        })
        .await
    }
    async fn update_config(&self, config: Config) -> Result<(), BoxError> {
        crate::service::validate_config(&config)?;
        self.modify_cached(|prev_config| {
            *prev_config = config;
            Ok(())
        })
        .await
    }
}
