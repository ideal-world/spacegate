use std::{collections::BTreeMap, hash::Hasher};

use k8s_gateway_api::{Gateway, GatewaySpec, GatewayTlsConfig, Listener, SecretObjectReference};
use k8s_openapi::{api::core::v1::Secret, ByteString};
use kube::{api::ObjectMeta, ResourceExt};
use spacegate_model::{ext::k8s::helper_struct::SgTargetKind, ObservabilityConfig, PluginBinding};

use crate::{ext::k8s::crd::sg_filter::K8sSgFilterSpecTargetRef, service::k8s::K8s, SgGateway, SgParameters};

use super::ToTarget;
pub(crate) trait SgGatewayConv {
    fn to_kube_gateway(self, namespace: &str, gateway_class_name: &str) -> (Gateway, Option<Secret>, Vec<PluginBinding>);
}
impl SgGatewayConv for SgGateway {
    fn to_kube_gateway(self, namespace: &str, gateway_class_name: &str) -> (Gateway, Option<Secret>, Vec<PluginBinding>) {
        let mut secret = None;

        let gateway = Gateway {
            metadata: ObjectMeta {
                annotations: Some(self.parameters.into_kube_gateway()),
                labels: None,
                name: Some(self.name.clone()),
                namespace: Some(namespace.to_string()),
                owner_references: None,
                self_link: None,
                ..Default::default()
            },
            spec: GatewaySpec {
                gateway_class_name: gateway_class_name.to_string(),
                listeners: self
                    .listeners
                    .into_iter()
                    .map(|l| Listener {
                        name: l.name,
                        hostname: l.hostname,
                        port: l.port,
                        protocol: l.protocol.to_string(),
                        tls: match l.protocol {
                            crate::SgProtocolConfig::Http => None,
                            crate::SgProtocolConfig::Https { tls } => {
                                let key = tls.key.trim().as_bytes();
                                let cert = tls.cert.trim().as_bytes();
                                let mut hasher = std::hash::DefaultHasher::new();
                                hasher.write(key);
                                let name = format!("{:016x}", hasher.finish());
                                secret = Some(Secret {
                                    metadata: ObjectMeta {
                                        name: Some(name.clone()),
                                        namespace: Some(namespace.to_string()),
                                        ..Default::default()
                                    },
                                    type_: Some("kubernetes.io/tls".to_string()),
                                    data: Some(BTreeMap::from([
                                        ("tls.key".to_string(), ByteString(key.to_vec())),
                                        ("tls.crt".to_string(), ByteString(cert.to_vec())),
                                    ])),
                                    ..Default::default()
                                });
                                Some(GatewayTlsConfig {
                                    mode: Some(tls.mode.to_pascal_case().to_string()),
                                    certificate_refs: Some(vec![SecretObjectReference {
                                        kind: Some("Secret".to_string()),
                                        name,
                                        namespace: Some(namespace.to_string()),
                                        ..Default::default()
                                    }]),
                                    options: Some(BTreeMap::from([(K8s::HTTP2_KEY.to_string(), tls.http2.unwrap_or_default().to_string())])),
                                })
                            }
                            _ => None,
                        },
                        allowed_routes: None,
                    })
                    .collect(),
                addresses: None,
            },
            status: None,
        };

        (gateway, secret, self.plugins)
    }
}

pub trait SgParametersConv {
    fn from_kube_gateway(gateway: &Gateway) -> Self;
    fn into_kube_gateway(self) -> BTreeMap<String, String>;
}

