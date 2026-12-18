use std::{
    collections::HashMap,
    sync::{Arc, OnceLock},
    time::Duration,
};

use axum::{
    extract::{Query, State},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use spacegate_config::{
    service::{ConfigEventType, ConfigType, Discovery, Instance, ListenEvent},
    BackendHost, BoxError, PluginAttributes,
};
use spacegate_config::model::{GatewayObservabilityRuntime, ObservabilityRuntimeSnapshot};
use tokio::{sync::RwLock, time::Instant};

use crate::{error::InternalError, state::AppState};

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_HEALTH_CACHE_EXPIRE: Duration = Duration::from_secs(1);
static HEALTH_CACHE: OnceLock<Arc<RwLock<(bool, Instant)>>> = OnceLock::new();

/// 文件后端保留 local 实例 ID，通过显式地址连接独立网关；K8s 继续使用发现到的 Pod 地址。
fn instance_url(instance: &impl Instance, runtime_url: Option<&str>, path: &str) -> String {
    let base = if instance.id() == "local" { runtime_url } else { None }
        .map(|url| url.trim_end_matches('/').to_owned())
        .unwrap_or_else(|| format!("http://{}", instance.api_url()));
    format!("{base}/{}", path.trim_start_matches('/'))
}

fn health_cache() -> Arc<RwLock<(bool, Instant)>> {
    HEALTH_CACHE.get_or_init(|| Arc::new(RwLock::new((false, Instant::now())))).clone()
}

async fn set_health_cache(health: bool) {
    let expire = Instant::now() + DEFAULT_HEALTH_CACHE_EXPIRE;
    let cache = health_cache();
    let mut wg = cache.write().await;
    *wg = (health, expire)
}

async fn get_health_cache() -> Option<bool> {
    let cache = health_cache();
    let (health, expire) = *cache.read().await;
    if expire.elapsed() >= Duration::ZERO {
        None
    } else {
        Some(health)
    }
}

pub struct InstanceApi<'i, I: Instance> {
    pub instance: &'i I,
    timeout: Duration,
}

impl<'i, I: Instance> InstanceApi<'i, I> {
    pub fn new(instance: &'i I) -> Self {
        Self {
            instance,
            timeout: DEFAULT_TIMEOUT,
        }
    }
    /// get api url
    pub fn url(&self, path: &str) -> String {
        instance_url(self.instance, std::env::var("GATEWAY_API_URL").ok().as_deref(), path)
    }
    /// check server health
    pub async fn health(&self) -> bool {
        if let Some(health) = get_health_cache().await {
            health
        } else {
            use reqwest::Client;
            let client = Client::default();
            let timeout = DEFAULT_TIMEOUT;
            let health = client.get(self.url("/health")).timeout(timeout).send().await.is_ok_and(|x| x.status().is_success());
            set_health_cache(health).await;
            health
        }
    }

    pub async fn schema(&self, plugin_code: &str) -> Result<Option<Value>, BoxError> {
        let resp = reqwest::Client::new()
            .get(self.url(&format!("/plugin-schema?code={plugin_code}")))
            .timeout(self.timeout)
            .send()
            .await?
            .json::<Option<Value>>()
            .await?;
        Ok(resp)
    }

    pub async fn plugin_list(&self) -> Result<Vec<PluginAttributes>, BoxError> {
        let attrs = reqwest::Client::new()
            .get(self.url("/plugin-list"))
            .timeout(self.timeout)
            .send()
            .await?
            .json::<Vec<PluginAttributes>>()
            .await?;
        Ok(attrs)
    }

    pub async fn push_event(&self, event: &ListenEvent) -> Result<(), BoxError> {
        let resp = reqwest::Client::new().post(self.url("/control/push_event")).timeout(self.timeout).json(event).send().await?;
        if resp.status().is_success() {
            Ok(())
        } else {
            let status = resp.status();
            let message = resp.text().await?;
            let resp = format!("fail to transfer request, status: {status}, message: {message}");
            Err(resp.into())
        }
    }

