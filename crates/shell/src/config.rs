use std::collections::{BTreeMap, BTreeSet};

use crate::server::RunningSgGateway;
use futures_util::{Stream, StreamExt};

use spacegate_plugin::PluginRepository;
use tokio_util::sync::CancellationToken;

pub use spacegate_config::model::*;
pub use spacegate_config::service::*;
use tracing::info;

pub(crate) mod matches_convert;
pub mod plugin_filter_dto;

type ConfigAppliedHook = std::sync::Arc<dyn Fn(Config) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send + Sync>;
static CONFIG_APPLIED_HOOKS: std::sync::OnceLock<std::sync::RwLock<Vec<ConfigAppliedHook>>> = std::sync::OnceLock::new();
static LISTENER_HEALTH: std::sync::OnceLock<std::sync::RwLock<Option<ListenerHealth>>> = std::sync::OnceLock::new();
static RELOAD_ERROR: std::sync::OnceLock<std::sync::RwLock<Option<String>>> = std::sync::OnceLock::new();
static PLUGIN_ERRORS: std::sync::OnceLock<std::sync::RwLock<BTreeMap<String, String>>> = std::sync::OnceLock::new();
static CONFIG_METADATA: std::sync::OnceLock<std::sync::RwLock<Config>> = std::sync::OnceLock::new();
#[cfg(test)]
pub(crate) static TEST_CONFIG_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn config_status_snapshot() -> spacegate_plugin::serde_json::Value {
    let listener = LISTENER_HEALTH.get_or_init(Default::default).read().expect("listener health lock").as_ref().map(ListenerHealth::snapshot);
    let gateways = RunningSgGateway::global_store()
        .lock()
        .expect("gateway store lock")
        .iter()
        .map(|(name, gateway)| (name.clone(), gateway.config_status.clone()))
        .collect::<BTreeMap<_, _>>();
    let last_error = RELOAD_ERROR.get_or_init(Default::default).read().expect("reload error lock").clone();
    let plugins = PLUGIN_ERRORS.get_or_init(Default::default).read().expect("plugin errors lock").clone();
    let degraded = last_error.is_some()
        || listener.as_ref().is_some_and(|state| !state.connected || state.resync_pending || state.last_error.is_some())
        || !plugins.is_empty()
        || gateways.values().any(|status| status.last_error.is_some() || !status.routes.is_empty() || status.retry_pending);
    spacegate_plugin::serde_json::json!({ "degraded": degraded, "listener": listener, "last_error": last_error, "retry_pending": last_error.is_some(), "gateways": gateways, "plugins": plugins })
}

pub(crate) fn record_plugin_error(id: &PluginInstanceId, error: impl ToString) {
    PLUGIN_ERRORS.get_or_init(Default::default).write().expect("plugin errors lock").insert(id.to_string(), error.to_string());
}

pub(crate) fn clear_plugin_error(id: &PluginInstanceId) {
    PLUGIN_ERRORS.get_or_init(Default::default).write().expect("plugin errors lock").remove(&id.to_string());
}

/// 注册配置应用完成后的资源生命周期回调。配置中的绑定关系不受旧请求存活时间影响。
pub fn register_config_applied_hook(hook: ConfigAppliedHook) {
    CONFIG_APPLIED_HOOKS.get_or_init(Default::default).write().expect("config hooks lock").push(hook);
}

async fn notify_config_applied<C: Retrieve>(source: &C) -> Result<(), BoxError> {
    let hooks = CONFIG_APPLIED_HOOKS.get_or_init(Default::default).read().expect("config hooks lock").clone();
    if !hooks.is_empty() {
        let mut config = CONFIG_METADATA.get_or_init(Default::default).read().expect("config metadata lock").clone();
        let report = source.retrieve_plugin_report().await?;
        config.plugins = PluginInstanceMap::from_config_vec(report.plugins);
        config.gateways = RunningSgGateway::global_store()
            .lock()
            .expect("gateway store lock")
            .iter()
            .map(|(name, gateway)| {
                (
                    name.clone(),
                    ConfigItem {
                        gateway: gateway.gateway_config.clone(),
                        routes: gateway.last_known_good_routes.clone(),
                    },
                )
            })
            .collect();
        let mut bindings = Vec::new();
        for item in config.gateways.values() {
            bindings.extend(item.gateway.plugins.iter().map(|binding| binding.id.clone()));
            for route in item.routes.values() {
                route.clone().map_plugins(|binding| {
                    bindings.push(binding.id.clone());
                    binding
                });
            }
        }
        for id in bindings {
            if let Some(snapshot) = PluginRepository::global().instance_snapshot(id.clone()) {
                config.plugins.insert(id, snapshot.config.spec);
            }
        }
        for hook in hooks {
            hook(config.clone()).await;
        }
    }
    Ok(())
}

