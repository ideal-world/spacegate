//! Thin Axum HTTP server shell bridging live streaming HTTP/SSE requests into
//! `hai_model_core::pipeline::ModelGatewayPipeline` without double buffering.

use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};

use axum::body::Body;
use axum::extract::State;
use axum::http::{Request, Response, StatusCode};
use axum::routing::{any, get};
use axum::Router;
use futures_util::TryStreamExt;
use hai_model_core::binding::AuthAndBindingProvider;
use hai_model_core::credentials::{CredentialCache, CredentialOrigin};
use hai_model_core::pipeline::{
    GatewayResponseBody, InboundRequest, ModelGatewayPipeline, UpstreamTransport,
};
use hai_model_core::spool::BodyObjectStore;
use hai_quota_core::QuotaEngine;

pub struct AppState<A, C, O, Q, U, B> {
    pub pipeline: ModelGatewayPipeline<A, C, O, Q, U, B>,
    pub requests_total: AtomicU64,
}

impl<A, C, O, Q, U, B> AppState<A, C, O, Q, U, B> {
    pub fn new(pipeline: ModelGatewayPipeline<A, C, O, Q, U, B>) -> Arc<Self> {
        Arc::new(Self {
            pipeline,
            requests_total: AtomicU64::new(0),
        })
    }
}

pub fn build_router<A, C, O, Q, U, B>(state: Arc<AppState<A, C, O, Q, U, B>>) -> Router
where
    A: AuthAndBindingProvider + 'static,
    C: CredentialCache + 'static,
    O: CredentialOrigin + 'static,
    Q: QuotaEngine + 'static,
    U: UpstreamTransport + 'static,
    B: BodyObjectStore + 'static,
{
    Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz::<A, C, O, Q, U, B>))
        .route("/metrics", get(metrics::<A, C, O, Q, U, B>))
        .route("/api/v1/model", any(handle_model::<A, C, O, Q, U, B>))
        .route("/api/v1/model/", any(handle_model::<A, C, O, Q, U, B>))
        .route(
            "/api/v1/model/{*rest}",
            any(handle_model::<A, C, O, Q, U, B>),
        )
        .with_state(state)
}

async fn healthz() -> (StatusCode, &'static str) {
    (
        StatusCode::OK,
        "{\"status\":\"ok\",\"service\":\"hai-model-gateway\"}",
    )
}

async fn readyz<A, C, O, Q, U, B>(
    State(state): State<Arc<AppState<A, C, O, Q, U, B>>>,
) -> (StatusCode, String) {
    let spool_ready = state.pipeline.spool.is_some();
    let body = serde_json::json!({
        "status": "ready",
        "instance_id": state.pipeline.config.gateway_instance_id,
        "responses_api_enabled": state.pipeline.config.enable_responses_api,
        "spool_enabled": spool_ready,
    });
    (StatusCode::OK, body.to_string())
}

async fn metrics<A, C, O, Q, U, B>(
    State(state): State<Arc<AppState<A, C, O, Q, U, B>>>,
) -> (StatusCode, String) {
    let reqs = state.requests_total.load(Ordering::Relaxed);
    let (used, degraded, dropped, quarantined) = match &state.pipeline.spool {
        Some(sp) => (
            sp.used_bytes(),
            sp.degraded_total(),
            sp.dropped_total(),
            sp.quarantined_total(),
        ),
        None => (0, 0, 0, 0),
    };
    let text = format!(
        "# TYPE hai_mgw_requests_total counter\n\
         hai_mgw_requests_total {reqs}\n\
         # TYPE hai_mgw_spool_used_bytes gauge\n\
         hai_mgw_spool_used_bytes {used}\n\
         # TYPE hai_mgw_spool_degraded_total counter\n\
         hai_mgw_spool_degraded_total {degraded}\n\
         # TYPE hai_mgw_spool_dropped_total counter\n\
         hai_mgw_spool_dropped_total {dropped}\n\
         # TYPE hai_mgw_spool_quarantined_total counter\n\
         hai_mgw_spool_quarantined_total {quarantined}\n"
    );
    (StatusCode::OK, text)
}

async fn handle_model<A, C, O, Q, U, B>(
    State(state): State<Arc<AppState<A, C, O, Q, U, B>>>,
    req: Request<Body>,
) -> Response<Body>
where
    A: AuthAndBindingProvider + 'static,
    C: CredentialCache + 'static,
    O: CredentialOrigin + 'static,
    Q: QuotaEngine + 'static,
    U: UpstreamTransport + 'static,
    B: BodyObjectStore + 'static,
{
    state.requests_total.fetch_add(1, Ordering::Relaxed);

    let (parts, body) = req.into_parts();
    let raw_path = parts.uri.path().to_string();
    let raw_query = parts.uri.query().unwrap_or("").to_string();
    let body_stream = body
        .into_data_stream()
        .map_err(|e| format!("inbound body stream error: {e}"));

    let inbound = InboundRequest {
        method: parts.method,
        raw_path,
        raw_query,
        headers: parts.headers,
        body_stream: Box::pin(body_stream),
    };

    let gw_resp = state.pipeline.handle(inbound).await;

    let status = StatusCode::from_u16(gw_resp.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut builder = Response::builder().status(status);
    if let Some(h) = builder.headers_mut() {
        *h = gw_resp.headers;
    }

    let axum_body = match gw_resp.body {
        GatewayResponseBody::Full(bytes) => Body::from(bytes),
        GatewayResponseBody::Stream(stream) => {
            let io_stream = stream.map_err(std::io::Error::other);
            Body::from_stream(io_stream)
        }
    };

    builder
        .body(axum_body)
        .unwrap_or_else(|_| Response::new(Body::empty()))
}
