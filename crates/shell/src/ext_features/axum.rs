use spacegate_config::service::ListenEvent;
use spacegate_ext_axum::axum::{self, http, routing::post, Extension, Json, Router};
use tokio::sync::mpsc::Sender;
#[derive(Debug, Clone)]
pub struct App {
    pub listen_event_tx: Sender<ListenEvent>,
}
/// Axum Api Router
pub fn shell_routers(router: Router) -> Router {
    router.nest("/control", control_routes()).route("/health", axum::routing::get(axum::Json(true))).fallback(axum::routing::any(axum::response::Html(
        axum::body::Bytes::from_static(include_bytes!("./axum/static_resource/web-server-index.html")),
    )))
}

pub fn control_routes() -> Router {
    let router = Router::new()
        .route("/push_event", post(event))
        .route("/observability", axum::routing::get(observability))
        .route("/config-status", axum::routing::get(|| async { Json(crate::config::config_status_snapshot()) }));
    #[cfg(feature = "plugin-dylib")]
    let router = router.route("/reload_dylibs", post(reload_dylibs));
    router
}

#[cfg(feature = "plugin-dylib")]
/// 显式触发原生动态插件目录重载的两阶段接口（带二次确认与风险提示）：
/// - 第一阶段（不传 body 或 `confirm=false`）：仅做静态预检（不调用 `dlopen`），返回候选清单、风险提示和一次性 `confirm_token`；
/// - 第二阶段（传 `confirm=true` 与匹配的 `confirm_token`）：校验文件未在确认窗口被篡改后执行增量加载。
async fn reload_dylibs(body: axum::body::Bytes) -> (http::StatusCode, Json<spacegate_plugin::dynamic::DylibReloadResponse>) {
    use spacegate_plugin::dynamic::{DylibConfirmError, DylibReloadRequest, DylibReloadResponse};

    let req: DylibReloadRequest = if body.iter().all(u8::is_ascii_whitespace) {
        DylibReloadRequest::default()
    } else {
        match spacegate_plugin::serde_json::from_slice(&body) {
            Ok(parsed) => parsed,
            Err(err) => {
                return (
                    http::StatusCode::BAD_REQUEST,
                    Json(DylibReloadResponse {
                        executed: false,
                        requires_confirmation: true,
                        preview: None,
                        report: None,
                        error: Some(format!("invalid JSON body: {err}")),
                    }),
                );
            }
        }
    };

    let repo = spacegate_plugin::PluginRepository::global();
    if !req.confirm {
        let preview = repo.preview_dylib_reload();
        return (
            http::StatusCode::OK,
            Json(DylibReloadResponse {
                executed: false,
                requires_confirmation: true,
                preview: Some(preview),
                report: None,
                error: None,
            }),
        );
    }

    let token = req.confirm_token.as_deref().unwrap_or("");
    match repo.confirm_reload_dylib_dirs(token) {
        Ok(report) => (
            http::StatusCode::OK,
            Json(DylibReloadResponse {
                executed: true,
                requires_confirmation: false,
                preview: None,
                report: Some(report),
                error: None,
            }),
        ),
        Err(err) => {
            let status = match err {
                DylibConfirmError::MissingOrInvalidToken => http::StatusCode::BAD_REQUEST,
                DylibConfirmError::TokenExpired | DylibConfirmError::CandidatesChanged => http::StatusCode::CONFLICT,
            };
            (
                status,
                Json(DylibReloadResponse {
                    executed: false,
                    requires_confirmation: true,
                    preview: None,
                    report: None,
                    error: Some(err.to_string()),
                }),
            )
        }
    }
}

/// 仅返回本进程的脱敏生效值，管理端通过已有实例发现地址读取。
async fn observability() -> Json<spacegate_config::model::GatewayObservabilityRuntime> {
    let mut gateways =
        crate::server::RunningSgGateway::global_store().lock().expect("gateway store lock").values().map(|gateway| gateway.gateway_name.to_string()).collect::<Vec<_>>();
    gateways.sort();
    Json(spacegate_config::model::GatewayObservabilityRuntime {
        gateways,
        observability: crate::observability::runtime_snapshot(),
    })
}

pub struct HttpEventListener {}

pub async fn event(state: Extension<App>, event: Json<ListenEvent>) -> Result<(), http::StatusCode> {
    let send_result = state.listen_event_tx.send(event.0).await;
    if let Err(_e) = send_result {
        Err(http::StatusCode::INTERNAL_SERVER_ERROR)
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn config_status_returns_structured_diagnostics_and_health_remains_compatible() {
        let _guard = crate::config::TEST_CONFIG_LOCK.lock().await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            axum::serve(listener, shell_routers(Router::new())).await.unwrap();
        });
        let status = reqwest::get(format!("http://{address}/control/config-status")).await.unwrap();
        assert_eq!(status.status(), 200);
        let body = status.text().await.unwrap();
        let snapshot: spacegate_plugin::serde_json::Value = spacegate_plugin::serde_json::from_str(&body).unwrap();
        assert!(snapshot.get("degraded").is_some() && snapshot.get("listener").is_some() && snapshot.get("gateways").is_some());
        assert_eq!(reqwest::get(format!("http://{address}/health")).await.unwrap().text().await.unwrap(), "true");
        task.abort();
    }

    /// 页面只能得到进程已初始化的快照，不能读取保存值或当前环境来冒充生效值。
    #[tokio::test]
    async fn runtime_observability_is_frozen_and_redacts_endpoint_credentials() {
        let _guard = crate::config::TEST_CONFIG_LOCK.lock().await;
        let mut config = spacegate_config::model::ObservabilityConfig::default();
        config.service_name = "runtime-service".into();
        config.otlp_endpoint = "https://user:private@collector:4317/otlp?token=private#private".into();
        crate::observability::init(&config);
        // 再次初始化不得把页面显示值换成尚未生效的新配置。
        config.service_name = "not-applied".into();
        crate::observability::init(&config);
        let mut item = spacegate_config::model::ConfigItem::default();
        item.gateway.name = "runtime-served".into();
        let gateway = crate::server::RunningSgGateway::create(item, tokio_util::sync::CancellationToken::new()).unwrap();
        crate::server::RunningSgGateway::global_save("saved-config-key", gateway);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/control/observability", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            axum::serve(listener, shell_routers(Router::new())).await.unwrap();
        });
        let response = reqwest::get(url).await.unwrap();
        assert!(
            response.headers().get("content-type").unwrap().to_str().unwrap().starts_with("application/json"),
            "runtime endpoint must return a snapshot, not the legacy HTML fallback"
        );
        let body = response.text().await.unwrap();
        assert!(body.contains("runtime-service"));
        assert!(body.contains("https://collector:4317/otlp"));
        assert!(!body.contains("private") && !body.contains("not-applied"));
        assert!(body.contains("\"traces_active\":false"));
        assert!(
            body.contains("runtime-served") && !body.contains("saved-config-key"),
            "report runtime names, not file configuration keys"
        );
        crate::server::RunningSgGateway::global_remove("saved-config-key").unwrap().shutdown().await;
        task.abort();
    }
}
