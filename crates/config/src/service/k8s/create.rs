use k8s_gateway_api::Gateway;
use k8s_openapi::api::core::v1::Secret;
use kube::{api::PostParams, Api};
use spacegate_model::{
    ext::k8s::crd::{http_spaceroute, mcp_route, sg_filter::SgFilter},
    BoxError, PluginConfig,
};

use crate::{
    service::{Create, Update},
    BoxResult,
};

use super::{
    convert::{filter_k8s_conv::PluginIdConv as _, gateway_k8s_conv::SgGatewayConv as _, route_k8s_conv::KubeRoute, route_k8s_conv::SgRouteK8sConv as _, ToTarget as _},
    K8s,
};

impl Create for K8s {
    async fn create_config_item_gateway(&self, gateway_name: &str, gateway: crate::model::SgGateway) -> BoxResult<()> {
        crate::service::validate_gateway(gateway_name, &gateway)?;
        let (gateway, secret, plugin_ids) = gateway.to_kube_gateway(&self.namespace, &self.gateway_class_name);

        let gateway_api: Api<Gateway> = self.get_namespace_api();
        gateway_api.create(&PostParams::default(), &gateway).await?;

        if let Some(secret) = secret {
            let secret_api: Api<Secret> = self.get_namespace_api();
            secret_api.create(&PostParams::default(), &secret).await?;
        }

        for binding in plugin_ids {
            binding.id.add_filter_target(gateway.to_target_ref(), binding.priority, self).await?;
        }

        Ok(())
    }

    async fn create_config_item_route(&self, gateway_name: &str, route_name: &str, route: crate::model::SgRoute) -> BoxResult<()> {
        crate::service::validate_route(gateway_name, route_name, &route)?;
        let route = route.to_kube_route(gateway_name, route_name, &self.namespace);
        let target_ref = route.to_target_ref();
        match &route {
            KubeRoute::Http(http_spaceroute, _) => {
                let http_spaceroute_api: Api<http_spaceroute::HttpSpaceroute> = self.get_namespace_api();
                http_spaceroute_api.create(&PostParams::default(), http_spaceroute).await?;
            }
            KubeRoute::Mcp(mcp_route, _) => {
                let mcp_route_api: Api<mcp_route::McpRoute> = self.get_namespace_api();
                mcp_route_api.create(&PostParams::default(), mcp_route).await?;
            }
        }

        for binding in route.into_plugin_bindings() {
            binding.id.add_filter_target(target_ref.clone(), binding.priority, self).await?;
        }

        Ok(())
    }

    async fn create_plugin(&self, config: PluginConfig) -> Result<(), BoxError> {
        crate::service::validate_plugin(&config)?;
        let filter = config.id.to_singe_filter(config.spec, config.display_name, None, &self.namespace);

        if let Some(filter) = filter {
            let filter_api: Api<SgFilter> = self.get_namespace_api();
            if filter_api.get_opt(&filter.name).await?.is_none() {
                filter_api.create(&PostParams::default(), &filter.into()).await?;
            } else {
                // do update
                self.update_plugin(PluginConfig {
                    id: spacegate_model::PluginInstanceId::extract_from_filter(&filter.filter, &filter.name),
                    display_name: filter.filter.display_name,
                    spec: filter.filter.config,
                })
                .await?;
            }
        }
        Ok(())
    }
}
