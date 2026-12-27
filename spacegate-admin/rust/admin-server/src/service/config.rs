use axum::{
    extract::{Path, Query, State},
    routing::get,
    Json, Router,
};
use serde::Deserialize;
use serde_json::Value;
use spacegate_config::{
    model::{SgGateway, SgRoute},
    service::*,
    BoxError, Config, ConfigItem, PluginConfig, PluginInstanceId,
};
use std::collections::BTreeMap;

use crate::{
    error::InternalError,
    service::discovery::InstanceApi,
    state::{self, AppState, PluginRuntimeSync},
    Backend,
};

/// 插件创建和更新的查询参数，实例 ID 与展示名称分开管理。
#[derive(Debug, Deserialize)]
struct PluginUpsertQuery {
    #[serde(flatten)]
    id: PluginInstanceId,
    #[serde(default)]
    display_name: Option<String>,
}

impl PluginUpsertQuery {
    /// 将查询参数和原始运行时 spec 合并为完整插件管理配置。
    fn into_config(self, spec: Value) -> PluginConfig {
        PluginConfig {
            id: self.id,
            display_name: normalize_plugin_display_name(self.display_name),
            spec,
        }
    }
}

struct SyncedInstance {
    id: String,
    api_url: String,
}

impl Instance for SyncedInstance {
    fn id(&self) -> &str {
        &self.id
    }

    fn api_url(&self) -> &str {
        &self.api_url
    }
}

/// 将 file backend 的插件配置变更同步到所有已发现的 Spacegate 运行时实例；
/// 若中途失败，返回错误与已经推送成功的实例列表，供调用方回滚配置与远端事件。
async fn sync_plugin_runtime<B: Discovery>(
    backend: &B,
    plugin_runtime_sync: PluginRuntimeSync,
    id: PluginInstanceId,
    event_type: ConfigEventType,
) -> Result<(), (BoxError, Vec<SyncedInstance>)> {
    let Some(event) = plugin_runtime_sync.plugin_event(id, event_type) else {
        return Ok(());
    };

    let instances = backend.instances().await.map_err(|error| (error, Vec::new()))?;
    let mut synced = Vec::with_capacity(instances.len());
    for instance in instances {
        if let Err(error) = InstanceApi::new(&instance).push_event(&event).await {
            return Err((error, synced));
        }
        synced.push(SyncedInstance {
            id: instance.id().to_owned(),
            api_url: instance.api_url().to_owned(),
        });
    }

    Ok(())
}

/// 在存储回滚完成后，尽力向本轮已经通知成功的实例推送补偿事件，避免多实例配置漂移。
async fn rollback_synced_instances<I: Instance>(plugin_runtime_sync: PluginRuntimeSync, id: PluginInstanceId, rollback_event_type: ConfigEventType, synced: Vec<I>) {
    let Some(event) = plugin_runtime_sync.plugin_event(id, rollback_event_type) else {
        return;
    };
    for instance in synced {
        if let Err(error) = InstanceApi::new(&instance).push_event(&event).await {
            tracing::error!(
                instance = instance.id(),
                error = %error,
                "failed to push compensating plugin rollback event to gateway instance"
            );
        }
    }
}

/// 创建插件并在 file backend 运行时推送失败时自动删除刚写入的孤儿配置。
async fn apply_plugin_create<B: Create + Delete + Discovery>(backend: &B, plugin_runtime_sync: PluginRuntimeSync, config: PluginConfig) -> Result<(), InternalError<BoxError>> {
    let id = config.id.clone();
    backend.create_plugin(config).await.map_err(InternalError)?;
    if let Err((sync_error, synced)) = sync_plugin_runtime(backend, plugin_runtime_sync, id.clone(), ConfigEventType::Create).await {
        if let Err(rollback_error) = backend.delete_plugin(&id).await {
            tracing::error!(
                plugin = ?id,
                error = %rollback_error,
                "failed to roll back newly created plugin after runtime sync error"
            );
        } else {
            rollback_synced_instances(plugin_runtime_sync, id, ConfigEventType::Delete, synced).await;
        }
        return Err(InternalError(sync_error));
    }
    Ok(())
}

