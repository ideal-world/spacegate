use std::{
    collections::{BTreeMap, HashMap},
    net::SocketAddr,
    sync::{Arc, Mutex, OnceLock},
};

use crate::config::{matches_convert::convert_config_to_kernel, plugin_filter_dto::global_batch_mount_plugin, PluginConfig, SgProtocolConfig, SgTlsMode};

use hyper::Version;
use spacegate_config::{
    BackendHost, Config, ConfigItem, McpSessionAffinity, SgBalancePolicy, SgHttpMethodMatch, SgHttpPathMatch, SgHttpRouteMatch, SgMcpRoute, SgMcpTransport, SgRoute, TimeoutMode,
};
use spacegate_kernel::{
    helper_layers::mcp_proxy::{McpProxyLayer, McpTransport},
    helper_layers::reload::Reloader,
    listener::SgListen,
    service::http_gateway::{builder::default_gateway_route_fallback, create_http_router, HttpRouterService},
    ArcHyperService, BoxError, BoxLayer,
};
use spacegate_plugin::{mount::MountPointIndex, PluginRepository};
use std::time::Duration;
use std::vec::Vec;
use tokio::time::timeout;
use tracing::{debug, error, info, instrument, warn};

use tokio_rustls::rustls::{self, pki_types::PrivateKeyDer};
use tokio_util::sync::CancellationToken;

fn collect_http_route(
    gateway_name: Arc<str>,
    http_routes: impl IntoIterator<Item = (String, SgRoute)>,
) -> Result<HashMap<String, spacegate_kernel::service::http_route::HttpRoute>, BoxError> {
    http_routes
        .into_iter()
        .map(|(name, route)| {
            let (route, mcp_transport) = compile_route(route);
            let route_name: Arc<str> = name.clone().into();
            let mount_index = MountPointIndex::HttpRoute {
                gateway: gateway_name.clone(),
                route: route_name.clone(),
            };
            let plugins = route.plugins;
            let rules = route.rules;
            let rules = rules
                .into_iter()
                .enumerate()
                .map(|(rule_index, route_rule)| {
                    let mount_index = MountPointIndex::HttpRouteRule {
                        rule: rule_index,
                        gateway: gateway_name.clone(),
                        route: route_name.clone(),
                    };
                    let mut builder = spacegate_kernel::service::http_route::HttpRouteRule::builder();
                    if let Some(transport) = mcp_transport.clone() {
                        let transport = if transport == "streamable_http" {
                            McpTransport::StreamableHttp
                        } else {
                            McpTransport::LegacySse
                        };
                        builder = builder.plugin(BoxLayer::new(McpProxyLayer::new(transport)));
                    }
                    builder = if let Some(matches) = route_rule.matches {
                        builder.matches(matches.into_iter().map(convert_config_to_kernel).collect::<Result<Vec<_>, _>>()?)
                    } else {
                        builder.match_all()
                    };
                    let backends = route_rule
                        .backends
                        .into_iter()
                        .enumerate()
                        .map(|(backend_index, backend)| {
                            let mount_index = MountPointIndex::HttpBackend {
                                backend: backend_index,
                                rule: rule_index,
                                gateway: gateway_name.clone(),
                                route: route_name.clone(),
                            };
                            let host = backend.get_host();
                            let mut builder = spacegate_kernel::service::http_route::HttpBackend::builder();
                            let plugins = backend.plugins;
                            #[cfg(feature = "k8s")]
                            {
                                use crate::extension::k8s_service::K8sService;
                                use spacegate_kernel::helper_layers::map_request::{add_extension::add_extension, MapRequestLayer};
                                use spacegate_kernel::BoxLayer;
                                if let BackendHost::K8sService(ref data) = backend.host {
                                    let namespace_ext = K8sService(data.clone().into());
                                    // need to add to front
                                    builder = builder.plugin(BoxLayer::new(MapRequestLayer::new(add_extension(namespace_ext, true))))
                                }
                            }
                            builder = builder.host(host);
                            if let Some(port) = backend.port {
                                builder = builder.port(port)
                            }
                            if let Some(timeout) = backend.timeout_ms.map(|timeout| Duration::from_millis(timeout as u64)) {
                                builder = builder.timeout(timeout)
                            }
                            if backend.timeout_mode == Some(TimeoutMode::Disabled) {
                                builder = builder.disable_timeout()
                            }
                            let mut layer = if let BackendHost::File { path } = backend.host {
                                builder.file().path(path).build()
                            } else if let Some(protocol) = backend.protocol {
                                builder.schema(protocol.to_string()).build()
                            } else {
                                builder.build()
                            };
                            if backend.downgrade_http2.is_some() {
                                if let spacegate_kernel::service::http_route::Backend::Http { version, .. } = &mut layer.backend {
                                    version.replace(Version::HTTP_11);
                                }
                            }
                            global_batch_mount_plugin(plugins, &mut layer, mount_index)?;
                            Result::<_, BoxError>::Ok(layer)
                        })
                        .collect::<Result<Vec<_>, _>>()?;
                    builder = builder.backends(backends);
                    if let Some(timeout) = route_rule.timeout_ms {
                        builder = builder.timeout(Duration::from_millis(timeout as u64));
                    }
                    if route_rule.timeout_mode == Some(TimeoutMode::Disabled) {
                        builder = builder.disable_timeout();
                    }
                    if let Some(policy) = route_rule.balance_policy {
                        builder = builder.balance_policy(match policy {
                            SgBalancePolicy::Random => spacegate_kernel::service::http_route::BalancePolicyEnum::Random,
                            SgBalancePolicy::IpHash => spacegate_kernel::service::http_route::BalancePolicyEnum::IpHash,
                            SgBalancePolicy::McpSession => spacegate_kernel::service::http_route::BalancePolicyEnum::McpSession,
                        });
                    }
                    let mut layer = builder.build();
                    global_batch_mount_plugin(route_rule.plugins, &mut layer, mount_index)?;
                    Result::<_, BoxError>::Ok(layer)
                })
                .collect::<Result<Vec<_>, _>>()?;
            let mut layer =
                spacegate_kernel::service::http_route::HttpRoute::builder().hostnames(route.hostnames.unwrap_or_default()).rules(rules).priority(route.priority).build();
            layer.name = name.clone();
            global_batch_mount_plugin(plugins, &mut layer, mount_index)?;
            Ok((name, layer))
        })
        .collect::<Result<HashMap<String, _>, _>>()
}

