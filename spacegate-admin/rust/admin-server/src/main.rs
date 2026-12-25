use axum::{http::Request, Router};
use spacegate_config::service::*;
use state::{AppState, PluginRuntimeSync};
use std::{net::SocketAddr, sync::Arc};
use tower_http::trace::TraceLayer;
use tracing::Span;
pub mod clap;
pub mod error;
pub mod mw;
pub mod service;
pub mod state;
pub trait Backend: Create + Retrieve + Update + Delete + Rename + Send + Sync + 'static {}

impl<T> Backend for T where T: Create + Retrieve + Update + Delete + Rename + Send + Sync + 'static {}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    use tracing_subscriber::{fmt, prelude::*, EnvFilter};
    tracing_subscriber::registry().with(fmt::layer()).with(EnvFilter::from_default_env()).init();
    let args = <crate::clap::Args as ::clap::Parser>::parse();
    tracing::info!(host = %args.host, port = args.port, config = ?args.config, "Admin server starting");
    if let Ok(url) = std::env::var("GATEWAY_API_URL") {
        let parsed = reqwest::Url::parse(&url)?;
        if !matches!(parsed.scheme(), "http" | "https")
            || parsed.host_str().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || parsed.path() != "/"
        {
            return Err("GATEWAY_API_URL must be an HTTP(S) origin without credentials, path, query or fragment".into());
        }
    }
    let addr = SocketAddr::new(args.host, args.port);
    let sec = args.key.map(|k| k.0.into());
    let digest: Option<Arc<[u8; 32]>> = args.sk.map(|sk| {
        let out = <sha2::Sha256 as digest::Digest>::digest(sk);
        let out: [u8; 32] = out.into();
        Arc::new(out)
    });
    // let schemas = args.schemas.load_all()?;
    let app = match args.config {
        clap::ConfigBackend::File(path) => {
            let backend = spacegate_config::service::fs::Fs::new(path, config_format::Json::default());
            create_app(backend, PluginRuntimeSync::File, sec, digest)
        }
        clap::ConfigBackend::K8s(ns) => {
            let backend = spacegate_config::service::k8s::K8s::with_default_client(ns).await?.with_gateway_selection(args.gateway_class_name, args.gateway_instance);
            create_app(backend, PluginRuntimeSync::Kubernetes, sec, digest)
        }
    };
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(
        listener,
        app.layer(TraceLayer::new_for_http().on_request(|req: &Request<_>, _span: &Span| {
            tracing::debug!("new request: {} {}", req.method(), req.uri());
        })),
    )
    .with_graceful_shutdown(async move {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await?;
    Ok(())
}

/// create app for an backend
pub fn create_app<B>(backend: B, plugin_runtime_sync: PluginRuntimeSync, sec: Option<Arc<[u8]>>, sk_digest: Option<Arc<[u8; 32]>>) -> Router<()>
where
    B: Discovery + Create + Retrieve + Update + Delete + Send + Sync + 'static,
{
    let state = AppState {
        backend: Arc::new(backend),
        plugin_runtime_sync,
        version: mw::version_control::Version::new(),
        secret: sec,
        sk_digest,
        // plugin_schemas: Arc::new(schemas.into()),
    };
    service::router(state)
}
