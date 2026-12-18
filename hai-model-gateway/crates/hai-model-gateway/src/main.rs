use std::path::PathBuf;
use std::sync::Arc;

use hai_model_core::credentials::{CredentialResolver, InMemoryCredentialCache};
use hai_model_core::entry::BodyBudget;
use hai_model_core::pipeline::ModelGatewayPipeline;
use hai_model_core::spool::{AuditSpool, NoopBodyObjectStore};
use hai_quota_core::{AnyQuotaEngine, InMemoryQuotaEngine, RedisQuotaEngine};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use tracing::{error, info, warn};
use tracing_subscriber::EnvFilter;

use hai_model_gateway::clients::hub::HubClient;
use hai_model_gateway::clients::observe::{
    spawn_spool_worker, AnyBodyObjectStore, HttpAuditIngestTransport, S3SigV4BodyStore,
};
use hai_model_gateway::clients::redis_cred::{AnyCredentialCache, RedisCredentialCache};
use hai_model_gateway::clients::upstream::ReqwestUpstreamTransport;
use hai_model_gateway::config::GatewayConfig;
use hai_model_gateway::server::{build_router, AppState};

#[tokio::main]
async fn main() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt().with_env_filter(filter).init();

    let cfg_path = std::env::var("HAI_MGW_CONFIG")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);

    let cfg = match GatewayConfig::load_from_file_and_env(cfg_path.as_deref()) {
        Ok(c) => c,
        Err(err) => {
            error!(error = %err, "failed to load hai-model-gateway configuration");
            std::process::exit(1);
        }
    };

    info!(
        instance_id = %cfg.gateway_instance_id,
        listen_addr = %cfg.listen_addr,
        enable_responses_api = cfg.enable_responses_api,
        trust_enabled = cfg.trust.enabled,
        transport_mode = %cfg.internal_transport_mode,
        "starting hai-model-gateway"
    );

    // Optional Redis connection (shared non-evicting single-master Redis in production).
    let redis_conn = if !cfg.redis.url.trim().is_empty() {
        match redis::Client::open(cfg.redis.url.as_str()) {
            Ok(client) => match client.get_connection_manager().await {
                Ok(mgr) => {
                    info!("connected to Redis successfully");
                    Some(mgr)
                }
                Err(err) => {
                    error!(error = %err, "failed to connect to Redis");
                    std::process::exit(1);
                }
            },
            Err(err) => {
                error!(error = %err, "invalid Redis URL");
                std::process::exit(1);
            }
        }
    } else {
        warn!("redis.url is empty; using in-memory quota and credential stores (standalone/dev mode)");
        None
    };

    // Quota engine (Redis 5-key asset.lua protocol or InMemory).
    let quota_engine = if let Some(conn) = redis_conn.clone() {
        let engine = RedisQuotaEngine::new(conn, cfg.queue.clone());
        match engine.bootstrap_or_adopt().await {
            Ok(epoch) => info!(%epoch, namespace = %cfg.queue.namespace, "bootstrapped/adopted Redis quota epoch"),
            Err(err) => warn!(error = %err, "Redis quota bootstrap deferred until first admission"),
        }
        AnyQuotaEngine::Redis(engine)
    } else {
        AnyQuotaEngine::InMemory(InMemoryQuotaEngine::new(cfg.queue.clone()))
    };

    // Credential cache (`cred_upsert.lua` on Redis or InMemory monotonic floor).
    let cred_cache = if let Some(conn) = redis_conn.clone() {
        AnyCredentialCache::Redis(RedisCredentialCache::new(conn))
    } else {
        AnyCredentialCache::InMemory(InMemoryCredentialCache::new())
    };

    let hub_client = match HubClient::new(cfg.hub.clone(), redis_conn, cfg.redis.binding_cache_ttl_secs) {
        Ok(c) => c,
        Err(err) => {
            error!(error = %err, "failed to initialize Hub client");
            std::process::exit(1);
        }
    };

    let upstream_transport = match ReqwestUpstreamTransport::new() {
        Ok(u) => u,
        Err(err) => {
            error!(error = %err, "failed to initialize upstream HTTP transport");
            std::process::exit(1);
        }
    };

    let body_store = if cfg.s3.enabled {
        match S3SigV4BodyStore::new(cfg.s3.clone()) {
            Ok(s3) => Arc::new(AnyBodyObjectStore::S3(s3)),
            Err(err) => {
                error!(error = %err, "failed to initialize S3/OBS body store");
                std::process::exit(1);
            }
        }
    } else {
        Arc::new(AnyBodyObjectStore::Noop(NoopBodyObjectStore))
    };

    // Local RWO PVC Spool (fail-open if locked/unavailable).
    let shutdown = CancellationToken::new();
    let spool = if cfg.spool.enabled {
        match AuditSpool::open(cfg.to_spool_config()) {
            Ok(sp) => {
                info!(dir = %sp.instance_dir().display(), "opened local RWO audit spool");
                if let Ok(ingest) = HttpAuditIngestTransport::new(
                    cfg.hub.observe_ingest_url.clone(),
                    cfg.hub.service_token.clone(),
                ) {
                    let notify = Arc::new(Notify::new());
                    let _handle = spawn_spool_worker(
                        sp.clone(),
                        ingest,
                        notify,
                        cfg.spool.drain_interval_secs,
                        shutdown.clone(),
                    );
                }
                Some(sp)
            }
            Err(err) => {
                warn!(error = %err, "failed to open local audit spool; continuing in fail-open mode");
                None
            }
        }
    } else {
        None
    };

    let pipeline = ModelGatewayPipeline {
        config: cfg.to_pipeline_config(),
        body_budget: BodyBudget::default(),
        auth_binding: hub_client.clone(),
        credentials: CredentialResolver::new(cred_cache, hub_client),
        quota: quota_engine,
        upstream: upstream_transport,
        body_store,
        spool,
    };

    let state = AppState::new(pipeline);
    let app = build_router(state);

    let listener = match tokio::net::TcpListener::bind(&cfg.listen_addr).await {
        Ok(l) => l,
        Err(err) => {
            error!(addr = %cfg.listen_addr, error = %err, "failed to bind TCP listener");
            std::process::exit(1);
        }
    };

    info!(addr = %cfg.listen_addr, "hai-model-gateway listening");
    let shutdown_signal = async move {
        let _ = tokio::signal::ctrl_c().await;
        info!("received shutdown signal, draining hai-model-gateway");
        shutdown.cancel();
    };

    if let Err(err) = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal)
        .await
    {
        error!(error = %err, "server exited with error");
        std::process::exit(1);
    }
}