impl SgParametersConv for SgParameters {
    fn into_kube_gateway(self) -> BTreeMap<String, String> {
        let mut ann = BTreeMap::new();
        if let Some(redis_url) = self.redis_url {
            ann.insert(crate::constants::GATEWAY_ANNOTATION_REDIS_URL.to_string(), redis_url);
        }
        if let Some(max_size) = self.redis_pool_max_size {
            ann.insert(crate::constants::GATEWAY_ANNOTATION_REDIS_POOL_MAX_SIZE.to_string(), max_size.to_string());
        }
        if let Some(wait_timeout_ms) = self.redis_pool_wait_timeout_ms {
            ann.insert(crate::constants::GATEWAY_ANNOTATION_REDIS_POOL_WAIT_TIMEOUT_MS.to_string(), wait_timeout_ms.to_string());
        }
        if let Some(create_timeout_ms) = self.redis_pool_create_timeout_ms {
            ann.insert(crate::constants::GATEWAY_ANNOTATION_REDIS_POOL_CREATE_TIMEOUT_MS.to_string(), create_timeout_ms.to_string());
        }
        if let Some(recycle_timeout_ms) = self.redis_pool_recycle_timeout_ms {
            ann.insert(
                crate::constants::GATEWAY_ANNOTATION_REDIS_POOL_RECYCLE_TIMEOUT_MS.to_string(),
                recycle_timeout_ms.to_string(),
            );
        }
        if let Some(log_level) = self.log_level {
            ann.insert(crate::constants::GATEWAY_ANNOTATION_LOG_LEVEL.to_string(), log_level);
        }
        if let Some(lang) = self.lang {
            ann.insert(crate::constants::GATEWAY_ANNOTATION_LANGUAGE.to_string(), lang);
        }
        if let Some(ignore_tls_verification) = self.ignore_tls_verification {
            ann.insert(
                crate::constants::GATEWAY_ANNOTATION_IGNORE_TLS_VERIFICATION.to_string(),
                ignore_tls_verification.to_string(),
            );
        }
        if let Some(enable_x_request_id) = self.enable_x_request_id {
            ann.insert(crate::constants::GATEWAY_ANNOTATION_ENABLE_X_REQUEST_ID.to_string(), enable_x_request_id.to_string());
        }
        if self.observability.enabled {
            ann.insert(crate::constants::GATEWAY_ANNOTATION_OTEL_ENABLED.to_string(), self.observability.enabled.to_string());
            ann.insert(crate::constants::GATEWAY_ANNOTATION_OTEL_SERVICE_NAME.to_string(), self.observability.service_name);
            ann.insert(crate::constants::GATEWAY_ANNOTATION_OTEL_ENDPOINT.to_string(), self.observability.otlp_endpoint);
            ann.insert(crate::constants::GATEWAY_ANNOTATION_OTEL_PROTOCOL.to_string(), self.observability.protocol.to_string());
            ann.insert(
                crate::constants::GATEWAY_ANNOTATION_OTEL_TRACES_ENABLED.to_string(),
                self.observability.traces.enabled.to_string(),
            );
            ann.insert(
                crate::constants::GATEWAY_ANNOTATION_OTEL_TRACES_SAMPLE_RATIO.to_string(),
                self.observability.traces.sample_ratio.to_string(),
            );
            ann.insert(
                crate::constants::GATEWAY_ANNOTATION_OTEL_METRICS_ENABLED.to_string(),
                self.observability.metrics.enabled.to_string(),
            );
            ann.insert(
                crate::constants::GATEWAY_ANNOTATION_OTEL_METRICS_EXPORT_INTERVAL_MS.to_string(),
                self.observability.metrics.export_interval_ms.to_string(),
            );
            ann.insert(
                crate::constants::GATEWAY_ANNOTATION_OTEL_LOGS_ENABLED.to_string(),
                self.observability.logs.enabled.to_string(),
            );
            ann.insert(crate::constants::GATEWAY_ANNOTATION_OTEL_LOGS_LEVEL.to_string(), self.observability.logs.level);
        }
        ann
    }

