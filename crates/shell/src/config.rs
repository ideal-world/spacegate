use std::collections::VecDeque;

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

/// 注册配置应用完成后的资源生命周期回调。配置中的绑定关系不受旧请求存活时间影响。
pub fn register_config_applied_hook(hook: ConfigAppliedHook) {
    CONFIG_APPLIED_HOOKS.get_or_init(Default::default).write().expect("config hooks lock").push(hook);
}

async fn notify_config_applied<C: Retrieve>(source: &C) -> Result<(), BoxError> {
    let hooks = CONFIG_APPLIED_HOOKS.get_or_init(Default::default).read().expect("config hooks lock").clone();
    if !hooks.is_empty() {
        let config = source.retrieve_config().await?;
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

/// Startup the gateway with custom shutdown signal
pub async fn startup_with_shutdown_signal<C>(config: C, shutdown_signal: CancellationToken) -> Result<(), BoxError>
where
    C: Retrieve + CreateListener + 'static,
{
    let (init_config, listener) = config.create_listener().await?;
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
    let mut listener = ListenerWrapper(listener);
    RunningSgGateway::global_init(init_config, shutdown_signal.clone()).await;
    notify_config_applied(&config).await?;
    info!("[SG.Config] Entering listening");
    let mut local_queue = VecDeque::new();
    let gateway_shutdown_signal = shutdown_signal.child_token();

    loop {
        let event = if let Some(next) = local_queue.pop_front() {
            next
        } else {
            tokio::select! {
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
            }
        };

        if let Err(error) = handler(event, &config, &gateway_shutdown_signal).await {
            tracing::error!(%error, "[SG.Config] handle event failed");
        }
    }
}

async fn handler<C: Retrieve>(event: ListenEvent, config: &C, gateway_shutdown_signal: &CancellationToken) -> Result<(), BoxError> {
    match (event.config, event.r#type) {
        (ConfigType::Gateway { name }, ConfigEventType::Create) => {
            if let Some(config) = config.retrieve_config_item(&name).await? {
                tracing::info!("[SG.Config] gateway {name} created", name = name);
                if let Ok(gateway) = RunningSgGateway::create(config, gateway_shutdown_signal.child_token()) {
                    RunningSgGateway::global_save(name, gateway);
                }
            }
        }
        (ConfigType::Gateway { name }, ConfigEventType::Update) => {
            if let Some(config) = config.retrieve_config_item(&name).await? {
                tracing::info!("[SG.Config] gateway {name} updated", name = name);
                if let Some(inst) = RunningSgGateway::global_remove(&name) {
                    inst.shutdown().await;
                }
                if let Ok(gateway) = RunningSgGateway::create(config, gateway_shutdown_signal.child_token()) {
                    RunningSgGateway::global_save(name, gateway);
                }
            }
        }
        (ConfigType::Gateway { name }, ConfigEventType::Delete) => {
            tracing::info!("[SG.Config] gateway {name} deleted", name = name);
            if let Some(inst) = RunningSgGateway::global_remove(name) {
                inst.shutdown().await;
            }
        }
        (ConfigType::Route { gateway_name, name }, _) => {
            let routes = config.retrieve_config_item_all_routes(&gateway_name).await?;
            tracing::info!("[SG.Config] route {name} modified", name = name);
            if let Err(e) = RunningSgGateway::global_update(&gateway_name, routes) {
                tracing::error!("[SG.Config] route {name} modified failed: {e}", name = name, e = e);
            }
        }
        (ConfigType::Plugin { id }, ConfigEventType::Create | ConfigEventType::Update) => {
            let config = config.retrieve_plugin(&id).await?;
            if let Some(config) = config {
                if let Err(e) = PluginRepository::global().create_or_update_instance(config) {
                    tracing::error!("[SG.Config] plugin {id:?} create failed: {e}", id = id, e = e);
                }
            } else {
                tracing::error!("[SG.Config] plugin {id:?} not found");
            }
        }
        (ConfigType::Plugin { id }, ConfigEventType::Delete) => match PluginRepository::global().remove_instance(&id) {
            Ok(_mount_points) => {}
            Err(e) => {
                tracing::error!("[SG.Config] file to remove plugin {id:?} : {e}", id = id, e = e);
                return Err(e);
            }
        },
        (ConfigType::Global, _) => {
            let config = config.retrieve_config().await?;
            RunningSgGateway::global_reset().await;
            RunningSgGateway::global_init(config, gateway_shutdown_signal.child_token()).await;
        }
    }

    notify_config_applied(config).await
}