    pub async fn reload_dylibs(&self, confirm: bool, confirm_token: Option<&str>) -> Result<Value, BoxError> {
        let payload = serde_json::json!({
            "confirm": confirm,
            "confirm_token": confirm_token,
        });
        let resp = reqwest::Client::new().post(self.url("/control/reload_dylibs")).timeout(self.timeout).json(&payload).send().await?;
        let status = resp.status();
        let text = resp.text().await?;
        if status.is_success() || status == reqwest::StatusCode::BAD_REQUEST || status == reqwest::StatusCode::CONFLICT {
            if let Ok(json) = serde_json::from_str::<Value>(&text) {
                if json.get("executed").is_some() {
                    return Ok(json);
                }
            }
        }
        Err(format!("fail to reload dylibs, status: {status}, message: {text}").into())
    }
}

#[cfg(test)]
mod split_runtime_tests {
    use super::*;

    struct TestInstance(&'static str, &'static str);
    impl Instance for TestInstance {
        fn id(&self) -> &str { self.0 }
        fn api_url(&self) -> &str { self.1 }
    }

    #[test]
    fn file_instance_uses_separate_gateway_for_every_management_path() {
        let instance = TestInstance("local", "localhost:8888");
        for path in ["/health", "/plugin-list", "/plugin-schema?code=hai-quota", "/control/push_event"] {
            assert_eq!(instance_url(&instance, Some("http://spacegate:8888/"), path), format!("http://spacegate:8888{path}"));
        }
    }

    #[test]
    fn kubernetes_discovery_and_legacy_file_mode_keep_their_addresses() {
        assert_eq!(instance_url(&TestInstance("pod-a", "10.0.0.8:8888"), Some("http://spacegate:8888"), "/health"), "http://10.0.0.8:8888/health");
        assert_eq!(instance_url(&TestInstance("local", "localhost:8888"), None, "/health"), "http://localhost:8888/health");
    }

    #[tokio::test]
    async fn observability_never_falls_back_to_saved_values_or_another_gateway() {
        use axum::{http::StatusCode, response::IntoResponse};
        let snapshot = serde_json::json!({"config":spacegate_config::model::ObservabilityConfig::default(),"traces_active":false,"metrics_active":false,"logs_active":false,"initialization_failed":false});
        for (status, body, expected) in [
            (
                StatusCode::OK,
                serde_json::json!({"gateways":["runtime-a"],"observability":snapshot}).to_string(),
                "available",
            ),
            (
                StatusCode::OK,
                serde_json::json!({"gateways":["runtime-b"],"observability":snapshot}).to_string(),
                "gateway_not_loaded",
            ),
            (
                StatusCode::OK,
                serde_json::json!({"gateways":["runtime-a"],"observability":null}).to_string(),
                "uninitialized",
            ),
            (StatusCode::NOT_FOUND, String::new(), "unsupported"),
            (StatusCode::OK, "<html>old gateway</html>".into(), "unsupported"),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap().to_string();
            let content_type = if body.starts_with('<') { "text/html" } else { "application/json" };
            let router = Router::new().route(
                "/control/observability",
                get(move || async move { (status, [("content-type", content_type)], body).into_response() }),
            );
            let task = tokio::spawn(async move {
                axum::serve(listener, router).await.unwrap();
            });
            let node = read_observability(
                &reqwest::Client::new(),
                "pod-a".into(),
                address.clone(),
                format!("http://{address}/control/observability"),
                "runtime-a",
            )
            .await;
            assert_eq!(node.status, expected);
            assert_eq!(
                node.snapshot.is_some(),
                expected == "available",
                "only a matching initialized process may supply effective values"
            );
            task.abort();
        }
    }
}

async fn instance_health<B: Discovery>(State(AppState { backend, .. }): State<AppState<B>>) -> Result<Json<HashMap<String, bool>>, InternalError> {
    let api = backend.instances().await.map_err(InternalError)?;
    let mut healths = HashMap::new();
    for instance in api {
        healths.insert(instance.id().to_string(), InstanceApi::new(&instance).health().await);
    }
    Ok(Json(healths))
}