    fn from_kube_gateway(gateway: &Gateway) -> Self {
        let gateway_annotations = gateway.metadata.annotations.clone();
        if let Some(gateway_annotations) = gateway_annotations {
            let mut observability = ObservabilityConfig {
                enabled: gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_OTEL_ENABLED).and_then(|v| v.parse::<bool>().ok()).unwrap_or_default(),
                service_name: gateway_annotations
                    .get(crate::constants::GATEWAY_ANNOTATION_OTEL_SERVICE_NAME)
                    .cloned()
                    .unwrap_or_else(|| ObservabilityConfig::default().service_name),
                otlp_endpoint: gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_OTEL_ENDPOINT).cloned().unwrap_or_else(|| ObservabilityConfig::default().otlp_endpoint),
                protocol: gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_OTEL_PROTOCOL).and_then(|v| v.parse().ok()).unwrap_or_default(),
                ..Default::default()
            };
            observability.traces.enabled =
                gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_OTEL_TRACES_ENABLED).and_then(|v| v.parse::<bool>().ok()).unwrap_or_default();
            observability.traces.sample_ratio = gateway_annotations
                .get(crate::constants::GATEWAY_ANNOTATION_OTEL_TRACES_SAMPLE_RATIO)
                .and_then(|v| v.parse::<f64>().ok())
                .unwrap_or_else(|| ObservabilityConfig::default().traces.sample_ratio);
            observability.metrics.enabled =
                gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_OTEL_METRICS_ENABLED).and_then(|v| v.parse::<bool>().ok()).unwrap_or_default();
            observability.metrics.export_interval_ms = gateway_annotations
                .get(crate::constants::GATEWAY_ANNOTATION_OTEL_METRICS_EXPORT_INTERVAL_MS)
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or_else(|| ObservabilityConfig::default().metrics.export_interval_ms);
            observability.logs.enabled = gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_OTEL_LOGS_ENABLED).and_then(|v| v.parse::<bool>().ok()).unwrap_or_default();
            observability.logs.level =
                gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_OTEL_LOGS_LEVEL).cloned().unwrap_or_else(|| ObservabilityConfig::default().logs.level);
            SgParameters {
                redis_url: gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_REDIS_URL).map(|v| v.to_string()),
                redis_pool_max_size: gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_REDIS_POOL_MAX_SIZE).and_then(|v| v.parse::<usize>().ok()),
                redis_pool_wait_timeout_ms: gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_REDIS_POOL_WAIT_TIMEOUT_MS).and_then(|v| v.parse::<u64>().ok()),
                redis_pool_create_timeout_ms: gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_REDIS_POOL_CREATE_TIMEOUT_MS).and_then(|v| v.parse::<u64>().ok()),
                redis_pool_recycle_timeout_ms: gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_REDIS_POOL_RECYCLE_TIMEOUT_MS).and_then(|v| v.parse::<u64>().ok()),
                log_level: gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_LOG_LEVEL).map(|v| v.to_string()),
                lang: gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_LANGUAGE).map(|v| v.to_string()),
                ignore_tls_verification: gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_IGNORE_TLS_VERIFICATION).and_then(|v| v.parse::<bool>().ok()),
                enable_x_request_id: gateway_annotations.get(crate::constants::GATEWAY_ANNOTATION_ENABLE_X_REQUEST_ID).and_then(|v| v.parse::<bool>().ok()),
                observability,
            }
        } else {
            SgParameters {
                redis_url: None,
                redis_pool_max_size: None,
                redis_pool_wait_timeout_ms: None,
                redis_pool_create_timeout_ms: None,
                redis_pool_recycle_timeout_ms: None,
                log_level: None,
                lang: None,
                ignore_tls_verification: None,
                enable_x_request_id: None,
                observability: Default::default(),
            }
        }
    }
}

impl ToTarget for Gateway {
    fn to_target_ref(&self) -> K8sSgFilterSpecTargetRef {
        K8sSgFilterSpecTargetRef {
            kind: SgTargetKind::Gateway.into(),
            name: self.name_any(),
            namespace: self.namespace(),
            priority: 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::SgGatewayConv;
    use crate::{PluginBinding, PluginInstanceName, SgGateway};

    #[test]
    fn gateway_conversion_uses_configured_gateway_class() {
        let gateway = SgGateway {
            name: "example-gateway".to_string(),
            ..Default::default()
        };

        let (gateway, _, _) = gateway.to_kube_gateway("example-system", "example-spacegate");

        assert_eq!(gateway.spec.gateway_class_name, "example-spacegate");
    }

    #[test]
    fn gateway_conversion_preserves_plugin_binding_priority() {
        let gateway = SgGateway {
            plugins: vec![PluginBinding::new("wasm", PluginInstanceName::named("auth"), 100)],
            ..Default::default()
        };

        let (_, _, bindings) = gateway.to_kube_gateway("default", "spacegate");

        assert_eq!(bindings[0].priority, 100);
    }
}