/// 更新插件并在 file backend 运行时推送失败时恢复变更前的配置快照。
async fn apply_plugin_update<B: Retrieve + Update + Discovery>(backend: &B, plugin_runtime_sync: PluginRuntimeSync, config: PluginConfig) -> Result<(), InternalError<BoxError>> {
    let id = config.id.clone();
    let previous = if plugin_runtime_sync == PluginRuntimeSync::File {
        backend.retrieve_plugin(&id).await.map_err(InternalError)?
    } else {
        None
    };
    backend.update_plugin(config).await.map_err(InternalError)?;
    if let Err((sync_error, synced)) = sync_plugin_runtime(backend, plugin_runtime_sync, id.clone(), ConfigEventType::Update).await {
        if let Some(prev) = previous {
            if let Err(rollback_error) = backend.update_plugin(prev).await {
                tracing::error!(
                    plugin = ?id,
                    error = %rollback_error,
                    "failed to restore previous plugin config after runtime sync error"
                );
            } else {
                rollback_synced_instances(plugin_runtime_sync, id, ConfigEventType::Update, synced).await;
            }
        }
        return Err(InternalError(sync_error));
    }
    Ok(())
}

/// 删除插件并在 file backend 运行时推送失败时重建被删前的配置快照。
async fn apply_plugin_delete<B: Create + Delete + Retrieve + Discovery>(
    backend: &B,
    plugin_runtime_sync: PluginRuntimeSync,
    id: PluginInstanceId,
) -> Result<(), InternalError<BoxError>> {
    let previous = if plugin_runtime_sync == PluginRuntimeSync::File {
        backend.retrieve_plugin(&id).await.map_err(InternalError)?
    } else {
        None
    };
    backend.delete_plugin(&id).await.map_err(InternalError)?;
    if let Err((sync_error, synced)) = sync_plugin_runtime(backend, plugin_runtime_sync, id.clone(), ConfigEventType::Delete).await {
        if let Some(prev) = previous {
            if let Err(rollback_error) = backend.create_plugin(prev).await {
                tracing::error!(
                    plugin = ?id,
                    error = %rollback_error,
                    "failed to restore deleted plugin config after runtime sync error"
                );
            } else {
                rollback_synced_instances(plugin_runtime_sync, id, ConfigEventType::Create, synced).await;
            }
        }
        return Err(InternalError(sync_error));
    }
    Ok(())
}

/**********************************************
                       GET
**********************************************/

async fn get_config_item_gateway<B: Retrieve>(
    Path(gateway_name): Path<String>,
    State(AppState { backend, .. }): State<AppState<B>>,
) -> Result<Json<Option<SgGateway>>, InternalError<BoxError>> {
    backend.retrieve_config_item_gateway(&gateway_name).await.map(Json).map_err(InternalError)
}
async fn get_config_item_route<B: Retrieve>(
    Path((name, route_name)): Path<(String, String)>,
    State(AppState { backend, .. }): State<AppState<B>>,
) -> Result<Json<Option<SgRoute>>, InternalError<BoxError>> {
    backend.retrieve_config_item_route(&name, &route_name).await.map(Json).map_err(InternalError)
}
async fn get_config_item_route_names<B: Retrieve>(
    Path(name): Path<String>,
    State(AppState { backend, .. }): State<AppState<B>>,
) -> Result<Json<Vec<String>>, InternalError<BoxError>> {
    backend.retrieve_config_item_route_names(&name).await.map(Json).map_err(InternalError)
}
async fn get_config_item_all_routes<B: Retrieve>(
    Path(name): Path<String>,
    State(AppState { backend, .. }): State<AppState<B>>,
) -> Result<Json<BTreeMap<String, SgRoute>>, InternalError<BoxError>> {
    backend.retrieve_config_item_all_routes(&name).await.map(Json).map_err(InternalError)
}
async fn get_config_item<B: Retrieve>(Path(name): Path<String>, State(AppState { backend, .. }): State<AppState<B>>) -> Result<Json<Option<ConfigItem>>, InternalError<BoxError>> {
    backend.retrieve_config_item(&name).await.map(Json).map_err(InternalError)
}
async fn get_config_names<B: Retrieve>(State(AppState { backend, .. }): State<AppState<B>>) -> Result<Json<Vec<String>>, InternalError<BoxError>> {
    backend.retrieve_config_names().await.map(Json).map_err(InternalError)
}
async fn get_config<B: Retrieve>(State(AppState { backend, .. }): State<AppState<B>>) -> Result<Json<Config>, InternalError<BoxError>> {
    backend.retrieve_config().await.map(Json).map_err(InternalError)
}
async fn get_config_all_plugin<B: Retrieve>(State(AppState { backend, .. }): State<AppState<B>>) -> Result<Json<Vec<PluginConfig>>, InternalError<BoxError>> {
    backend.retrieve_all_plugins().await.map(Json).map_err(InternalError)
}
async fn get_config_plugin<B: Retrieve>(
    Query(id): Query<PluginInstanceId>,
    State(AppState { backend, .. }): State<AppState<B>>,
) -> Result<Json<Option<PluginConfig>>, InternalError<BoxError>> {
    backend.retrieve_plugin(&id).await.map(Json).map_err(InternalError)
}