fn compile_route(route: SgRoute) -> (crate::SgHttpRoute, Option<String>) {
    match route {
        SgRoute::Http(route) => (route, None),
        SgRoute::Mcp(route) => compile_mcp_route_to_http_route(route),
    }
}

fn compile_mcp_route_to_http_route(route: SgMcpRoute) -> (crate::SgHttpRoute, Option<String>) {
    let transport = route.transport.clone();
    let matches = match route.transport {
        SgMcpTransport::StreamableHttp => vec![
            mcp_path_method_match(route.path.clone(), "GET"),
            mcp_path_method_match(route.path.clone(), "POST"),
            mcp_path_method_match(route.path.clone(), "DELETE"),
        ],
        SgMcpTransport::LegacySse => {
            let legacy = route.legacy_sse.unwrap_or_else(|| spacegate_config::SgMcpLegacySse {
                sse_path: "/sse".to_string(),
                message_path: "/message".to_string(),
            });
            vec![mcp_path_method_match(legacy.sse_path, "GET"), mcp_path_method_match(legacy.message_path, "POST")]
        }
    };
    let timeout_mode = route.timeout_mode;
    let session_affinity = route.session_affinity;
    (
        crate::SgHttpRoute {
            route_name: route.route_name,
            hostnames: route.hostnames,
            plugins: route.plugins,
            rules: vec![spacegate_config::SgHttpRouteRule {
                matches: Some(matches),
                plugins: Vec::new(),
                backends: route
                    .backends
                    .into_iter()
                    .map(|mut backend| {
                        backend.timeout_mode.get_or_insert(timeout_mode.clone());
                        backend
                    })
                    .collect(),
                timeout_ms: None,
                timeout_mode: Some(timeout_mode),
                balance_policy: (session_affinity == McpSessionAffinity::McpSession).then_some(spacegate_config::SgBalancePolicy::McpSession),
            }],
            priority: 1,
        },
        Some(match transport {
            SgMcpTransport::StreamableHttp => "streamable_http".to_string(),
            SgMcpTransport::LegacySse => "legacy_sse".to_string(),
        }),
    )
}

fn mcp_path_method_match(path: String, method: impl Into<String>) -> SgHttpRouteMatch {
    SgHttpRouteMatch {
        path: Some(SgHttpPathMatch::Exact { value: path, replace: None }),
        header: None,
        query: None,
        method: Some(vec![SgHttpMethodMatch(method.into())]),
    }
}

fn sniff_timeout_from_env() -> Option<Duration> {
    if let Ok(value) = std::env::var("SPACEGATE_SNIFF_TIMEOUT_MS") {
        if let Ok(milliseconds) = value.parse::<u64>() {
            return Some(Duration::from_millis(milliseconds));
        }
    }
    std::env::var("SPACEGATE_SNIFF_TIMEOUT_SECS").ok().and_then(|value| value.parse::<u64>().ok()).map(Duration::from_secs)
}

/// Create a gateway service from plugins and http_routes
pub(crate) fn create_service(item: ConfigItem, reloader: Reloader<HttpRouterService>) -> Result<ArcHyperService, BoxError> {
    let gateway_name: Arc<str> = item.gateway.name.into();
    let http_routes = item.routes;
    let routes = collect_http_route(gateway_name.clone(), http_routes)?;
    let plugins = item.gateway.plugins.clone();
    let mut builder = spacegate_kernel::service::http_gateway::Gateway::builder(gateway_name.clone());
    if let Some(enable) = item.gateway.parameters.enable_x_request_id {
        builder = builder.x_request_id(enable);
    }
    let mut layer = builder.http_routers(routes).http_route_reloader(reloader).build();
    global_batch_mount_plugin(plugins, &mut layer, MountPointIndex::Gateway { gateway: gateway_name })?;
    let service = layer.as_service();
    Ok(service)
}

/// # Gateway
/// A running spacegate gateway instance
///
/// It's created by calling [start](RunningSgGateway::start).
///
/// And you can use [shutdown](RunningSgGateway::shutdown) to shutdown it manually.
///
/// Though, after it has been dropped, it will shutdown automatically.
pub struct RunningSgGateway {
    pub gateway_name: Arc<str>,
    token: CancellationToken,
    force_shutdown: CancellationToken,
    listeners_drained: Vec<tokio::sync::oneshot::Receiver<()>>,
    handle: tokio::task::JoinHandle<()>,
    pub reloader: Reloader<HttpRouterService>,
    shutdown_timeout: Duration,
    pub last_known_good_routes: BTreeMap<String, SgRoute>,
    compiled_routes: BTreeMap<String, Arc<spacegate_kernel::service::http_route::HttpRoute>>,
    pub config_status: spacegate_config::service::GatewayConfigStatus,
    pub gateway_config: spacegate_config::SgGateway,
}