pub struct ListenerWrapper<L: Listen>(L);

impl<L: Listen> Stream for ListenerWrapper<L> {
    type Item = ListenEvent;

    fn poll_next(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Option<Self::Item>> {
        self.0.poll_next(cx).map_err(|e| tracing::error!("[SG.Config] listening gateway error: {e}")).map(Result::ok)
    }
}

/// 启动网关并监听配置，直到取消信号触发、监听流结束或配置处理失败。
///
/// 返回仅代表配置监听器退出，不代表在途 HTTP/SSE 请求或宿主队列已排空。
/// 此函数不关闭进程级 OpenTelemetry provider。宿主须先调用
/// [`RunningSgGateway::global_reset`] 等待网关停止并排空，再完成自己的队列与资源清理，
/// 退出异步 runtime 后，最后调用 [`crate::observability::shutdown`] 刷新尾部遥测。
pub async fn startup_with_shutdown_signal<C>(config: C, shutdown_signal: CancellationToken) -> Result<(), BoxError>
where
    C: Retrieve + CreateListener + 'static,
{
    let (init_config, listener) = config.create_listener().await?;
    *CONFIG_METADATA.get_or_init(Default::default).write().expect("config metadata lock") = init_config.clone();
    let listener_health = listener.health();
    *LISTENER_HEALTH.get_or_init(Default::default).write().expect("listener health lock") = listener_health.clone();
    crate::observability::init(&init_config.observability);
    #[cfg(feature = "plugin-dylib")]
    {
        let repo = PluginRepository::global();
        repo.register_dylib_dirs_from_env();
        repo.reload_dylib_dirs();
    }
    #[cfg(feature = "ext-axum")]
    let listener = {
        use crate::ext_features::axum::{shell_routers, App};
        use spacegate_ext_axum::axum::Extension;
        info!("Starting web server...");
        let server = spacegate_ext_axum::GlobalAxumServer::default();
        let (listen_event_tx, listen_event_rx) = tokio::sync::mpsc::channel(64);
        server.modify_router(move |router| shell_routers(router).layer(Extension(App { listen_event_tx }))).await;
        spacegate_plugin::ext::axum::register_plugin_routes().await;
        server.set_cancellation(shutdown_signal.child_token()).await;
        if let Some(port) = init_config.api_port {
            server.set_bind(std::net::SocketAddr::new(std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED), port)).await;
        }
        let server_addr = server.get_bind().await;
        server.start().await?;

        info!(%server_addr, "Web server started.");
        listener.join(listen_event_rx)
    };
    let listener = ListenerWrapper(listener);
    RunningSgGateway::global_init(init_config, shutdown_signal.clone()).await;
    notify_config_applied(&config).await?;
    if let Some(health) = &listener_health {
        health.mark_synced();
    }
    info!("[SG.Config] Entering listening");
    listen_for_updates::<C, _>(&config, listener, shutdown_signal, listener_health).await
}