async fn get_config_plugins_by_code<B: Retrieve>(
    Path(code): Path<String>,
    State(AppState { backend, .. }): State<AppState<B>>,
) -> Result<Json<Vec<PluginConfig>>, InternalError<BoxError>> {
    backend.retrieve_plugins_by_code(&code).await.map(Json).map_err(InternalError)
}
/**********************************************
                       POST
**********************************************/
async fn post_config_item<B: Create>(
    Path(name): Path<String>,
    State(AppState { backend, .. }): State<AppState<B>>,
    Json(config_item): Json<ConfigItem>,
) -> Result<(), InternalError<BoxError>> {
    backend.create_config_item(&name, config_item).await.map_err(InternalError)
}
async fn post_config<B: Create>(State(AppState { backend, .. }): State<AppState<B>>, Json(config): Json<Config>) -> Result<(), InternalError<BoxError>> {
    backend.create_config(config).await.map_err(InternalError)
}
async fn post_config_item_gateway<B: Create>(
    Path(gateway_name): Path<String>,
    State(AppState { backend, .. }): State<AppState<B>>,
    Json(gateway): Json<SgGateway>,
) -> Result<(), InternalError<BoxError>> {
    backend.create_config_item_gateway(&gateway_name, gateway).await.map_err(InternalError)
}
async fn post_config_item_route<B: Create>(
    Path((name, route_name)): Path<(String, String)>,
    State(AppState { backend, .. }): State<AppState<B>>,
    Json(route): Json<SgRoute>,
) -> Result<(), InternalError<BoxError>> {
    backend.create_config_item_route(&name, &route_name, route).await.map_err(InternalError)
}
async fn post_config_plugin<B: Create + Delete + Discovery>(
    Query(query): Query<PluginUpsertQuery>,
    State(AppState { backend, plugin_runtime_sync, .. }): State<AppState<B>>,
    Json(spec): Json<Value>,
) -> Result<(), InternalError<BoxError>> {
    apply_plugin_create(backend.as_ref(), plugin_runtime_sync, query.into_config(spec)).await
}
/**********************************************
                       PUT
**********************************************/
async fn put_config_item_gateway<B: Update>(
    Path(gateway_name): Path<String>,
    State(AppState { backend, .. }): State<AppState<B>>,
    Json(gateway): Json<SgGateway>,
) -> Result<(), InternalError<BoxError>> {
    backend.update_config_item_gateway(&gateway_name, gateway).await.map_err(InternalError)
}

async fn put_config_item_route<B: Update>(
    Path((name, route_name)): Path<(String, String)>,
    State(AppState { backend, .. }): State<AppState<B>>,
    Json(route): Json<SgRoute>,
) -> Result<(), InternalError<BoxError>> {
    backend.update_config_item_route(&name, &route_name, route).await.map_err(InternalError)
}

/// Renames a route through the backend coordinator so all route bindings move with the full configuration.
async fn rename_config_item_route<B: Rename>(
    Path((name, route_name)): Path<(String, String)>,
    State(AppState { backend, .. }): State<AppState<B>>,
    Json(route): Json<SgRoute>,
) -> Result<(), InternalError<BoxError>> {
    let new_route_name = route.route_name().to_string();
    backend.rename_config_item_route(&name, &route_name, &new_route_name, route).await.map_err(InternalError)
}