#[derive(Clone)]
pub(crate) struct GatewayRouteSnapshot {
    routes: BTreeMap<String, SgRoute>,
    compiled: BTreeMap<String, Arc<spacegate_kernel::service::http_route::HttpRoute>>,
}
impl std::fmt::Debug for RunningSgGateway {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RunningSgGateway").field("shutdown_timeout", &self.shutdown_timeout).finish()
    }
}

pub static GLOBAL_STORE: OnceLock<Arc<Mutex<HashMap<String, RunningSgGateway>>>> = OnceLock::new();
impl RunningSgGateway {
    pub async fn global_init(config: Config, signal: CancellationToken) {
        for (id, spec) in config.plugins.into_inner() {
            if let Err(err) = PluginRepository::global().create_or_update_instance(PluginConfig {
                id: id.clone(),
                display_name: None,
                spec,
            }) {
                crate::config::record_plugin_error(&id, &err);
                tracing::error!("[SG.Config] fail to init plugin [{id}]: {err}", id = id.to_string());
            } else {
                crate::config::clear_plugin_error(&id);
            }
        }
        for (name, item) in config.gateways {
            match RunningSgGateway::create(item, signal.child_token()) {
                Ok(inst) => RunningSgGateway::global_save(name, inst),
                Err(e) => {
                    tracing::error!("[SG.Config] fail to init gateway [{name}]: {e}")
                }
            }
        }
    }
    pub async fn global_reset() {
        let store = Self::global_store();
        let mut task = tokio::task::JoinSet::new();
        {
            let mut g_store = store.lock().expect("poisoned lock");
            for (_, s) in g_store.drain() {
                task.spawn(s.shutdown());
            }
        }
        while let Some(res) = task.join_next().await {
            res.expect("tokio join error")
        }
        PluginRepository::global().clear_instances()
    }

    pub fn global_store() -> Arc<Mutex<HashMap<String, RunningSgGateway>>> {
        GLOBAL_STORE.get_or_init(Default::default).clone()
    }
    pub fn global_save(gateway_name: impl Into<String>, gateway: RunningSgGateway) {
        let global_store = Self::global_store();
        let mut global_store = global_store.lock().expect("poisoned lock");
        global_store.insert(gateway_name.into(), gateway);
    }

    pub fn global_remove(gateway_name: impl AsRef<str>) -> Option<RunningSgGateway> {
        let global_store = Self::global_store();
        let mut global_store = global_store.lock().expect("poisoned lock");
        global_store.remove(gateway_name.as_ref())
    }

    pub fn global_update(gateway_name: impl AsRef<str>, http_routes: BTreeMap<String, SgRoute>) -> Result<(), BoxError> {
        Self::global_update_report(
            gateway_name.as_ref(),
            spacegate_config::service::RouteLoadReport {
                routes: http_routes,
                invalid_routes: Vec::new(),
            },
        )
    }

    pub fn global_update_report(gateway_name: &str, report: spacegate_config::service::RouteLoadReport) -> Result<(), BoxError> {
        let store = Self::global_store();
        let mut store = store.lock().expect("gateway store lock");
        let gateway = store.get_mut(gateway_name).ok_or_else(|| format!("gateway {gateway_name} not running"))?;
        gateway.reload_routes(report);
        Ok(())
    }

    pub fn reload_routes(&mut self, report: spacegate_config::service::RouteLoadReport) {
        use spacegate_config::service::{InvalidConfigItem, RouteReloadIssue};
        let mut routes = BTreeMap::new();
        let mut compiled = BTreeMap::new();
        let mut invalid = report.invalid_routes;
        for (name, route) in report.routes {
            let result = spacegate_config::service::validate_route(&self.gateway_name, &name, &route)
                .and_then(|()| collect_http_route(self.gateway_name.clone(), [(name.clone(), route.clone())]));
            match result {
                Ok(mut entries) => {
                    compiled.insert(name.clone(), Arc::new(entries.remove(&name).expect("compiled route")));
                    routes.insert(name, route);
                }
                Err(error) => invalid.push(InvalidConfigItem { name, error: error.to_string() }),
            }
        }
        let mut issues = Vec::new();
        for issue in invalid {
            let fallback = self.compiled_routes.get(&issue.name).zip(self.last_known_good_routes.get(&issue.name));
            let using_lkg = fallback.is_some();
            tracing::error!(gateway = %self.gateway_name, route = %issue.name, error = %issue.error, using_lkg, "Route reload failed");
            if let Some((previous_compiled, previous_route)) = fallback {
                routes.insert(issue.name.clone(), previous_route.clone());
                compiled.insert(issue.name.clone(), previous_compiled.clone());
            }
            issues.push(RouteReloadIssue {
                route: issue.name,
                error: issue.error,
                using_lkg,
            });
        }
        self.reloader.reload(create_http_router(compiled.values().map(Arc::as_ref), default_gateway_route_fallback()));
        self.last_known_good_routes = routes;
        self.compiled_routes = compiled;
        issues.sort_by(|left, right| left.route.cmp(&right.route));
        self.config_status = spacegate_config::service::GatewayConfigStatus {
            routes: issues,
            ..Default::default()
        };
    }