async fn listen_for_updates<C: Retrieve + CreateListener, L: Listen>(
    config: &C,
    mut listener: ListenerWrapper<L>,
    shutdown_signal: CancellationToken,
    listener_health: Option<ListenerHealth>,
) -> Result<(), BoxError> {
    let mut retry_at = None;
    let mut retry_attempt = 0usize;
    let gateway_shutdown_signal = shutdown_signal.child_token();

    loop {
        let event = tokio::select! {
                _ = shutdown_signal.cancelled() => {
                    tracing::info!("[SG.Config] config listener {CONFIG_LISTENER_NAME} shutdown", CONFIG_LISTENER_NAME = C::CONFIG_LISTENER_NAME);
                    // listener.shutdown();
                    return Ok(());
                }
                event = listener.next() => {
                    match event {
                        Some(event) => {
                            tracing::debug!(?event, "received event from listener");
                            event
                        },
                        None => {
                            tracing::info!("[SG.Config] config event stream end");
                            tracing::info!("[SG.Config] config listener {CONFIG_LISTENER_NAME} shutdown", CONFIG_LISTENER_NAME = C::CONFIG_LISTENER_NAME);
                            // config.shutdown();
                            return Ok(());
                        }
                    }
                }
                _ = async {
                    match retry_at { Some(deadline) => tokio::time::sleep_until(deadline).await, None => std::future::pending::<()>().await }
                } => ListenEvent { config: ConfigType::Global, r#type: ConfigEventType::Update },
        };

        let full_sync = matches!(event.config, ConfigType::Global);
        match handler(event, config, &gateway_shutdown_signal).await {
            Err(error) => {
                tracing::error!(%error, "[SG.Config] handle event failed; scheduling retry");
                *RELOAD_ERROR.get_or_init(Default::default).write().expect("reload error lock") = Some(error.to_string());
                if let Some(health) = &listener_health {
                    health.update(|state| state.resync_pending = true);
                }
                let delay = [200, 500, 1000, 2000, 5000][retry_attempt.min(4)];
                retry_at = Some(tokio::time::Instant::now() + std::time::Duration::from_millis(delay));
                retry_attempt = retry_attempt.saturating_add(1);
            }
            Ok(()) if full_sync => {
                retry_at = None;
                retry_attempt = 0;
                *RELOAD_ERROR.get_or_init(Default::default).write().expect("reload error lock") = None;
                if let Some(health) = &listener_health {
                    health.mark_synced();
                }
            }
            Ok(()) => {}
        }
    }
}

async fn handler<C: Retrieve>(event: ListenEvent, config: &C, gateway_shutdown_signal: &CancellationToken) -> Result<(), BoxError> {
    match (event.config, event.r#type) {
        (ConfigType::Gateway { name }, ConfigEventType::Create | ConfigEventType::Update) => {
            tracing::info!(gateway = %name, "Reloading gateway configuration");
            reload_global(config, gateway_shutdown_signal).await?;
        }
        (ConfigType::Gateway { name }, ConfigEventType::Delete) => {
            tracing::info!("[SG.Config] gateway {name} deleted", name = name);
            if let Some(inst) = RunningSgGateway::global_remove(name) {
                inst.shutdown().await;
            }
        }
        (ConfigType::Route { gateway_name, name }, _) => {
            let routes = load_routes(config, &gateway_name).await?;
            let routes = load_bound_plugins(config, routes).await?;
            tracing::info!("[SG.Config] route {name} modified", name = name);
            RunningSgGateway::global_update_report(&gateway_name, routes)?;
        }
        (ConfigType::Plugin { id }, ConfigEventType::Create | ConfigEventType::Update) => {
            tracing::debug!(plugin = %id, "Reloading plugin bindings");
            reload_global(config, gateway_shutdown_signal).await?;
        }
        (ConfigType::Plugin { id }, ConfigEventType::Delete) => match PluginRepository::global().remove_instance(&id) {
            Ok(_mount_points) => {}
            Err(e) => {
                tracing::error!("[SG.Config] file to remove plugin {id:?} : {e}", id = id, e = e);
                return Err(e);
            }
        },
        (ConfigType::Global, _) => {
            reload_global(config, gateway_shutdown_signal).await?;
        }
    }

    notify_config_applied(config).await
}

async fn load_routes<C: Retrieve>(source: &C, gateway_name: &str) -> Result<RouteLoadReport, BoxError> {
    match storage_read(source.retrieve_config_item_route_report(gateway_name)).await {
        Ok(report) => Ok(report),
        Err(error) => {
            let store = RunningSgGateway::global_store();
            if let Some(gateway) = store.lock().expect("gateway store lock").get_mut(gateway_name) {
                gateway.config_status.last_error = Some(error.to_string());
                gateway.config_status.retry_pending = true;
            }
            tracing::error!(gateway = gateway_name, %error, "Route storage read failed; retaining running snapshot");
            Err(error)
        }
    }
}

async fn storage_read<T: Send>(read: impl std::future::Future<Output = Result<T, BoxError>> + Send) -> Result<T, BoxError> {
    tokio::time::timeout(std::time::Duration::from_secs(5), read).await.map_err(|_| -> BoxError { "config storage read timed out; retaining running snapshot".into() })?
}

async fn load_bound_plugins<C: Retrieve>(source: &C, mut report: RouteLoadReport) -> Result<RouteLoadReport, BoxError> {
    let mut valid = BTreeMap::new();
    let mut loaded = std::collections::HashMap::new();
    for (name, route) in report.routes {
        let mut ids = Vec::new();
        route.clone().map_plugins(|binding| {
            ids.push(binding.id.clone());
            binding
        });
        let mut failure = None;
        for id in ids {
            if !loaded.contains_key(&id) {
                let result = match storage_read(source.retrieve_plugin(&id)).await {
                    Ok(Some(plugin)) => PluginRepository::global().create_or_update_instance(plugin).map_err(|error| error.to_string()),
                    Ok(None) => Err(format!("plugin {id} not found")),
                    Err(error) if error.is::<InvalidConfigItem>() => Err(error.to_string()),
                    Err(error) => return Err(error),
                };
                loaded.insert(id.clone(), result);
            }
            if let Some(Err(error)) = loaded.get(&id) {
                failure = Some(format!("plugin {id}: {error}"));
            }
        }
        if let Some(error) = failure {
            report.invalid_routes.push(InvalidConfigItem { name, error });
        } else {
            valid.insert(name, route);
        }
    }
    report.routes = valid;
    let mut errors = PLUGIN_ERRORS.get_or_init(Default::default).write().expect("plugin errors lock");
    for (id, result) in loaded {
        match result {
            Ok(()) => {
                errors.remove(&id.to_string());
            }
            Err(error) => {
                errors.insert(id.to_string(), error);
            }
        }
    }
    Ok(report)
}

async fn reload_global<C: Retrieve>(source: &C, signal: &CancellationToken) -> Result<(), BoxError> {
    let names = storage_read(source.retrieve_config_names()).await?;
    let mut staged = Vec::new();
    for name in &names {
        if let Some(gateway) = storage_read(source.retrieve_config_item_gateway(name)).await? {
            validate_gateway(name, &gateway)?;
            staged.push((name.clone(), gateway, load_routes(source, name).await?));
        }
    }
    let plugins = storage_read(source.retrieve_plugin_report()).await?;
    let available_plugins = plugins.plugins.iter().map(|plugin| plugin.id.clone()).collect::<std::collections::HashSet<_>>();
    let mut plugin_errors = BTreeMap::new();
    for issue in plugins.invalid_plugins {
        tracing::error!(plugin = %issue.name, error = %issue.error, "Plugin config decode failed");
        plugin_errors.insert(issue.name, issue.error);
    }
    for plugin in plugins.plugins {
        let id = plugin.id.clone();
        if let Err(error) = PluginRepository::global().create_or_update_instance(plugin) {
            tracing::error!(plugin = %id, %error, "Plugin reload failed; retaining previous instance");
            plugin_errors.insert(id.to_string(), error.to_string());
        }
    }
    *PLUGIN_ERRORS.get_or_init(Default::default).write().expect("plugin errors lock") = plugin_errors.clone();
    let active = staged.iter().map(|(name, _, _)| name.clone()).collect::<BTreeSet<_>>();
    for (name, gateway, mut report) in staged {
        let mut valid = BTreeMap::new();
        for (route_name, route) in report.routes {
            let mut failure = None;
            route.clone().map_plugins(|binding| {
                if let Some(error) = plugin_errors.get(&binding.id.to_string()) {
                    failure = Some(format!("plugin {}: {error}", binding.id));
                } else if !available_plugins.contains(&binding.id) {
                    failure = Some(format!("plugin {} not found in storage", binding.id));
                }
                binding
            });
            if let Some(error) = failure {
                report.invalid_routes.push(InvalidConfigItem { name: route_name, error });
            } else {
                valid.insert(route_name, route);
            }
        }
        report.routes = valid;
        let previous = RunningSgGateway::global_store().lock().expect("gateway store lock").get(&name).map(|running| running.gateway_config.clone());
        let unchanged = previous.as_ref().is_some_and(|previous| spacegate_plugin::serde_json::to_value(previous).ok() == spacegate_plugin::serde_json::to_value(&gateway).ok());
        if unchanged {
            RunningSgGateway::global_update_report(&name, report)?;
        } else {
            let previous = RunningSgGateway::global_remove(&name);
            let fallback = previous.as_ref().map(|previous| (previous.gateway_config.clone(), previous.route_snapshot()));
            if let Some(previous) = previous {
                previous.shutdown().await;
            }
            let mut replacement = match RunningSgGateway::create(ConfigItem { gateway, routes: BTreeMap::new() }, signal.child_token()) {
                Ok(replacement) => replacement,
                Err(error) => {
                    if let Some((gateway, snapshot)) = fallback {
                        match RunningSgGateway::create(ConfigItem { gateway, routes: BTreeMap::new() }, signal.child_token()) {
                            Ok(mut previous) => {
                                previous.restore_route_snapshot(snapshot);
                                previous.config_status.last_error = Some(error.to_string());
                                previous.config_status.retry_pending = true;
                                RunningSgGateway::global_save(name, previous);
                            }
                            Err(restore_error) => tracing::error!(gateway = %name, %restore_error, "Failed to restore previous gateway after replacement failure"),
                        }
                    }
                    return Err(error);
                }
            };
            if let Some((_, snapshot)) = fallback {
                replacement.restore_route_snapshot(snapshot);
            }
            replacement.reload_routes(report);
            RunningSgGateway::global_save(name, replacement);
        }
    }
    let removed = RunningSgGateway::global_store().lock().expect("gateway store lock").keys().filter(|name| !active.contains(*name)).cloned().collect::<Vec<_>>();
    for name in removed {
        if let Some(gateway) = RunningSgGateway::global_remove(name) {
            gateway.shutdown().await;
        }
    }
    Ok(())
}

#[cfg(all(test, feature = "fs"))]
mod tests {
    use super::*;
    use spacegate_config::service::{config_format::Json, fs::Fs};

    struct StatusPlugin(u16);
    impl spacegate_plugin::Plugin for StatusPlugin {
        const CODE: &'static str = "config-reload-test-status";
        async fn call(&self, _request: spacegate_plugin::SgRequest, _inner: spacegate_plugin::Inner) -> Result<spacegate_plugin::SgResponse, BoxError> {
            Ok(hyper::Response::builder().status(self.0).body(spacegate_kernel::SgBody::empty()).unwrap())
        }
        fn create(config: PluginConfig) -> Result<Self, BoxError> {
            Ok(Self(
                config.spec.get("status").and_then(spacegate_plugin::serde_json::Value::as_u64).ok_or("status required")? as u16,
            ))
        }
    }

    async fn runtime_status(name: &str, path: &str) -> u16 {
        use hyper::service::Service;
        let reloader = RunningSgGateway::global_store().lock().unwrap()[name].reloader.clone();
        let future =
            reloader.service.get().unwrap().read().unwrap().call(hyper::Request::builder().uri(format!("http://localhost{path}")).body(spacegate_kernel::SgBody::empty()).unwrap());
        future.await.unwrap().status().as_u16()
    }

    fn status_route(name: &str, path: &str, plugin: PluginInstanceId) -> SgRoute {
        SgHttpRoute {
            route_name: name.into(),
            plugins: vec![plugin.into()],
            rules: vec![SgHttpRouteRule {
                matches: Some(vec![SgHttpRouteMatch {
                    path: Some(SgHttpPathMatch::Exact {
                        value: path.into(),
                        replace: None,
                    }),
                    ..Default::default()
                }]),
                ..Default::default()
            }],
            ..Default::default()
        }
        .into()
    }

    #[tokio::test]
    async fn global_partial_reload_handles_corrupt_routes_and_plugins_without_freezing_good_routes() {
        use spacegate_plugin::Plugin;
        let _guard = TEST_CONFIG_LOCK.lock().await;
        StatusPlugin::register(PluginRepository::global());
        let unique = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let directory = std::env::temp_dir().join(format!("spacegate-global-reload-{unique}"));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let source = Fs::new(&directory, Json::default());
        let name = format!("global-partial-{unique}");
        let good_id = PluginInstanceId::new(StatusPlugin::CODE, PluginInstanceName::named("good"));
        let bad_id = PluginInstanceId::new(StatusPlugin::CODE, PluginInstanceName::named("bad"));
        let plugin = |id, status| PluginConfig::new(id, spacegate_plugin::serde_json::json!({"status": status}));
        let mut item = ConfigItem::default();
        item.gateway.name = name.clone();
        item.routes.insert("route-good".into(), status_route("route-good", "/good-v1", good_id.clone()));
        item.routes.insert("route-bad".into(), status_route("route-bad", "/bad-v1", bad_id.clone()));
        source
            .save_config(Config {
                gateways: [(name.clone(), item.clone())].into(),
                plugins: PluginInstanceMap::from_config_vec(vec![plugin(good_id.clone(), 201), plugin(bad_id.clone(), 401)]),
                ..Default::default()
            })
            .await
            .unwrap();
        for config in source.retrieve_all_plugins().await.unwrap() {
            PluginRepository::global().create_or_update_instance(config).unwrap();
        }
        RunningSgGateway::global_save(&name, RunningSgGateway::create(item, CancellationToken::new()).unwrap());
        source.update_plugin(plugin(good_id.clone(), 202)).await.unwrap();
        source.update_config_item_route(&name, "route-good", status_route("route-good", "/good-v2", good_id.clone())).await.unwrap();
        tokio::fs::write(source.route_path(&name, "route-bad"), b"corrupted-json").await.unwrap();
        tokio::fs::write(source.route_path(&name, "route-new"), b"corrupted-json").await.unwrap();
        let mut changed_gateway = source.retrieve_config_item_gateway(&name).await.unwrap().unwrap();
        changed_gateway.parameters.enable_x_request_id = Some(false);
        source.update_config_item_gateway(&name, changed_gateway.clone()).await.unwrap();
        reload_global(&source, &CancellationToken::new()).await.unwrap();
        assert_eq!(runtime_status(&name, "/good-v2").await, 202);
        assert_eq!(runtime_status(&name, "/bad-v1").await, 401);
        let snapshot = config_status_snapshot();
        assert_eq!(snapshot["gateways"][&name]["routes"][0]["route"], "route-bad");
        assert_eq!(snapshot["gateways"][&name]["routes"][0]["using_lkg"], true);
        source.update_config_item_route(&name, "route-bad", status_route("route-bad", "/bad-v2", bad_id.clone())).await.unwrap();
        tokio::fs::remove_file(source.route_path(&name, "route-new")).await.unwrap();
        tokio::fs::write(source.plugin_path(&bad_id), b"corrupted-plugin-json").await.unwrap();
        let event = || ListenEvent {
            config: ConfigType::Route {
                gateway_name: name.clone(),
                name: "route-bad".into(),
            },
            r#type: ConfigEventType::Update,
        };
        handler(event(), &source, &CancellationToken::new()).await.unwrap();
        assert_eq!(runtime_status(&name, "/good-v2").await, 202);
        assert_eq!(runtime_status(&name, "/bad-v1").await, 401);
        assert_eq!(runtime_status(&name, "/bad-v2").await, 404);
        assert!(config_status_snapshot()["gateways"][&name]["routes"][0]["error"].as_str().unwrap().contains(StatusPlugin::CODE));
        source.update_plugin(plugin(bad_id.clone(), 402)).await.unwrap();
        handler(event(), &source, &CancellationToken::new()).await.unwrap();
        assert_eq!(runtime_status(&name, "/bad-v2").await, 402);
        assert_eq!(runtime_status(&name, "/bad-v1").await, 404);
        assert!(RunningSgGateway::global_store().lock().unwrap()[&name].config_status.routes.is_empty());
        assert!(config_status_snapshot()["plugins"].as_object().unwrap().is_empty());
        changed_gateway.plugins.push(PluginInstanceId::new("unavailable-gateway-plugin", PluginInstanceName::mono()).into());
        source.update_config_item_gateway(&name, changed_gateway.clone()).await.unwrap();
        assert!(reload_global(&source, &CancellationToken::new()).await.is_err());
        assert_eq!(runtime_status(&name, "/good-v2").await, 202);
        assert_eq!(runtime_status(&name, "/bad-v2").await, 402);
        assert!(RunningSgGateway::global_store().lock().unwrap()[&name].config_status.retry_pending);
        changed_gateway.plugins.clear();
        source.update_config_item_gateway(&name, changed_gateway).await.unwrap();
        reload_global(&source, &CancellationToken::new()).await.unwrap();
        assert!(!RunningSgGateway::global_store().lock().unwrap()[&name].config_status.retry_pending);
        RunningSgGateway::global_remove(&name).unwrap().shutdown().await;
        PluginRepository::global().remove_instance(&good_id).unwrap();
        PluginRepository::global().remove_instance(&bad_id).unwrap();
        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    struct RetrySource {
        memory: memory::Memory,
        reads: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    }

    struct InitialEvent(bool);
    impl Listen for InitialEvent {
        fn poll_next(&mut self, _: &mut std::task::Context<'_>) -> std::task::Poll<Result<ListenEvent, BoxError>> {
            if std::mem::take(&mut self.0) {
                std::task::Poll::Ready(Ok(ListenEvent {
                    config: ConfigType::Global,
                    r#type: ConfigEventType::Update,
                }))
            } else {
                std::task::Poll::Pending
            }
        }
    }

    impl CreateListener for RetrySource {
        const CONFIG_LISTENER_NAME: &'static str = "retry-test";
        type Listener = InitialEvent;
        async fn create_listener(&self) -> Result<(Config, InitialEvent), BoxError> {
            Ok((self.memory.config.as_ref().clone(), InitialEvent(true)))
        }
    }

    impl Retrieve for RetrySource {
        async fn retrieve_config_item_gateway(&self, name: &str) -> Result<Option<SgGateway>, BoxError> {
            self.memory.retrieve_config_item_gateway(name).await
        }
        async fn retrieve_config_item_route(&self, gateway: &str, route: &str) -> Result<Option<SgRoute>, BoxError> {
            self.memory.retrieve_config_item_route(gateway, route).await
        }
        async fn retrieve_config_item_route_names(&self, name: &str) -> Result<Vec<String>, BoxError> {
            self.memory.retrieve_config_item_route_names(name).await
        }
        async fn retrieve_config_names(&self) -> Result<Vec<String>, BoxError> {
            self.memory.retrieve_config_names().await
        }
        async fn retrieve_all_plugins(&self) -> Result<Vec<PluginConfig>, BoxError> {
            self.memory.retrieve_all_plugins().await
        }
        async fn retrieve_plugin(&self, id: &PluginInstanceId) -> Result<Option<PluginConfig>, BoxError> {
            self.memory.retrieve_plugin(id).await
        }
        async fn retrieve_plugins_by_code(&self, code: &str) -> Result<Vec<PluginConfig>, BoxError> {
            self.memory.retrieve_plugins_by_code(code).await
        }
        async fn retrieve_config_item_route_report(&self, name: &str) -> Result<RouteLoadReport, BoxError> {
            if self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "mock storage unavailable").into());
            }
            self.memory.retrieve_config_item_route_report(name).await
        }
    }

    #[tokio::test]
    async fn retries_storage_failure_without_waiting_for_another_event() {
        let _guard = TEST_CONFIG_LOCK.lock().await;
        let mut item = ConfigItem::default();
        item.gateway.name = "automatic-retry".into();
        let gateway = RunningSgGateway::create(item.clone(), CancellationToken::new()).unwrap();
        RunningSgGateway::global_save("automatic-retry", gateway);
        item.routes.insert(
            "recovered".into(),
            SgHttpRoute {
                route_name: "recovered".into(),
                ..Default::default()
            }
            .into(),
        );
        let reads = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let source = RetrySource {
            memory: memory::Memory::new(Config {
                gateways: [("automatic-retry".into(), item)].into(),
                ..Default::default()
            }),
            reads: reads.clone(),
        };
        let shutdown = CancellationToken::new();
        let task_shutdown = shutdown.clone();
        let task = tokio::spawn(async move { listen_for_updates(&source, ListenerWrapper(InitialEvent(true)), task_shutdown, None).await });
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                let recovered =
                    RunningSgGateway::global_store().lock().unwrap().get("automatic-retry").is_some_and(|gateway| gateway.last_known_good_routes.contains_key("recovered"));
                if recovered {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(reads.load(std::sync::atomic::Ordering::SeqCst), 2);
        shutdown.cancel();
        task.await.unwrap().unwrap();
        RunningSgGateway::global_remove("automatic-retry").unwrap().shutdown().await;
    }

    #[tokio::test]
    async fn storage_error_keeps_live_routes_and_global_gateway_then_recovers() {
        let _guard = TEST_CONFIG_LOCK.lock().await;
        let unique = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let directory = std::env::temp_dir().join(format!("spacegate-reload-{unique}"));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let source = Fs::new(&directory, Json::default());
        let name = format!("storage-retry-{unique}");
        let mut item = ConfigItem::default();
        item.gateway.name = name.clone();
        for route_name in ["first", "second"] {
            item.routes.insert(
                route_name.into(),
                SgHttpRoute {
                    route_name: route_name.into(),
                    ..Default::default()
                }
                .into(),
            );
        }
        source
            .save_config(Config {
                gateways: [(name.clone(), item.clone())].into(),
                ..Default::default()
            })
            .await
            .unwrap();
        let gateway = RunningSgGateway::create(item, CancellationToken::new()).unwrap();
        let reloader = gateway.reloader.clone();
        RunningSgGateway::global_save(&name, gateway);
        tokio::fs::remove_dir_all(source.routes_dir(&name)).await.unwrap();
        tokio::fs::write(source.routes_dir(&name), b"not-a-directory").await.unwrap();
        let event = || ListenEvent {
            config: ConfigType::Route {
                gateway_name: name.clone(),
                name: "first".into(),
            },
            r#type: ConfigEventType::Update,
        };
        assert!(handler(event(), &source, &CancellationToken::new()).await.is_err());
        {
            let store = RunningSgGateway::global_store();
            let store = store.lock().unwrap();
            let gateway = &store[&name];
            assert_eq!(gateway.last_known_good_routes.len(), 2);
            assert!(gateway.config_status.retry_pending && gateway.config_status.last_error.is_some());
            assert!(std::sync::Arc::ptr_eq(&reloader.service, &gateway.reloader.service));
        }
        assert!(reload_global(&source, &CancellationToken::new()).await.is_err());
        assert!(RunningSgGateway::global_store().lock().unwrap().contains_key(&name));
        tokio::fs::remove_file(source.routes_dir(&name)).await.unwrap();
        tokio::fs::create_dir_all(source.routes_dir(&name)).await.unwrap();
        source
            .create_config_item_route(
                &name,
                "first",
                SgHttpRoute {
                    route_name: "first".into(),
                    ..Default::default()
                }
                .into(),
            )
            .await
            .unwrap();
        source
            .create_config_item_route(
                &name,
                "second",
                SgHttpRoute {
                    route_name: "second".into(),
                    ..Default::default()
                }
                .into(),
            )
            .await
            .unwrap();
        handler(event(), &source, &CancellationToken::new()).await.unwrap();
        let gateway = RunningSgGateway::global_remove(&name).unwrap();
        assert_eq!(gateway.last_known_good_routes.len(), 2);
        assert!(!gateway.config_status.retry_pending && gateway.config_status.last_error.is_none());
        gateway.shutdown().await;
        tokio::fs::remove_dir_all(directory).await.unwrap();
    }
}