async fn put_config_item<B: Update>(
    Path(name): Path<String>,
    State(AppState { backend, .. }): State<AppState<B>>,
    Json(config_item): Json<ConfigItem>,
) -> Result<(), InternalError<BoxError>> {
    backend.update_config_item(&name, config_item).await.map_err(InternalError)
}

async fn put_config<B: Update>(State(AppState { backend, .. }): State<AppState<B>>, Json(config): Json<Config>) -> Result<(), InternalError<BoxError>> {
    backend.update_config(config).await.map_err(InternalError)
}

async fn put_config_plugin<B: Retrieve + Update + Discovery>(
    Query(query): Query<PluginUpsertQuery>,
    State(AppState { backend, plugin_runtime_sync, .. }): State<AppState<B>>,
    Json(spec): Json<Value>,
) -> Result<(), InternalError<BoxError>> {
    apply_plugin_update(backend.as_ref(), plugin_runtime_sync, query.into_config(spec)).await
}
/**********************************************
                       DELETE
**********************************************/

async fn delete_config_item_gateway<B: Delete>(Path(gateway_name): Path<String>, State(AppState { backend, .. }): State<AppState<B>>) -> Result<(), InternalError<BoxError>> {
    backend.delete_config_item_gateway(&gateway_name).await.map_err(InternalError)
}

async fn delete_config_item_route<B: Delete>(
    Path((name, route_name)): Path<(String, String)>,
    State(AppState { backend, .. }): State<AppState<B>>,
) -> Result<(), InternalError<BoxError>> {
    backend.delete_config_item_route(&name, &route_name).await.map_err(InternalError)
}

async fn delete_config_item<B: Delete + Retrieve>(Path(name): Path<String>, State(AppState { backend, .. }): State<AppState<B>>) -> Result<(), InternalError<BoxError>> {
    backend.delete_config_item(&name).await.map_err(InternalError)
}

async fn delete_config_item_all_routes<B: Delete + Retrieve>(Path(name): Path<String>, State(AppState { backend, .. }): State<AppState<B>>) -> Result<(), InternalError<BoxError>> {
    backend.delete_config_item_all_routes(&name).await.map_err(InternalError)
}

async fn delete_config_plugin<B: Create + Delete + Retrieve + Discovery>(
    Query(id): Query<PluginInstanceId>,
    State(AppState { backend, plugin_runtime_sync, .. }): State<AppState<B>>,
) -> Result<(), InternalError<BoxError>> {
    apply_plugin_delete(backend.as_ref(), plugin_runtime_sync, id).await
}