    pub(crate) fn route_snapshot(&self) -> GatewayRouteSnapshot {
        GatewayRouteSnapshot {
            routes: self.last_known_good_routes.clone(),
            compiled: self.compiled_routes.clone(),
        }
    }

    pub(crate) fn restore_route_snapshot(&mut self, snapshot: GatewayRouteSnapshot) {
        self.last_known_good_routes = snapshot.routes;
        self.compiled_routes = snapshot.compiled;
        self.reloader.reload(create_http_router(self.compiled_routes.values().map(Arc::as_ref), default_gateway_route_fallback()));
    }
    /// Start a gateway from plugins and http_routes
    #[instrument(fields(gateway=%config_item.gateway.name), skip_all, err)]
    pub fn create(mut config_item: ConfigItem, cancel_token: CancellationToken) -> Result<Self, BoxError> {
        #[allow(unused_mut)]
        // let mut builder_ext = hyper::http::Extensions::new();
        #[cfg(feature = "cache")]
        {
            if let Some(url) = &config_item.gateway.parameters.redis_url {
                let url: Arc<str> = url.clone().into();
                let parameters = &config_item.gateway.parameters;
                let defaults = spacegate_ext_redis::RedisPoolConfig::default();
                let pool_config = spacegate_ext_redis::RedisPoolConfig {
                    max_size: parameters.redis_pool_max_size.unwrap_or(defaults.max_size),
                    wait_timeout: Duration::from_millis(parameters.redis_pool_wait_timeout_ms.unwrap_or(defaults.wait_timeout.as_millis() as u64)),
                    create_timeout: Duration::from_millis(parameters.redis_pool_create_timeout_ms.unwrap_or(defaults.create_timeout.as_millis() as u64)),
                    recycle_timeout: Duration::from_millis(parameters.redis_pool_recycle_timeout_ms.unwrap_or(defaults.recycle_timeout.as_millis() as u64)),
                };
                // builder_ext.insert(crate::extension::redis_url::RedisUrl(url.clone()));
                // builder_ext.insert(spacegate_kernel::extension::GatewayName(config.gateway.name.clone().into()));
                // Initialize cache instances
                tracing::trace!("Initialize cache client...url:{url}");
                let client = spacegate_ext_redis::RedisClient::new_with_pool_config(url.as_ref(), pool_config)?;
                spacegate_ext_redis::RedisClientRepo::global().add(&config_item.gateway.name, client);
            }
        }
        tracing::info!("[SG.Server] start gateway");
        let reloader = <Reloader<HttpRouterService>>::default();
        let gateway = config_item.gateway.clone();
        let last_known_good_routes = std::mem::take(&mut config_item.routes);
        let compiled_routes =
            collect_http_route(gateway.name.clone().into(), last_known_good_routes.clone())?.into_iter().map(|(name, route)| (name, Arc::new(route))).collect::<BTreeMap<_, _>>();
        let service = create_service(config_item, reloader.clone())?;
        reloader.reload(create_http_router(compiled_routes.values().map(Arc::as_ref), default_gateway_route_fallback()));
        if gateway.listeners.is_empty() {
            error!("[SG.Server] Missing Listeners");
        }

        let gateway_name: Arc<str> = Arc::from(gateway.name.to_string());
        let force_shutdown = CancellationToken::new();
        let mut listens: Vec<SgListen> = Vec::new();
        for listener in &gateway.listeners {
            let ip = listener.ip.unwrap_or(std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED));
            let addr = SocketAddr::new(ip, listener.port);
            let mut listen = SgListen::new(addr, cancel_token.child_token()).with_listener_id(addr.to_string()).with_force_shutdown(force_shutdown.child_token());
            if let Some(sniff_timeout) = sniff_timeout_from_env() {
                listen = listen.with_sniff_timeout(sniff_timeout);
            }
            if let SgProtocolConfig::Https { ref tls } = listener.protocol {
                tracing::debug!("[SG.Server] Tls is init...mode:{:?}", tls.mode);
                if SgTlsMode::Terminate == tls.mode {
                    {
                        let certs = rustls_pemfile::certs(&mut tls.cert.as_bytes()).filter_map(Result::ok).collect::<Vec<_>>();
                        let mut tls_key = tls.key.as_bytes();
                        let mut keys = rustls_pemfile::read_all(&mut tls_key).filter_map(Result::ok);

                        let key = keys.find_map(|key| {
                            debug!("key item: {:?}", key);
                            match key {
                                rustls_pemfile::Item::Pkcs1Key(k) => Some(PrivateKeyDer::Pkcs1(k)),
                                rustls_pemfile::Item::Pkcs8Key(k) => Some(PrivateKeyDer::Pkcs8(k)),
                                rustls_pemfile::Item::Sec1Key(k) => Some(PrivateKeyDer::Sec1(k)),
                                rest => {
                                    warn!("Unsupported key type: {:?}", rest);
                                    None
                                }
                            }
                        });
                        if let Some(key) = key {
                            info!("[SG.Server] using cert key {key:?}");
                            let _ = rustls::crypto::ring::default_provider().install_default();
                            let builder = rustls::ServerConfig::builder().with_no_client_auth();
                            let mut tls_server_cfg = if let Some(ref host_name) = listener.hostname {
                                info!("Using SNI resolver");
                                let mut resolver = rustls::server::ResolvesServerCertUsingSni::new();
                                let provider = rustls::crypto::CryptoProvider::get_default().expect("should installed");
                                let signed_key = provider.key_provider.load_private_key(key)?;
                                let ck = rustls::sign::CertifiedKey::new(certs, signed_key);
                                resolver.add(host_name, ck)?;
                                builder.with_cert_resolver(Arc::new(resolver))
                            } else {
                                info!("Using single cert");
                                builder.with_single_cert(certs, key)?
                            };
                            tls_server_cfg.alpn_protocols = vec![b"http/1.1".to_vec(), b"h2".to_vec()];
                            tls_server_cfg.ignore_client_order = true;
                            tls_server_cfg.enable_secret_extraction = true;
                            listen.add_service(service.clone().https_with_gateway_name(tls_server_cfg, gateway_name.clone()))
                        } else {
                            error!("[SG.Server] Can not found a valid Tls private key");
                        }
                    };
                }
            } else {
                listen.add_service(service.clone().http_with_gateway_name(gateway_name.clone()));
            }
            listens.push(listen)
        }