async fn instance_list<B: Discovery>(State(AppState { backend, .. }): State<AppState<B>>) -> Result<Json<Vec<String>>, InternalError> {
    let api = backend.instances().await.map_err(InternalError)?.into_iter().map(|instance| instance.id().to_owned()).collect();
    Ok(Json(api))
}

/// 每个进程独立报告；失败只影响该节点，不能用保存值或其他节点的值补齐。
#[derive(Debug, Serialize)]
struct ObservabilityNode {
    instance: String,
    address: String,
    status: &'static str,
    snapshot: Option<ObservabilityRuntimeSnapshot>,
}

async fn read_observability(client: &reqwest::Client, instance: String, address: String, url: String, gateway: &str) -> ObservabilityNode {
    let mut node = ObservabilityNode {
        instance,
        address,
        status: "unreachable",
        snapshot: None,
    };
    let Ok(response) = client.get(url).timeout(DEFAULT_TIMEOUT).send().await else {
        return node;
    };
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        node.status = "unsupported";
        return node;
    }
    if !response.status().is_success() {
        return node;
    }
    if !response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("application/json"))
    {
        node.status = "unsupported";
        return node;
    }
    let Ok(runtime) = response.json::<GatewayObservabilityRuntime>().await else {
        node.status = "invalid_response";
        return node;
    };
    if !runtime.gateways.iter().any(|name| name == gateway) {
        node.status = "gateway_not_loaded";
    } else if runtime.observability.is_none() {
        node.status = "uninitialized";
    } else {
        node.status = "available";
        node.snapshot = runtime.observability;
    }
    node
}

#[derive(Deserialize)]
struct ObservabilityQuery {
    gateway: String,
}

/// 复用后端发现的受信节点地址，不接受浏览器指定 URL；多节点并行读取且各自有界超时。
async fn instance_observability<B: Discovery>(State(AppState { backend, .. }): State<AppState<B>>, Query(query): Query<ObservabilityQuery>) -> Result<Json<Value>, InternalError> {
    let instances = backend.instances().await.map_err(InternalError)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| InternalError(e.into()))?;
    let mut tasks = tokio::task::JoinSet::new();
    for instance in instances {
        let url = InstanceApi::new(&instance).url("/control/observability");
        let id = instance.id().to_owned();
        // 节点标签只展示来源地址，不能泄露管理 URL 中可能存在的认证信息。
        let address = reqwest::Url::parse(&url).map(|url| url.origin().ascii_serialization()).unwrap_or_else(|_| "[invalid address]".into());
        let client = client.clone();
        let gateway = query.gateway.clone();
        tasks.spawn(async move { read_observability(&client, id, address, url, &gateway).await });
    }
    let mut nodes = Vec::new();
    while let Some(result) = tasks.join_next().await {
        nodes.push(result.map_err(|e| InternalError(e.into()))?);
    }
    nodes.sort_by(|a, b| (&a.instance, &a.address).cmp(&(&b.instance, &b.address)));
    Ok(Json(serde_json::json!({"nodes":nodes})))
}

async fn backends<B: Discovery>(State(AppState { backend, .. }): State<AppState<B>>) -> Result<Json<Vec<BackendHost>>, InternalError> {
    backend.backends().await.map(Json).map_err(InternalError)
}

#[derive(Debug, Deserialize)]
pub enum ReloadKind {
    Route,
    Gateway,
    Global,
}

#[derive(Debug, Deserialize)]
pub struct ReloadGatewayQuery {
    instance: String,
    gateway: String,
}

#[derive(Debug, Deserialize)]
pub struct ReloadGlobalQuery {
    instance: String,
}

#[derive(Debug, Deserialize)]
pub struct ReloadRouteQuery {
    instance: String,
    gateway: String,
    route: String,
}