// router
pub fn router<B>() -> axum::Router<state::AppState<B>>
where
    B: Backend + Discovery + Create + Retrieve + Update + Delete + Send + Sync + 'static,
{
    Router::new()
        .route("/", get(get_config::<B>).post(post_config::<B>).put(put_config::<B>))
        .route("/names", get(get_config_names::<B>))
        .nest(
            "/item",
            Router::new()
                .route(
                    "/{name}",
                    get(get_config_item::<B>).post(post_config_item::<B>).put(put_config_item::<B>).delete(delete_config_item::<B>),
                )
                .route(
                    "/{name}/route/item/{route}",
                    get(get_config_item_route::<B>).post(post_config_item_route::<B>).put(put_config_item_route::<B>).delete(delete_config_item_route::<B>),
                )
                .route("/{name}/route/item/{route}/rename", axum::routing::post(rename_config_item_route::<B>))
                .route("/{name}/route/all", get(get_config_item_all_routes::<B>).delete(delete_config_item_all_routes))
                .route("/{name}/route/names", get(get_config_item_route_names::<B>))
                .route(
                    "/{name}/gateway",
                    get(get_config_item_gateway::<B>).post(post_config_item_gateway::<B>).put(put_config_item_gateway::<B>).delete(delete_config_item_gateway::<B>),
                ),
        )
        .route(
            "/plugin",
            get(get_config_plugin).delete(delete_config_plugin).put(put_config_plugin).post(post_config_plugin),
        )
        .route("/plugin-all", get(get_config_all_plugin))
        .route("/plugins/{code}", get(get_config_plugins_by_code))
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use spacegate_config::PluginInstanceName;

    use super::PluginUpsertQuery;

    #[test]
    fn plugin_upsert_query_accepts_legacy_id_without_display_name() {
        let query: PluginUpsertQuery = serde_urlencoded::from_str("code=example-auth&kind=named&name=auth-a1").unwrap();

        assert_eq!(query.id.code, "example-auth");
        assert_eq!(query.id.name, PluginInstanceName::named("auth-a1"));
        assert_eq!(query.display_name, None);
    }

    #[test]
    fn plugin_upsert_query_decodes_and_normalizes_display_name() {
        let query: PluginUpsertQuery = serde_urlencoded::from_str("code=example-auth&kind=named&name=auth-a1&display_name=+%E7%94%9F%E4%BA%A7+%E9%89%B4%E6%9D%83+").unwrap();
        let config = query.into_config(json!({ "cache_url": "redis://redis:6379" }));

        assert_eq!(config.display_name.as_deref(), Some("生产 鉴权"));
        assert_eq!(config.spec, json!({ "cache_url": "redis://redis:6379" }));

        let query: PluginUpsertQuery = serde_urlencoded::from_str("code=example-auth&kind=named&name=auth-a1&display_name=+++").unwrap();
        assert_eq!(query.into_config(json!({})).display_name, None);
    }

    #[tokio::test]
    async fn file_backend_rolls_back_plugin_create_update_delete_when_runtime_sync_fails() {
        use axum::{http::StatusCode, routing::post};
        use spacegate_config::{
            service::{config_format::Json as JsonFormat, fs::Fs, Create, Retrieve},
            PluginConfig, PluginInstanceId,
        };
        use std::sync::atomic::{AtomicU64, Ordering};

        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!("sg-admin-plugin-rollback-{}-{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&dir).unwrap();

        // 启动一个始终拒绝 /control/push_event 的本地模拟网关实例。
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock_gateway = tokio::spawn(async move {
            let app = axum::Router::new().route("/control/push_event", post(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "rejected by runtime") }));
            let _ = axum::serve(listener, app).await;
        });

        std::fs::write(dir.join("config.json"), format!(r#"{{"api_port": {port}}}"#)).unwrap();
        let fs = Fs::new(dir.as_path(), JsonFormat::default());

        let created_id = PluginInstanceId::new("wasm.auth", PluginInstanceName::named("orphan-check"));
        let created = PluginConfig {
            id: created_id.clone(),
            display_name: Some("Orphan".into()),
            spec: json!({ "mode": "strict" }),
        };
        assert!(super::apply_plugin_create(&fs, super::PluginRuntimeSync::File, created.clone()).await.is_err());
        assert_eq!(fs.retrieve_plugin(&created_id).await.unwrap(), None);

        // 先直接写入基线配置，再验证更新失败与删除失败都能恢复原状。
        let existing_id = PluginInstanceId::new("wasm.auth", PluginInstanceName::named("steady"));
        let original = PluginConfig {
            id: existing_id.clone(),
            display_name: Some("Original".into()),
            spec: json!({ "limit": 10 }),
        };
        fs.create_plugin(original.clone()).await.unwrap();

        let broken_update = PluginConfig {
            id: existing_id.clone(),
            display_name: Some("Broken".into()),
            spec: json!({ "limit": 999 }),
        };
        assert!(super::apply_plugin_update(&fs, super::PluginRuntimeSync::File, broken_update).await.is_err());
        assert_eq!(fs.retrieve_plugin(&existing_id).await.unwrap(), Some(original.clone()));

        assert!(super::apply_plugin_delete(&fs, super::PluginRuntimeSync::File, existing_id.clone()).await.is_err());
        assert_eq!(fs.retrieve_plugin(&existing_id).await.unwrap(), Some(original));

        // Kubernetes 后端不主动推送事件，写操作不受运行时 HTTP 失败影响。
        assert!(super::apply_plugin_create(&fs, super::PluginRuntimeSync::Kubernetes, created.clone()).await.is_ok());
        assert_eq!(fs.retrieve_plugin(&created_id).await.unwrap(), Some(created));

        mock_gateway.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