        // let cancel_guard = cancel_token.clone().drop_guard();
        let cancel_task = cancel_token.clone().cancelled_owned();
        let (listens, listeners_drained): (Vec<_>, Vec<_>) = listens
            .into_iter()
            .map(|listen| {
                let (completed, drained) = tokio::sync::oneshot::channel();
                ((listen, completed), drained)
            })
            .unzip();
        let handle = {
            let gateway_name = gateway_name.clone();
            tokio::task::spawn(async move {
                let mut join_set = tokio::task::JoinSet::new();
                for (listen, completed) in listens {
                    join_set.spawn(async move {
                        let id = listen.listener_id.clone();
                        if let Err(e) = listen.listen().await {
                            tracing::error!("[Sg.Server] listen error: {e}")
                        }
                        let _ = completed.send(());
                        tracing::info!("[Sg.Server] listener[{id}] quit listening")
                    });
                }
                tracing::info!(gateway = gateway_name.as_ref(), "[Sg.Server] start all listeners");
                cancel_task.await;
                while let Some(result) = join_set.join_next().await {
                    if let Err(_e) = result {}
                }
                tracing::info!(gateway = gateway_name.as_ref(), "[Sg.Server] cancelled");
            })
        };
        tracing::info!("[SG.Server] start finished");
        Ok(RunningSgGateway {
            gateway_name: gateway_name.clone(),
            token: cancel_token,
            force_shutdown,
            listeners_drained,
            handle,
            shutdown_timeout: Duration::from_secs(10),
            reloader,
            last_known_good_routes,
            compiled_routes,
            config_status: Default::default(),
            gateway_config: gateway,
        })
    }

    /// 停止接收新连接，超时后强制中止并等待所有监听器及在途连接完成清理。
    ///
    /// 不关闭进程级遥测；宿主仍须完成自己的资源清理后调用
    /// [`crate::observability::shutdown`]。
    pub async fn shutdown(mut self) {
        self.token.cancel();
        #[cfg(feature = "cache")]
        {
            let name = self.gateway_name.clone();
            tracing::trace!("[SG.Cache] Remove cache client...");
            spacegate_ext_redis::global_repo().remove(name.as_ref());
        }
        match timeout(self.shutdown_timeout, &mut self.handle).await {
            Ok(_) => {}
            Err(e) => {
                tracing::warn!("[SG.Server] Wait shutdown timeout:{e}");
                self.force_shutdown.cancel();
                for drained in self.listeners_drained {
                    if drained.await.is_err() {
                        tracing::error!("[SG.Server] Listener exited without confirming connection cleanup");
                    }
                }
                if timeout(Duration::from_secs(1), &mut self.handle).await.is_err() {
                    self.handle.abort();
                    let _ = self.handle.await;
                    tracing::error!("[SG.Server] Gateway task aborted after listener cleanup");
                }
            }
        };
        tracing::info!("[SG.Server] Gateway shutdown");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use spacegate_config::{PluginBinding, PluginInstanceName, SgBackendRef, SgHttpRoute, SgHttpRouteRule, SgMcpLegacySse};
    use spacegate_plugin::Plugin;

    #[tokio::test]
    async fn shutdown_deadline_drops_endless_stream_before_returning() {
        use hyper::{
            body::{Body, Bytes, Frame},
            service::service_fn,
            Response,
        };
        use std::{
            convert::Infallible,
            pin::Pin,
            sync::atomic::{AtomicBool, Ordering},
            task::{Context, Poll},
        };
        use tracing_subscriber::prelude::*;

        struct RequestClosed(Arc<AtomicBool>);
        impl tracing_subscriber::Layer<tracing_subscriber::Registry> for RequestClosed {
            fn on_close(&self, id: tracing::span::Id, context: tracing_subscriber::layer::Context<'_, tracing_subscriber::Registry>) {
                if context.span(&id).expect("closed span").metadata().name() == "http.server.request" {
                    self.0.store(true, Ordering::SeqCst);
                }
            }
        }
        let request_closed = Arc::new(AtomicBool::new(false));
        let subscriber = tracing_subscriber::registry().with(RequestClosed(request_closed.clone()));
        let _subscriber = tracing::subscriber::set_default(subscriber);

        struct EndlessBody {
            dropped: Arc<AtomicBool>,
            sent_initial: bool,
        }
        impl Body for EndlessBody {
            type Data = Bytes;
            type Error = Infallible;

            fn poll_frame(mut self: Pin<&mut Self>, _context: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
                if !self.sent_initial {
                    self.sent_initial = true;
                    return Poll::Ready(Some(Ok(Frame::data(Bytes::from_static(b"data: initial\n\n")))));
                }
                Poll::Pending
            }
        }
        impl Drop for EndlessBody {
            fn drop(&mut self) {
                self.dropped.store(true, Ordering::SeqCst);
            }
        }

        let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("gateway probe");
        let address = probe.local_addr().expect("gateway address");
        drop(probe);
        let mut item = ConfigItem::default();
        item.gateway.name = "endless-stream-shutdown".into();
        item.gateway.listeners = vec![spacegate_config::SgListener {
            ip: Some(address.ip()),
            port: address.port(),
            ..Default::default()
        }];
        let mut gateway = RunningSgGateway::create(item, CancellationToken::new()).expect("gateway");
        gateway.shutdown_timeout = Duration::from_millis(100);
        let dropped = Arc::new(AtomicBool::new(false));
        let body_dropped = dropped.clone();
        let service = ArcHyperService::new(service_fn(move |_request: spacegate_kernel::SgRequest| {
            let body = EndlessBody {
                dropped: body_dropped.clone(),
                sent_initial: false,
            };
            async move { Ok::<_, Infallible>(Response::builder().header("content-type", "text/event-stream").body(spacegate_kernel::SgBody::new(body)).expect("SSE response")) }
        }));
        gateway.reloader.reload(create_http_router(std::iter::empty(), service));
        let mut client = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match tokio::net::TcpStream::connect(address).await {
                    Ok(client) => break client,
                    Err(error) if error.kind() == std::io::ErrorKind::ConnectionRefused => tokio::time::sleep(Duration::from_millis(1)).await,
                    Err(error) => panic!("gateway connection: {error}"),
                }
            }
        })
        .await
        .expect("gateway bind timeout");
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        client.write_all(b"GET /endless HTTP/1.1\r\nHost: localhost\r\n\r\n").await.expect("stream request");
        tokio::time::timeout(Duration::from_secs(2), async {
            let mut response = Vec::new();
            while !response.windows(b"data: initial\n\n".len()).any(|bytes| bytes == b"data: initial\n\n") {
                let mut buffer = [0; 1024];
                let received = client.read(&mut buffer).await.expect("SSE response");
                assert!(received > 0, "SSE must remain open");
                response.extend_from_slice(&buffer[..received]);
            }
        })
        .await
        .expect("initial SSE frame timeout");
        assert!(!dropped.load(Ordering::SeqCst));
        let started = tokio::time::Instant::now();
        tokio::time::timeout(Duration::from_secs(2), gateway.shutdown()).await.expect("bounded gateway shutdown");
        assert!(started.elapsed() >= Duration::from_millis(100), "stream must reach the drain deadline");
        assert!(
            dropped.load(Ordering::SeqCst),
            "connection response body must be dropped before shutdown returns with the runtime alive"
        );
        assert!(request_closed.load(Ordering::SeqCst), "cancelled request span must close before shutdown returns");
    }

    struct RequiredAuth;
    impl spacegate_plugin::Plugin for RequiredAuth {
        const CODE: &'static str = "reload-test-required-auth";
        async fn call(&self, _request: spacegate_plugin::SgRequest, _inner: spacegate_plugin::Inner) -> Result<spacegate_plugin::SgResponse, BoxError> {
            Ok(hyper::Response::builder().status(403).body(spacegate_kernel::SgBody::empty()).unwrap())
        }
        fn create(_config: PluginConfig) -> Result<Self, BoxError> {
            Ok(Self)
        }
    }

    struct StartupFailurePlugin;
    impl spacegate_plugin::Plugin for StartupFailurePlugin {
        const CODE: &'static str = "startup-init-failure";
        async fn call(&self, _request: spacegate_plugin::SgRequest, _inner: spacegate_plugin::Inner) -> Result<spacegate_plugin::SgResponse, BoxError> {
            Ok(hyper::Response::builder().status(500).body(spacegate_kernel::SgBody::empty()).unwrap())
        }
        fn create(_config: PluginConfig) -> Result<Self, BoxError> {
            Err("startup plugin initialization failed".into())
        }
    }

    #[tokio::test]
    async fn startup_plugin_failure_is_reported_and_referenced_route_is_not_mounted() {
        let _guard = crate::config::TEST_CONFIG_LOCK.lock().await;
        use spacegate_config::PluginInstanceMap;

        StartupFailurePlugin::register(PluginRepository::global());
        let unique = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let gateway_name = format!("startup-plugin-failure-{unique}");
        let plugin_id = spacegate_config::PluginInstanceId::new(StartupFailurePlugin::CODE, PluginInstanceName::named(format!("instance-{unique}")));
        let route_name = "protected".to_string();
        let route = SgHttpRoute {
            route_name: route_name.clone(),
            plugins: vec![plugin_id.clone().into()],
            rules: vec![SgHttpRouteRule {
                matches: Some(vec![SgHttpRouteMatch {
                    path: Some(SgHttpPathMatch::Exact {
                        value: "/protected".into(),
                        replace: None,
                    }),
                    ..Default::default()
                }]),
                ..Default::default()
            }],
            ..Default::default()
        }
        .into();
        let mut item = ConfigItem::default();
        item.gateway.name = gateway_name.clone();
        item.routes.insert(route_name, route);
        let config = Config {
            gateways: [(gateway_name.clone(), item)].into(),
            plugins: PluginInstanceMap::from_config_vec(vec![PluginConfig::new(plugin_id.clone(), spacegate_plugin::serde_json::json!({}))]),
            ..Default::default()
        };

        RunningSgGateway::global_init(config, CancellationToken::new()).await;

        let snapshot = crate::config::config_status_snapshot();
        let plugin_error = snapshot["plugins"][plugin_id.to_string()].as_str().expect("startup plugin error");
        assert!(plugin_error.contains("startup plugin initialization failed"), "unexpected plugin error: {plugin_error}");
        assert!(
            !RunningSgGateway::global_store().lock().unwrap().contains_key(&gateway_name),
            "failed plugin route was mounted without its plugin"
        );

        crate::config::clear_plugin_error(&plugin_id);
    }

    pub(crate) fn reload_test_route(name: &str, path: &str, port: u16) -> SgRoute {
        spacegate_config::SgHttpRoute {
            route_name: name.into(),
            rules: vec![spacegate_config::SgHttpRouteRule {
                matches: Some(vec![SgHttpRouteMatch {
                    path: Some(SgHttpPathMatch::Exact {
                        value: path.into(),
                        replace: None,
                    }),
                    ..Default::default()
                }]),
                backends: vec![SgBackendRef {
                    host: BackendHost::Host { host: "127.0.0.1".into() },
                    port: Some(port),
                    ..Default::default()
                }],
                ..Default::default()
            }],
            ..Default::default()
        }
        .into()
    }

    async fn request_status(gateway: &RunningSgGateway, path: &str) -> u16 {
        use hyper::service::Service;
        let future = {
            let router = gateway.reloader.service.get().unwrap().read().unwrap();
            router.call(hyper::Request::builder().uri(format!("http://localhost{path}")).body(spacegate_kernel::SgBody::empty()).unwrap())
        };
        future.await.unwrap().status().as_u16()
    }

    async fn backend_with_status(status: u16) -> (u16, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut socket = BufReader::new(socket);
                    loop {
                        let mut line = String::new();
                        if socket.read_line(&mut line).await.unwrap() == 0 {
                            return;
                        }
                        if line == "\r\n" {
                            break;
                        }
                    }
                    socket.get_mut().write_all(format!("HTTP/1.1 {status} OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
                });
            }
        });
        (port, task)
    }

    #[tokio::test]
    async fn partial_reload_keeps_lkg_applies_good_route_skips_new_invalid_and_recovers() {
        use spacegate_config::service::{InvalidConfigItem, RouteLoadReport};
        let (old_port, old_backend) = backend_with_status(201).await;
        let (new_port, new_backend) = backend_with_status(202).await;
        let mut item = ConfigItem::default();
        item.gateway.name = "partial-reload".into();
        item.routes.insert("route-good".into(), reload_test_route("route-good", "/good-v1", old_port));
        item.routes.insert("route-bad".into(), reload_test_route("route-bad", "/bad-v1", old_port));
        let mut gateway = RunningSgGateway::create(item, CancellationToken::new()).unwrap();
        assert_eq!(request_status(&gateway, "/bad-v1").await, 201);
        gateway.reload_routes(RouteLoadReport {
            routes: [("route-good".into(), reload_test_route("route-good", "/good-v2", new_port))].into(),
            invalid_routes: vec![
                InvalidConfigItem {
                    name: "route-bad".into(),
                    error: "invalid JSON".into(),
                },
                InvalidConfigItem {
                    name: "route-new".into(),
                    error: "invalid JSON".into(),
                },
            ],
        });
        assert_eq!(request_status(&gateway, "/good-v1").await, 404);
        assert_eq!(request_status(&gateway, "/good-v2").await, 202);
        assert_eq!(request_status(&gateway, "/bad-v1").await, 201);
        assert!(gateway.config_status.routes.iter().any(|issue| issue.route == "route-bad" && issue.using_lkg));
        assert!(gateway.config_status.routes.iter().any(|issue| issue.route == "route-new" && !issue.using_lkg));
        assert!(!gateway.last_known_good_routes.contains_key("route-new"));
        gateway.reload_routes(RouteLoadReport {
            routes: [
                ("route-good".into(), reload_test_route("route-good", "/good-v2", new_port)),
                ("route-bad".into(), reload_test_route("route-bad", "/bad-v2", new_port)),
            ]
            .into(),
            invalid_routes: Vec::new(),
        });
        assert_eq!(request_status(&gateway, "/bad-v1").await, 404);
        assert_eq!(request_status(&gateway, "/bad-v2").await, 202);
        assert!(gateway.config_status.routes.is_empty());
        gateway.shutdown().await;
        old_backend.abort();
        new_backend.abort();
    }

    #[tokio::test]
    async fn failed_plugin_mount_and_compile_keep_previous_compiled_route() {
        use spacegate_config::service::RouteLoadReport;
        use spacegate_plugin::Plugin;
        RequiredAuth::register(PluginRepository::global());
        let id = spacegate_config::PluginInstanceId::new(RequiredAuth::CODE, PluginInstanceName::mono());
        PluginRepository::global().create_or_update_instance(PluginConfig::new(id.clone(), spacegate_plugin::serde_json::json!({}))).unwrap();
        let mut item = ConfigItem::default();
        item.gateway.name = "secure-reload".into();
        let mut original = reload_test_route("protected", "/old", 1);
        if let SgRoute::Http(route) = &mut original {
            route.plugins.push(id.clone().into());
        }
        item.routes.insert("protected".into(), original);
        let mut gateway = RunningSgGateway::create(item, CancellationToken::new()).unwrap();
        let old_compiled = gateway.compiled_routes["protected"].clone();
        let mut invalid = reload_test_route("protected", "/unprotected", 2);
        if let SgRoute::Http(route) = &mut invalid {
            route.plugins.push(PluginBinding::new("unknown-required-auth", PluginInstanceName::mono(), 0));
        }
        gateway.reload_routes(RouteLoadReport {
            routes: [("protected".into(), invalid)].into(),
            invalid_routes: Vec::new(),
        });
        assert!(Arc::ptr_eq(&gateway.compiled_routes["protected"], &old_compiled));
        assert_eq!(request_status(&gateway, "/old").await, 403);
        assert_eq!(request_status(&gateway, "/unprotected").await, 404);
        assert!(gateway.config_status.routes[0].using_lkg);
        assert!(gateway.config_status.routes[0].error.contains("unknown-required-auth"));
        let mut invalid = reload_test_route("protected", "/bad-regex", 1);
        if let SgRoute::Http(route) = &mut invalid {
            route.rules[0].matches.as_mut().unwrap()[0].path = Some(SgHttpPathMatch::RegExp { value: "[".into(), replace: None });
        }
        gateway.reload_routes(RouteLoadReport {
            routes: [("protected".into(), invalid)].into(),
            invalid_routes: Vec::new(),
        });
        assert_eq!(request_status(&gateway, "/old").await, 403);
        assert!(Arc::ptr_eq(&gateway.compiled_routes["protected"], &old_compiled));
        gateway.shutdown().await;
        PluginRepository::global().remove_instance(&id).unwrap();
    }

    fn backend() -> SgBackendRef {
        SgBackendRef {
            host: BackendHost::Host { host: "127.0.0.1".to_string() },
            port: Some(9001),
            ..Default::default()
        }
    }

    fn match_path_method(route_match: &SgHttpRouteMatch) -> (&str, &str) {
        let path = match route_match.path.as_ref().expect("path match") {
            SgHttpPathMatch::Exact { value, .. } => value.as_str(),
            _ => panic!("MCP route should compile to exact path match"),
        };
        let method = route_match.method.as_ref().expect("method match")[0].0.as_str();
        (path, method)
    }

    /// Verifies that MCP route compilation retains plugin identities and their configured priorities.
    #[test]
    fn mcp_route_preserves_plugin_bindings_and_priority() {
        let plugins = vec![
            PluginBinding::new("native", PluginInstanceName::named("auth"), 100),
            PluginBinding::new("wasm", PluginInstanceName::named("example-filter"), 20),
        ];
        let (route, _transport) = compile_mcp_route_to_http_route(SgMcpRoute {
            kind: spacegate_config::SgRouteKind::McpRoute,
            route_name: "mcp".to_string(),
            hostnames: None,
            transport: SgMcpTransport::StreamableHttp,
            path: "/mcp".to_string(),
            legacy_sse: None,
            backends: vec![backend()],
            plugins: plugins.clone(),
            timeout_mode: TimeoutMode::Disabled,
            session_affinity: McpSessionAffinity::McpSession,
        });

        assert_eq!(route.plugins, plugins);
    }

    #[test]
    fn streamable_http_mcp_route_compiles_to_get_and_post_with_mcp_defaults() {
        let (route, transport) = compile_mcp_route_to_http_route(SgMcpRoute {
            kind: spacegate_config::SgRouteKind::McpRoute,
            route_name: "mcp".to_string(),
            hostnames: None,
            transport: SgMcpTransport::StreamableHttp,
            path: "/mcp".to_string(),
            legacy_sse: None,
            backends: vec![backend()],
            plugins: Vec::new(),
            timeout_mode: TimeoutMode::Disabled,
            session_affinity: McpSessionAffinity::McpSession,
        });

        assert_eq!(transport.as_deref(), Some("streamable_http"));
        let rule = route.rules.first().expect("compiled rule");
        let matches = rule.matches.as_ref().expect("compiled matches");
        assert_eq!(
            matches.iter().map(match_path_method).collect::<Vec<_>>(),
            vec![("/mcp", "GET"), ("/mcp", "POST"), ("/mcp", "DELETE")]
        );
        assert_eq!(rule.timeout_mode, Some(TimeoutMode::Disabled));
        assert_eq!(rule.backends[0].timeout_mode, Some(TimeoutMode::Disabled));
        assert_eq!(rule.balance_policy, Some(SgBalancePolicy::McpSession));
    }

    #[test]
    fn legacy_sse_mcp_route_compiles_to_sse_get_and_message_post() {
        let (route, transport) = compile_mcp_route_to_http_route(SgMcpRoute {
            kind: spacegate_config::SgRouteKind::McpRoute,
            route_name: "mcp-sse".to_string(),
            hostnames: None,
            transport: SgMcpTransport::LegacySse,
            path: "/ignored".to_string(),
            legacy_sse: Some(SgMcpLegacySse {
                sse_path: "/events".to_string(),
                message_path: "/messages".to_string(),
            }),
            backends: vec![backend()],
            plugins: Vec::new(),
            timeout_mode: TimeoutMode::Disabled,
            session_affinity: McpSessionAffinity::McpSession,
        });

        assert_eq!(transport.as_deref(), Some("legacy_sse"));
        let rule = route.rules.first().expect("compiled rule");
        let matches = rule.matches.as_ref().expect("compiled matches");
        assert_eq!(matches.iter().map(match_path_method).collect::<Vec<_>>(), vec![("/events", "GET"), ("/messages", "POST")]);
    }
}