async fn reload_gateway<B: Discovery>(
    State(AppState { backend, .. }): State<AppState<B>>,
    Query(ReloadGatewayQuery { gateway, instance }): Query<ReloadGatewayQuery>,
) -> Result<(), InternalError> {
    let instances = backend.instances().await.map_err(InternalError)?;
    for i in instances {
        if i.id() == instance {
            let event = ListenEvent {
                r#type: ConfigEventType::Update,
                config: ConfigType::Gateway { name: gateway },
            };
            let client = InstanceApi::new(&i);
            client.push_event(&event).await.map_err(InternalError)?;
            return Ok(());
        }
    }
    Err(InternalError("instance not found".into()))
}

async fn reload_global<B: Discovery>(
    State(AppState { backend, .. }): State<AppState<B>>,
    Query(ReloadGlobalQuery { instance }): Query<ReloadGlobalQuery>,
) -> Result<(), InternalError> {
    let instances = backend.instances().await.map_err(InternalError)?;
    for i in instances {
        if i.id() == instance {
            let event = ListenEvent {
                r#type: ConfigEventType::Update,
                config: ConfigType::Global,
            };
            let client = InstanceApi::new(&i);
            client.push_event(&event).await.map_err(InternalError)?;
            return Ok(());
        }
    }
    Err(InternalError("instance not found".into()))
}

async fn reload_route<B: Discovery>(
    State(AppState { backend, .. }): State<AppState<B>>,
    Query(ReloadRouteQuery { instance, route, gateway }): Query<ReloadRouteQuery>,
) -> Result<(), InternalError> {
    let instances = backend.instances().await.map_err(InternalError)?;
    for i in instances {
        if i.id() == instance {
            let event = ListenEvent {
                r#type: ConfigEventType::Update,
                config: ConfigType::Route {
                    gateway_name: gateway,
                    name: route,
                },
            };
            let client = InstanceApi::new(&i);
            client.push_event(&event).await.map_err(InternalError)?;
            return Ok(());
        }
    }
    Err(InternalError("instance not found".into()))
}

#[derive(Debug, Deserialize)]
pub struct ReloadDylibsQuery {
    instance: String,
}

#[derive(Debug, Default, Deserialize)]
pub struct ReloadDylibsBody {
    #[serde(default)]
    confirm: bool,
    #[serde(default)]
    confirm_token: Option<String>,
}

async fn reload_dylibs_preview<B: Discovery>(
    State(AppState { backend, .. }): State<AppState<B>>,
    Query(ReloadDylibsQuery { instance }): Query<ReloadDylibsQuery>,
) -> Result<Json<Value>, InternalError> {
    let instances = backend.instances().await.map_err(InternalError)?;
    for i in instances {
        if i.id() == instance {
            let client = InstanceApi::new(&i);
            let res = client.reload_dylibs(false, None).await.map_err(InternalError)?;
            return Ok(Json(res));
        }
    }
    Err(InternalError("instance not found".into()))
}

async fn reload_dylibs_confirm<B: Discovery>(
    State(AppState { backend, .. }): State<AppState<B>>,
    Query(ReloadDylibsQuery { instance }): Query<ReloadDylibsQuery>,
    Json(body): Json<ReloadDylibsBody>,
) -> Result<Json<Value>, InternalError> {
    let instances = backend.instances().await.map_err(InternalError)?;
    for i in instances {
        if i.id() == instance {
            let client = InstanceApi::new(&i);
            let res = client.reload_dylibs(body.confirm, body.confirm_token.as_deref()).await.map_err(InternalError)?;
            return Ok(Json(res));
        }
    }
    Err(InternalError("instance not found".into()))
}

pub fn router<B>() -> axum::Router<AppState<B>>
where
    B: Discovery + Send + Sync + 'static,
{
    Router::new()
        .nest(
            "/instance",
            Router::new().route("/health", get(instance_health::<B>)).route("/list", get(instance_list::<B>)).route("/observability", get(instance_observability::<B>)).nest(
                "/reload",
                Router::new()
                    .route("/gateway", post(reload_gateway::<B>))
                    .route("/global", post(reload_global::<B>))
                    .route("/route", post(reload_route::<B>))
                    .route("/dylibs/preview", post(reload_dylibs_preview::<B>))
                    .route("/dylibs", post(reload_dylibs_confirm::<B>)),
            ),
        )
        .route("/backends", get(backends::<B>))
}
