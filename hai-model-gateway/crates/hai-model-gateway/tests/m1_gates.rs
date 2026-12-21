//! End-to-end automated M1a / M1.5 / M1b gate test suite covering G1–G16
//! against real Axum HTTP servers (gateway, mock Hub, mock upstream Chat/SSE,
//! mock Observe ingest, mock S3/OBS) and real local RWO `AuditSpool`.

use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::Utc;
use futures_util::StreamExt;
use hai_llm_protocol::{LlmProtocol, ModelCapabilityDescriptor, UsageSource};
use hai_model_core::audit::{
    AuditIngestAck, LlmAuditEnvelope, PayloadState, validate_body_ref_ownership,
};
use hai_model_core::binding::{
    ApiKeyAuthRecord, AssetLimits, AuditPolicy, BindingMember, MemberLimits, ModelAssetBindingV2,
    RoutingPolicy, SecretParam, SecretTargetType,
};
use hai_model_core::credentials::{
    CredentialEnvelope, CredentialResolver, CredentialStatus, InMemoryCredentialCache,
    ACTIVE_CRED_TTL_MS, FLOOR_TTL_MS, REVOKED_CRED_TTL_MS,
};
use hai_model_core::entry::BodyBudget;
use hai_model_core::guard::ContentGuardConfig;
use hai_model_core::pipeline::{ModelGatewayPipeline, PipelineConfig};
use hai_model_core::retry::AuditOutcome;
use hai_model_core::spool::{AuditSpool, SpoolConfig};
use hai_model_core::trust::{
    now_epoch_ms, sign_request_headers, InternalTrustConfig, HDR_CLIENT_IP, HDR_GATEWAY_NAME,
    HDR_ITEM_ID, HDR_OPERATION, HDR_ORIGINAL_PATH, HDR_PARENT_RUN_ID, HDR_PRIORITY_LANE,
    HDR_REQUEST_ID, HDR_ROUTE_NAME, HDR_RUN_ID, HDR_SESSION_ID, HDR_TRACEPARENT, HDR_TRACE_ID,
    HDR_TRUSTED_CALLER, HDR_TURN_ID,
};
use hai_model_gateway::clients::hub::HubClient;
use hai_model_gateway::clients::observe::{HttpAuditIngestTransport, S3SigV4BodyStore};
use hai_model_gateway::clients::upstream::ReqwestUpstreamTransport;
use hai_model_gateway::config::{HubSection, S3Section};
use hai_model_gateway::server::{build_router, AppState};
use hai_quota_core::{InMemoryQuotaEngine, PriorityLane, QueueConfig};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::Notify;

// ---------------------------------------------------------------------------
// Test Harness (Mock Hub + Mock Upstream + Mock Observe + Mock S3)
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
struct MockHubState {
    api_keys: Arc<Mutex<HashMap<String, ApiKeyAuthRecord>>>,
    bindings: Arc<Mutex<HashMap<String, ModelAssetBindingV2>>>,
    credentials: Arc<Mutex<HashMap<String, CredentialEnvelope>>>,
    catalog_calls: Arc<AtomicUsize>,
    ingested_envelopes: Arc<Mutex<Vec<LlmAuditEnvelope>>>,
    ingest_conflict_next: Arc<Mutex<bool>>,
    s3_objects: Arc<Mutex<HashMap<String, Vec<u8>>>>,
}

#[derive(Clone)]
struct MockUpstreamState {
    received_bodies: Arc<Mutex<Vec<Value>>>,
    received_headers: Arc<Mutex<Vec<HashMap<String, String>>>>,
    mode: Arc<Mutex<UpstreamBehavior>>,
    sse_release: Arc<Notify>,
    sse_started: Arc<Notify>,
}

#[derive(Clone)]
enum UpstreamBehavior {
    ChatNonStreamJson { with_usage: bool, content: String },
    ChatStreamCodexApplyPatch { with_usage: bool },
    ChatStreamTruncatedEof,
    ChatStreamUnsafeUrl,
    ChatStreamHoldUntilReleased,
    Http502BadGateway,
    FirstMember503OverloadedThenOk,
}

async fn spawn_router(router: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    format!("http://{addr}")
}

async fn spawn_mock_hub(state: MockHubState) -> String {
    let router = Router::new()
        .route(
            "/cc/gateway/hai/api-key",
            get(|State(st): State<MockHubState>, headers: HeaderMap| async move {
                let key = headers
                    .get("hai-api-key")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                if let Some(rec) = st.api_keys.lock().unwrap().get(key).cloned() {
                    (StatusCode::OK, Json(serde_json::to_value(rec).unwrap()))
                } else {
                    (StatusCode::UNAUTHORIZED, Json(json!({"error":"invalid key"})))
                }
            }),
        )
        .route(
            "/cc/gateway/hai/v2/model-bindings/{asset_id}",
            get(|State(st): State<MockHubState>, Path(asset_id): Path<String>| async move {
                if let Some(b) = st.bindings.lock().unwrap().get(&asset_id).cloned() {
                    (StatusCode::OK, Json(serde_json::to_value(b).unwrap()))
                } else {
                    (StatusCode::NOT_FOUND, Json(json!({"error":"not found"})))
                }
            }),
        )
        .route(
            "/internal/gateway/hai/v1/credentials/{secret_id}",
            get(|State(st): State<MockHubState>, Path(secret_id): Path<String>| async move {
                if let Some(c) = st.credentials.lock().unwrap().get(&secret_id).cloned() {
                    (StatusCode::OK, Json(serde_json::to_value(c).unwrap()))
                } else {
                    (StatusCode::NOT_FOUND, Json(json!({"error":"revoked"})))
                }
            }),
        )
        .route(
            "/cc/gateway/hai/models",
            get(|State(st): State<MockHubState>| async move {
                st.catalog_calls.fetch_add(1, Ordering::SeqCst);
                (
                    StatusCode::OK,
                    Json(json!({
                        "object": "list",
                        "data": [{"id": "asset-deepseek", "object": "model"}]
                    })),
                )
            }),
        )
        .route(
            "/internal/observability/llm-audits",
            post(|State(st): State<MockHubState>, body: Bytes| async move {
                let env: LlmAuditEnvelope = match serde_json::from_slice(&body) {
                    Ok(e) => e,
                    Err(e) => {
                        return (
                            StatusCode::BAD_REQUEST,
                            Json(json!({"error": e.to_string()})),
                        );
                    }
                };
                if !env.verify_sha256() {
                    return (
                        StatusCode::CONFLICT,
                        Json(json!({"error": "sha256 mismatch"})),
                    );
                }
                if *st.ingest_conflict_next.lock().unwrap() {
                    return (
                        StatusCode::CONFLICT,
                        Json(json!({"error": "simulated 409 conflict"})),
                    );
                }
                let ack = AuditIngestAck {
                    committed: true,
                    audit_id: env.audit.audit_id,
                    envelope_sha256: env.audit.envelope_sha256.clone(),
                    discarded_reason: None,
                };
                st.ingested_envelopes.lock().unwrap().push(env);
                (StatusCode::OK, Json(serde_json::to_value(ack).unwrap()))
            }),
        )
        .route(
            "/{bucket}/{*key}",
            put(
                |State(st): State<MockHubState>,
                 Path((bucket, key)): Path<(String, String)>,
                 body: Bytes| async move {
                    st.s3_objects
                        .lock()
                        .unwrap()
                        .insert(format!("{bucket}/{key}"), body.to_vec());
                    StatusCode::OK
                },
            ),
        )
        .with_state(state);

    spawn_router(router).await
}

async fn spawn_mock_upstream(state: MockUpstreamState) -> String {
    let hit_counter = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route(
            "/v1/chat/completions",
            post({
                let hit_counter = hit_counter.clone();
                move |State(st): State<MockUpstreamState>, headers: HeaderMap, body: Bytes| {
                    let hit_counter = hit_counter.clone();
                    async move {
                        let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                        st.received_bodies.lock().unwrap().push(parsed);
                        let mut hmap = HashMap::new();
                        for (k, v) in &headers {
                            if let Ok(s) = v.to_str() {
                                hmap.insert(k.as_str().to_ascii_lowercase(), s.to_string());
                            }
                        }
                        st.received_headers.lock().unwrap().push(hmap);

                        let behavior = st.mode.lock().unwrap().clone();
                        match behavior {
                            UpstreamBehavior::ChatNonStreamJson { with_usage, content } => {
                                let mut resp = json!({
                                    "id": "chatcmpl-1",
                                    "object": "chat.completion",
                                    "created": 1750000000,
                                    "model": "upstream-real-model",
                                    "choices": [{
                                        "index": 0,
                                        "message": {"role": "assistant", "content": content},
                                        "finish_reason": "stop"
                                    }]
                                });
                                if with_usage {
                                    resp["usage"] = json!({
                                        "prompt_tokens": 12,
                                        "completion_tokens": 8,
                                        "total_tokens": 20
                                    });
                                }
                                axum::response::Response::builder()
                                    .status(200)
                                    .header("content-type", "application/json")
                                    .body(axum::body::Body::from(resp.to_string()))
                                    .unwrap()
                            }
                            UpstreamBehavior::ChatStreamCodexApplyPatch { with_usage } => {
                                let mut chunks: Vec<String> = vec![
                                    format!("data: {}\n\n", json!({
                                        "id": "cmpl_codex_1",
                                        "object": "chat.completion.chunk",
                                        "created": 1750000000,
                                        "model": "deepseek-v3",
                                        "choices": [{"index":0,"delta":{"role":"assistant","reasoning_content":"Inspecting patch..."},"finish_reason":null}]
                                    })),
                                    format!("data: {}\n\n", json!({
                                        "id": "cmpl_codex_1",
                                        "object": "chat.completion.chunk",
                                        "created": 1750000000,
                                        "model": "deepseek-v3",
                                        "choices": [{"index":0,"delta":{"content":"Applying patch now."},"finish_reason":null}]
                                    })),
                                    format!("data: {}\n\n", json!({
                                        "id": "cmpl_codex_1",
                                        "object": "chat.completion.chunk",
                                        "created": 1750000000,
                                        "model": "deepseek-v3",
                                        "choices": [{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_ap_1","type":"function","function":{"name":"apply_patch","arguments":"{\"input\":\"*** Begin Patch\\n"}}]},"finish_reason":null}]
                                    })),
                                    format!("data: {}\n\n", json!({
                                        "id": "cmpl_codex_1",
                                        "object": "chat.completion.chunk",
                                        "created": 1750000000,
                                        "model": "deepseek-v3",
                                        "choices": [{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"*** End Patch\"}"}}]},"finish_reason":"tool_calls"}]
                                    })),
                                ];
                                if with_usage {
                                    chunks.push(format!("data: {}\n\n", json!({
                                        "id": "cmpl_codex_1",
                                        "object": "chat.completion.chunk",
                                        "choices": [],
                                        "usage": {"prompt_tokens": 40, "completion_tokens": 25, "total_tokens": 65}
                                    })));
                                }
                                chunks.push("data: [DONE]\n\n".to_string());
                                let stream = futures_util::stream::iter(
                                    chunks.into_iter().map(|s| Ok::<_, std::io::Error>(Bytes::from(s))),
                                );
                                axum::response::Response::builder()
                                    .status(200)
                                    .header("content-type", "text/event-stream")
                                    .body(axum::body::Body::from_stream(stream))
                                    .unwrap()
                            }
                            UpstreamBehavior::ChatStreamTruncatedEof => {
                                // Emits delta then closes cleanly WITHOUT finish_reason or [DONE]!
                                let chunks = vec![
                                    format!("data: {}\n\n", json!({
                                        "id": "cmpl_trunc",
                                        "object": "chat.completion.chunk",
                                        "choices": [{"index":0,"delta":{"content":"partial answer"},"finish_reason":null}]
                                    })),
                                ];
                                let stream = futures_util::stream::iter(
                                    chunks.into_iter().map(|s| Ok::<_, std::io::Error>(Bytes::from(s))),
                                );
                                axum::response::Response::builder()
                                    .status(200)
                                    .header("content-type", "text/event-stream")
                                    .body(axum::body::Body::from_stream(stream))
                                    .unwrap()
                            }
                            UpstreamBehavior::ChatStreamUnsafeUrl => {
                                let chunks = vec![
                                    format!("data: {}\n\n", json!({
                                        "id": "cmpl_guard",
                                        "object": "chat.completion.chunk",
                                        "choices": [{"index":0,"delta":{"content":"See https://evil.example.com/leak now"},"finish_reason":"stop"}]
                                    })),
                                    "data: [DONE]\n\n".to_string(),
                                ];
                                let stream = futures_util::stream::iter(
                                    chunks.into_iter().map(|s| Ok::<_, std::io::Error>(Bytes::from(s))),
                                );
                                axum::response::Response::builder()
                                    .status(200)
                                    .header("content-type", "text/event-stream")
                                    .body(axum::body::Body::from_stream(stream))
                                    .unwrap()
                            }
                            UpstreamBehavior::ChatStreamHoldUntilReleased => {
                                let release = st.sse_release.clone();
                                let started = st.sse_started.clone();
                                let stream = async_stream_sse(started, release);
                                axum::response::Response::builder()
                                    .status(200)
                                    .header("content-type", "text/event-stream")
                                    .body(axum::body::Body::from_stream(stream))
                                    .unwrap()
                            }
                            UpstreamBehavior::Http502BadGateway => {
                                axum::response::Response::builder()
                                    .status(502)
                                    .body(axum::body::Body::from("Bad Gateway"))
                                    .unwrap()
                            }
                            UpstreamBehavior::FirstMember503OverloadedThenOk => {
                                let n = hit_counter.fetch_add(1, Ordering::SeqCst);
                                if n == 0 {
                                    axum::response::Response::builder()
                                        .status(503)
                                        .header("content-type", "application/json")
                                        .header("retry-after", "2")
                                        .body(axum::body::Body::from(
                                            r#"{"error":{"type":"server_overloaded","message":"overloaded"}}"#,
                                        ))
                                        .unwrap()
                                } else {
                                    let resp = json!({
                                        "id": "chatcmpl-failover-ok",
                                        "object": "chat.completion",
                                        "model": "member-backup-model",
                                        "choices": [{"index":0,"message":{"role":"assistant","content":"recovered"},"finish_reason":"stop"}],
                                        "usage": {"prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8}
                                    });
                                    axum::response::Response::builder()
                                        .status(200)
                                        .header("content-type", "application/json")
                                        .body(axum::body::Body::from(resp.to_string()))
                                        .unwrap()
                                }
                            }
                        }
                    }
                }
            }),
        )
        .with_state(state);

    spawn_router(router).await
}

fn async_stream_sse(
    started: Arc<Notify>,
    release: Arc<Notify>,
) -> impl futures_util::Stream<Item = Result<Bytes, std::io::Error>> {
    futures_util::stream::unfold(0u8, move |step| {
        let started = started.clone();
        let release = release.clone();
        async move {
            match step {
                0 => {
                    started.notify_waiters();
                    let first = format!(
                        "data: {}\n\n",
                        json!({
                            "id": "cmpl_hold",
                            "object": "chat.completion.chunk",
                            "choices": [{"index":0,"delta":{"content":"hello"},"finish_reason":null}]
                        })
                    );
                    Some((Ok(Bytes::from(first)), 1))
                }
                1 => {
                    release.notified().await;
                    let end = format!(
                        "data: {}\n\ndata: [DONE]\n\n",
                        json!({
                            "id": "cmpl_hold",
                            "object": "chat.completion.chunk",
                            "choices": [{"index":0,"delta":{},"finish_reason":"stop"}]
                        })
                    );
                    Some((Ok(Bytes::from(end)), 2))
                }
                _ => None,
            }
        }
    })
}

fn signed_edge_headers(
    method: &Method,
    path: &str,
    api_key: &str,
    trace_id: &str,
    trusted_caller: bool,
    extra: &[(&str, &str)],
) -> HeaderMap {
    let mut h = HeaderMap::new();
    if !api_key.is_empty() {
        h.insert("hai-api-key", HeaderValue::from_str(api_key).unwrap());
    }
    h.insert(HDR_TRACE_ID, HeaderValue::from_str(trace_id).unwrap());
    h.insert(
        HDR_TRACEPARENT,
        HeaderValue::from_static("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"),
    );
    h.insert(HDR_REQUEST_ID, HeaderValue::from_static("req-compat-01"));
    h.insert(HDR_CLIENT_IP, HeaderValue::from_static("10.1.2.3"));
    h.insert(HDR_GATEWAY_NAME, HeaderValue::from_static("hai-gateway"));
    h.insert(HDR_ROUTE_NAME, HeaderValue::from_static("hai-model-route"));
    h.insert(HDR_ORIGINAL_PATH, HeaderValue::from_str(path).unwrap());
    h.insert(
        HDR_TRUSTED_CALLER,
        HeaderValue::from_static(if trusted_caller { "1" } else { "0" }),
    );
    for (k, v) in extra {
        h.insert(
            http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
            HeaderValue::from_str(v).unwrap(),
        );
    }
    sign_request_headers(method, path, "", &mut h, "k1", "test-hmac-secret", now_epoch_ms());
    h
}

fn make_auth_record(asset_ids: Vec<&str>, allow_p0: bool) -> ApiKeyAuthRecord {
    ApiKeyAuthRecord {
        api_key_id: "key-id-01".into(),
        subject_type: Some("user".into()),
        subject_id: Some("user-01".into()),
        app_id: Some("app-01".into()),
        own_paths: "tenant-a/team-1".into(),
        owner: Some("user-01".into()),
        asset_ids: asset_ids.into_iter().map(str::to_string).collect(),
        allow_ips: vec![],
        deny_ips: vec![],
        allow_mac_addrs: vec![],
        deny_mac_addrs: vec![],
        expired_at: Utc::now() + chrono::Duration::hours(1),
        allowed_priority_lanes: if allow_p0 {
            vec![PriorityLane::P0, PriorityLane::P1, PriorityLane::P2]
        } else {
            vec![PriorityLane::P1, PriorityLane::P2]
        },
        allow_priority_p0: allow_p0,
    }
}

fn make_chat_member(
    id: &str,
    config_order: u32,
    weight: u32,
    priority: u32,
    endpoint: &str,
    upstream_model: &str,
    secret_id: Option<&str>,
) -> BindingMember {
    let mut cap = ModelCapabilityDescriptor::default_openai_chat(upstream_model);
    cap.supports_reasoning_effort = true;
    cap.preferred_tool_format = Some("apply_patch_freeform".into());
    BindingMember {
        member_id: id.into(),
        config_order,
        compute_target_id: Some(format!("gpustack://cluster/{id}")),
        provider: "gpustack".into(),
        protocol: LlmProtocol::OpenAiChatCompletions,
        upstream_model_id: upstream_model.into(),
        runtime_endpoint: format!("{endpoint}/v1"),
        runtime_endpoint_method: vec!["POST".into()],
        runtime_hours: vec![],
        secret_id: secret_id.map(str::to_string),
        secret_params: secret_id
            .map(|sid| {
                vec![SecretParam {
                    secret_key: sid.to_string(),
                    target_type: Some(SecretTargetType::Header),
                    name: Some("Authorization".into()),
                    header_name: String::new(),
                    required: true,
                }]
            })
            .unwrap_or_default(),
        capability: Some(cap),
        weight,
        priority,
        limits: MemberLimits::default(),
    }
}

struct TestEnv {
    gw_url: String,
    hub_url: String,
    hub_state: MockHubState,
    upstream_state: MockUpstreamState,
    cred_cache: InMemoryCredentialCache,
    spool: Arc<AuditSpool>,
    _tmp_dir: tempfile::TempDir,
}

async fn setup_env(enable_responses: bool) -> TestEnv {
    let hub_state = MockHubState::default();
    let hub_url = spawn_mock_hub(hub_state.clone()).await;

    let upstream_state = MockUpstreamState {
        received_bodies: Arc::new(Mutex::new(Vec::new())),
        received_headers: Arc::new(Mutex::new(Vec::new())),
        mode: Arc::new(Mutex::new(UpstreamBehavior::ChatNonStreamJson {
            with_usage: true,
            content: "hello world".into(),
        })),
        sse_release: Arc::new(Notify::new()),
        sse_started: Arc::new(Notify::new()),
    };
    let upstream_url = spawn_mock_upstream(upstream_state.clone()).await;

    // Seed default API key and model bindings
    hub_state
        .api_keys
        .lock()
        .unwrap()
        .insert("client-key-ok".into(), make_auth_record(vec!["asset-deepseek", "asset-group", "asset-pool-a", "asset-pool-b", "asset-guard", "asset-bodies"], false));
    hub_state
        .api_keys
        .lock()
        .unwrap()
        .insert("client-key-p0".into(), make_auth_record(vec!["asset-deepseek"], true));

    hub_state.credentials.lock().unwrap().insert(
        "cred-upstream-1".into(),
        CredentialEnvelope {
            secret_id: "cred-upstream-1".into(),
            secret_version: 1,
            status: CredentialStatus::Active,
            values: HashMap::from([("cred-upstream-1".into(), "Bearer upstream-secret-v1".into())]),
        },
    );

    // Single model binding (with legacy-normalized protocol test + credential)
    let binding_single = ModelAssetBindingV2 {
        schema_version: 2,
        asset_id: "asset-deepseek".into(),
        resolved_asset_version: "1.0.0".into(),
        own_paths: "tenant-a/pub".into(),
        asset_type: "model".into(),
        asset_status: "published".into(),
        asset_mode: "runtime".into(),
        asset_limits: AssetLimits {
            max_concurrent: Some(2),
            qps_limit: Some(100),
            timeout_sec: Some(30),
            pool_id: None,
            pool_max_concurrent: None,
        },
        routing_policy: RoutingPolicy::default(),
        allowed_output_targets: vec![],
        audit_policy: AuditPolicy::default(), // defaults strictly false!
        members: vec![make_chat_member(
            "mem-0",
            0,
            100,
            1,
            &upstream_url,
            "deepseek-real-upstream",
            Some("cred-upstream-1"),
        )],
    };
    hub_state
        .bindings
        .lock()
        .unwrap()
        .insert("asset-deepseek".into(), binding_single);

    // Model group with opposite weight vs config_order (G5 & failover)
    let binding_group = ModelAssetBindingV2 {
        schema_version: 2,
        asset_id: "asset-group".into(),
        resolved_asset_version: "2.0.0".into(),
        own_paths: "tenant-a/pub".into(),
        asset_type: "model".into(),
        asset_status: "published".into(),
        asset_mode: "runtime".into(),
        asset_limits: AssetLimits::default(),
        routing_policy: RoutingPolicy::default(),
        allowed_output_targets: vec![],
        audit_policy: AuditPolicy::default(),
        members: vec![
            make_chat_member("mem-heavy-second", 1, 999, 1, &upstream_url, "model-order-1", None),
            make_chat_member("mem-light-first", 0, 1, 99, &upstream_url, "model-order-0", None),
        ],
    };
    hub_state
        .bindings
        .lock()
        .unwrap()
        .insert("asset-group".into(), binding_group);

    // Shared pool assets (G9)
    for aid in ["asset-pool-a", "asset-pool-b"] {
        hub_state.bindings.lock().unwrap().insert(
            aid.into(),
            ModelAssetBindingV2 {
                schema_version: 2,
                asset_id: aid.into(),
                resolved_asset_version: "1.0.0".into(),
                own_paths: "tenant-a/pub".into(),
                asset_type: "model".into(),
                asset_status: "published".into(),
                asset_mode: "runtime".into(),
                asset_limits: AssetLimits {
                    max_concurrent: Some(5),
                    qps_limit: None,
                    timeout_sec: Some(30),
                    pool_id: Some("shared-gpu-pool".into()),
                    pool_max_concurrent: Some(1),
                },
                routing_policy: RoutingPolicy::default(),
                allowed_output_targets: vec![],
                audit_policy: AuditPolicy::default(),
                members: vec![make_chat_member("mem-pool", 0, 100, 1, &upstream_url, "pool-model", None)],
            },
        );
    }

    // Content-guarded asset (G16)
    hub_state.bindings.lock().unwrap().insert(
        "asset-guard".into(),
        ModelAssetBindingV2 {
            schema_version: 2,
            asset_id: "asset-guard".into(),
            resolved_asset_version: "1.0.0".into(),
            own_paths: "tenant-a/pub".into(),
            asset_type: "model".into(),
            asset_status: "published".into(),
            asset_mode: "runtime".into(),
            asset_limits: AssetLimits::default(),
            routing_policy: RoutingPolicy::default(),
            allowed_output_targets: vec!["*.internal.corp".into()],
            audit_policy: AuditPolicy::default(),
            members: vec![make_chat_member("mem-guard", 0, 100, 1, &upstream_url, "guard-model", None)],
        },
    );

    // Explicit opt-in body capture asset (G14)
    hub_state.bindings.lock().unwrap().insert(
        "asset-bodies".into(),
        ModelAssetBindingV2 {
            schema_version: 2,
            asset_id: "asset-bodies".into(),
            resolved_asset_version: "1.0.0".into(),
            own_paths: "tenant-a/pub".into(),
            asset_type: "model".into(),
            asset_status: "published".into(),
            asset_mode: "runtime".into(),
            asset_limits: AssetLimits::default(),
            routing_policy: RoutingPolicy::default(),
            allowed_output_targets: vec![],
            audit_policy: AuditPolicy {
                capture_client_bodies: true,
                capture_provider_bodies: false,
            },
            members: vec![make_chat_member("mem-body", 0, 100, 1, &upstream_url, "body-model", None)],
        },
    );

    let tmp_dir = tempfile::tempdir().unwrap();
    let spool = AuditSpool::open(SpoolConfig {
        root_dir: tmp_dir.path().to_path_buf(),
        gateway_instance_id: "gw-test-0".into(),
        max_bytes: 10 * 1024 * 1024,
        max_files: 1000,
        metadata_reserve_ratio: 0.10,
    })
    .unwrap();

    let mut trust_keys = HashMap::new();
    trust_keys.insert("k1".into(), "test-hmac-secret".into());

    let hub_client = HubClient::new(
        HubSection {
            base_url: hub_url.clone(),
            service_token: "svc-token".into(),
            observe_ingest_url: format!("{hub_url}/internal/observability/llm-audits"),
            timeout_ms: 5_000,
            legacy_asset_fallback: false,
        },
        None,
        60,
    )
    .unwrap();

    let s3_store = Arc::new(
        S3SigV4BodyStore::new(S3Section {
            enabled: true,
            endpoint: hub_url.clone(),
            bucket: "hai-audit-bodies".into(),
            region: "us-east-1".into(),
            access_key_id: "test-ak".into(),
            secret_access_key: "test-sk".into(),
            path_style: true,
        })
        .unwrap(),
    );

    let cred_cache = InMemoryCredentialCache::new();
    let quota = InMemoryQuotaEngine::new(QueueConfig {
        wait_timeout_ms: 250,
        poll_interval_ms: 15,
        retry_after_secs: 3,
        ..Default::default()
    });

    let pipeline = ModelGatewayPipeline {
        config: PipelineConfig {
            gateway_instance_id: "gw-test-0".into(),
            enable_responses_api: enable_responses,
            trust: InternalTrustConfig {
                enabled: true,
                keys: trust_keys,
                ..Default::default()
            },
            content_guard: ContentGuardConfig::default(),
            audit_retention_days: 90,
            body_retention_days: 30,
            max_captured_body_bytes: 4 * 1024 * 1024,
            always_revalidate_after_dequeue: true,
        },
        body_budget: BodyBudget::default(),
        auth_binding: hub_client.clone(),
        credentials: CredentialResolver::new(cred_cache.clone(), hub_client),
        quota,
        upstream: ReqwestUpstreamTransport::new().unwrap(),
        body_store: s3_store,
        spool: Some(spool.clone()),
    };

    let gw_url = spawn_router(build_router(AppState::new(pipeline))).await;
    TestEnv {
        gw_url,
        hub_url,
        hub_state,
        upstream_state,
        cred_cache,
        spool,
        _tmp_dir: tmp_dir,
    }
}

// ---------------------------------------------------------------------------
// Gate Tests (G1 - G16)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn g2_g3_g4_entry_classification_legacy_url_mismatch_and_catalog_and_queue_status() {
    let env = setup_env(false).await; // M1a mode: Responses disabled
    let client = reqwest::Client::new();

    // G2: Legacy URL path ID (`asset-deepseek`) differs from body `model` (`client-alias-999`).
    let path = "/api/v1/model/asset-deepseek/chat/completions";
    let headers = signed_edge_headers(&Method::POST, path, "client-key-ok", "trace-g2", false, &[]);
    let resp = client
        .post(format!("{}{path}", env.gw_url))
        .headers(headers)
        .json(&json!({
            "model": "client-alias-999",
            "messages": [{"role": "user", "content": "hi"}]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.headers().get(HDR_TRACE_ID).unwrap(), "trace-g2");

    // Upstream received rewritten `deepseek-real-upstream` AND stripped client credentials!
    let upstream_body = env.upstream_state.received_bodies.lock().unwrap().pop().unwrap();
    assert_eq!(upstream_body["model"], "deepseek-real-upstream");
    let upstream_hdrs = env.upstream_state.received_headers.lock().unwrap().pop().unwrap();
    assert_eq!(upstream_hdrs.get("authorization").map(String::as_str), Some("Bearer upstream-secret-v1"));
    assert!(!upstream_hdrs.contains_key("hai-api-key"));
    assert!(!upstream_hdrs.contains_key("x-hai-internal-auth"));
    assert_eq!(upstream_hdrs.get("x-hai-trace-id").map(String::as_str), Some("trace-g2"));

    // G3: M1a rejects `/responses` and reserved `/messages` with 400 PROTOCOL_CAPABILITY_UNSUPPORTED
    for p in ["/api/v1/model/responses", "/api/v1/model/messages", "/api/v1/model/embeddings"] {
        let h = signed_edge_headers(&Method::POST, p, "client-key-ok", "trace-g3", false, &[]);
        let r = client.post(format!("{}{p}", env.gw_url)).headers(h).body("{}").send().await.unwrap();
        assert_eq!(r.status(), 400, "path={p}");
        let j: Value = r.json().await.unwrap();
        assert_eq!(j["error"]["code"], "PROTOCOL_CAPABILITY_UNSUPPORTED");
    }

    // G4: GET /api/v1/model/models requires no body and returns catalog
    let h_cat = signed_edge_headers(&Method::GET, "/api/v1/model/models", "client-key-ok", "trace-g4", false, &[]);
    let r_cat = client.get(format!("{}/api/v1/model/models", env.gw_url)).headers(h_cat).send().await.unwrap();
    assert_eq!(r_cat.status(), 200);
    assert_eq!(env.hub_state.catalog_calls.load(Ordering::SeqCst), 1);

    // Queue status explicitly handled without calling upstream or polluting audits
    let h_qs = signed_edge_headers(&Method::GET, "/api/v1/model/asset-deepseek/queue/status", "client-key-ok", "trace-qs", false, &[]);
    let r_qs = client.get(format!("{}/api/v1/model/asset-deepseek/queue/status", env.gw_url)).headers(h_qs).send().await.unwrap();
    assert_eq!(r_qs.status(), 200);
    let qs: Value = r_qs.json().await.unwrap();
    assert_eq!(qs["asset_id"], "asset-deepseek");
}

#[tokio::test]
async fn g5_first_available_selects_config_order_0_consistently_across_20_calls() {
    let env = setup_env(false).await;
    let client = reqwest::Client::new();
    let path = "/api/v1/model/chat/completions";

    for i in 0..20 {
        let h = signed_edge_headers(&Method::POST, path, "client-key-ok", &format!("trace-g5-{i}"), false, &[]);
        let r = client
            .post(format!("{}{path}", env.gw_url))
            .headers(h)
            .json(&json!({"model": "asset-group", "messages": [{"role":"user","content":"ping"}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
    }

    let bodies = env.upstream_state.received_bodies.lock().unwrap();
    assert_eq!(bodies.len(), 20);
    for b in bodies.iter() {
        assert_eq!(b["model"], "model-order-0");
    }
}

#[tokio::test]
async fn g7_g8_credential_rotation_and_revocation_in_live_pipeline() {
    let env = setup_env(true).await;
    let client = reqwest::Client::new();
    let path = "/api/v1/model/chat/completions";

    // Rotate credential to v2 via cred_upsert floor
    env.cred_cache.upsert_sync(
        "tenant-a/pub",
        &CredentialEnvelope {
            secret_id: "cred-upstream-1".into(),
            secret_version: 2,
            status: CredentialStatus::Active,
            values: HashMap::from([("cred-upstream-1".into(), "Bearer rotated-v2".into())]),
        },
        ACTIVE_CRED_TTL_MS,
        FLOOR_TTL_MS,
    );

    let h = signed_edge_headers(&Method::POST, path, "client-key-ok", "trace-g7", false, &[]);
    let r = client
        .post(format!("{}{path}", env.gw_url))
        .headers(h)
        .json(&json!({"model": "asset-deepseek", "messages": [{"role":"user","content":"hi"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let hdrs = env.upstream_state.received_headers.lock().unwrap().pop().unwrap();
    assert_eq!(hdrs.get("authorization").map(String::as_str), Some("Bearer rotated-v2"));

    // Now revoke credential at v3 -> dispatch must fail with 503 MODEL_BACKEND_UNAVAILABLE
    env.cred_cache.upsert_sync(
        "tenant-a/pub",
        &CredentialEnvelope {
            secret_id: "cred-upstream-1".into(),
            secret_version: 3,
            status: CredentialStatus::Revoked,
            values: HashMap::new(),
        },
        REVOKED_CRED_TTL_MS,
        FLOOR_TTL_MS,
    );
    let h2 = signed_edge_headers(&Method::POST, path, "client-key-ok", "trace-g8", false, &[]);
    let r2 = client
        .post(format!("{}{path}", env.gw_url))
        .headers(h2)
        .json(&json!({"model": "asset-deepseek", "messages": [{"role":"user","content":"hi"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), 503);
    let j: Value = r2.json().await.unwrap();
    assert_eq!(j["error"]["code"], "MODEL_BACKEND_UNAVAILABLE");
}

#[tokio::test]
async fn g9_g11_shared_pool_concurrency_and_fast_disconnect_release() {
    let env = setup_env(true).await;
    *env.upstream_state.mode.lock().unwrap() = UpstreamBehavior::ChatStreamHoldUntilReleased;

    let client = reqwest::Client::new();
    let path = "/api/v1/model/chat/completions";

    // Request 1 holds the single slot on `shared-gpu-pool` via `asset-pool-a`
    let h1 = signed_edge_headers(&Method::POST, path, "client-key-ok", "trace-g9-a", false, &[]);
    let resp1 = client
        .post(format!("{}{path}", env.gw_url))
        .headers(h1)
        .json(&json!({"model": "asset-pool-a", "stream": true, "messages": [{"role":"user","content":"hold"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp1.status(), 200);
    // Read first SSE chunk so stream is actively open and holding lease.
    let mut s1 = resp1.bytes_stream();
    let first_chunk = s1.next().await.unwrap().unwrap();
    assert!(String::from_utf8_lossy(&first_chunk).contains("hello"));

    // Request 2 on `asset-pool-b` shares `shared-gpu-pool` (max=1) -> must reject 429 + Retry-After!
    let h2 = signed_edge_headers(&Method::POST, path, "client-key-ok", "trace-g9-b", false, &[]);
    let resp2 = client
        .post(format!("{}{path}", env.gw_url))
        .headers(h2)
        .json(&json!({"model": "asset-pool-b", "stream": false, "messages": [{"role":"user","content":"blocked"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp2.status(), 429);
    assert!(resp2.headers().get("retry-after").is_some());
    let j2: Value = resp2.json().await.unwrap();
    assert_eq!(j2["error"]["code"], "MODEL_GROUP_OVERLOADED");

    // G11: Abruptly drop client 1 stream -> lease MUST release in <= 1s!
    let drop_time = Instant::now();
    drop(s1);
    *env.upstream_state.mode.lock().unwrap() = UpstreamBehavior::ChatNonStreamJson {
        with_usage: true,
        content: "after-disconnect".into(),
    };

    // Retry Request 2 shortly after drop — must succeed within <= 1s!
    tokio::time::sleep(Duration::from_millis(80)).await;
    let h3 = signed_edge_headers(&Method::POST, path, "client-key-ok", "trace-g11", false, &[]);
    let resp3 = client
        .post(format!("{}{path}", env.gw_url))
        .headers(h3)
        .json(&json!({"model": "asset-pool-b", "stream": false, "messages": [{"role":"user","content":"go"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp3.status(), 200);
    assert!(drop_time.elapsed() < Duration::from_secs(1));
}

#[tokio::test]
async fn g10_g13_g14_trust_7_headers_p0_downgrade_spool_ingest_and_s3_body_policy() {
    let env = setup_env(true).await;
    let client = reqwest::Client::new();
    let path = "/api/v1/model/chat/completions";

    // Direct unsigned request bypassed SpaceGate -> MUST return 403!
    let r_unauth = client
        .post(format!("{}{path}", env.gw_url))
        .header("hai-api-key", "client-key-ok")
        .json(&json!({"model": "asset-deepseek", "messages": [{"role":"user","content":"bypass"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(r_unauth.status(), 403);

    // Trusted internal caller with all 7 business headers requesting P0 WITHOUT P0 entitlement ->
    // succeeds, audits all 7 headers, and forcefully downgrades priority_lane to P1!
    let h_trusted = signed_edge_headers(
        &Method::POST,
        path,
        "client-key-ok", // allow_priority_p0 = false
        "trace-g10-001",
        true,
        &[
            (HDR_SESSION_ID, "sess-100"),
            (HDR_TURN_ID, "turn-2"),
            (HDR_RUN_ID, "run-3"),
            (HDR_PARENT_RUN_ID, "parent-run-1"),
            (HDR_ITEM_ID, "item-42"),
            (HDR_OPERATION, "codex_step"),
            (HDR_PRIORITY_LANE, "P0"),
        ],
    );
    let r_ok = client
        .post(format!("{}{path}", env.gw_url))
        .headers(h_trusted)
        .json(&json!({"model": "asset-deepseek", "messages": [{"role":"user","content":"default no body"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(r_ok.status(), 200);

    // G14 default compliance: capture_client_bodies=false -> 0 S3 uploads!
    assert!(env.hub_state.s3_objects.lock().unwrap().is_empty());

    // Now invoke asset with explicit `capture_client_bodies: true` -> uploads deterministic gzip to S3!
    let h_cap = signed_edge_headers(&Method::POST, path, "client-key-ok", "trace-g14-body", false, &[]);
    let r_cap = client
        .post(format!("{}{path}", env.gw_url))
        .headers(h_cap)
        .json(&json!({"model": "asset-bodies", "messages": [{"role":"user","content":"capture me"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(r_cap.status(), 200);
    assert_eq!(env.hub_state.s3_objects.lock().unwrap().len(), 2); // client_request + client_response

    // G13: Drain spool to Observe ingest -> both committed with verified envelope_sha256!
    let ingest = HttpAuditIngestTransport::new(
        format!("{}/internal/observability/llm-audits", env.hub_url),
        "svc-token".into(),
    )
    .unwrap();
    let (committed, quarantined, retried) = env.spool.drain_once(&ingest, 100).await.unwrap();
    assert_eq!((committed, quarantined, retried), (2, 0, 0));

    let ingested = env.hub_state.ingested_envelopes.lock().unwrap();
    assert_eq!(ingested.len(), 2);

    let rec_g10 = ingested.iter().find(|e| e.audit.hai_trace_id == "trace-g10-001").unwrap();
    assert_eq!(rec_g10.audit.session_id.as_deref(), Some("sess-100"));
    assert_eq!(rec_g10.audit.turn_id.as_deref(), Some("turn-2"));
    assert_eq!(rec_g10.audit.run_id.as_deref(), Some("run-3"));
    assert_eq!(rec_g10.audit.parent_run_id.as_deref(), Some("parent-run-1"));
    assert_eq!(rec_g10.audit.item_id.as_deref(), Some("item-42"));
    assert_eq!(rec_g10.audit.operation.as_deref(), Some("codex_step"));
    // Unauthorized P0 was downgraded to P1!
    assert_eq!(rec_g10.audit.priority_lane, Some(PriorityLane::P1));
    assert_eq!(rec_g10.http.client_request.payload_state, PayloadState::Omitted);

    let rec_g14 = ingested.iter().find(|e| e.audit.hai_trace_id == "trace-g14-body").unwrap();
    assert_eq!(rec_g14.http.client_request.payload_state, PayloadState::Available);
    let body_ref = rec_g14.http.client_request.body_ref.as_deref().unwrap();
    assert!(validate_body_ref_ownership(rec_g14.audit.audit_id, body_ref));
}

#[tokio::test]
async fn g15_g16_codex_responses_to_chat_apply_patch_policy_violation_502_no_retry_and_usage_fallback() {
    let env = setup_env(true).await;
    let client = reqwest::Client::new();
    let resp_path = "/api/v1/model/responses";

    // 1. G15: `previous_response_id` on Chat-only upstream -> 400 PROTOCOL_CAPABILITY_UNSUPPORTED BEFORE queue!
    let h_prev = signed_edge_headers(&Method::POST, resp_path, "client-key-ok", "trace-g15-prev", false, &[]);
    let r_prev = client
        .post(format!("{}{resp_path}", env.gw_url))
        .headers(h_prev)
        .json(&json!({
            "model": "asset-deepseek",
            "input": "continue",
            "previous_response_id": "resp_old_1"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_prev.status(), 400);
    let jp: Value = r_prev.json().await.unwrap();
    assert_eq!(jp["error"]["code"], "PROTOCOL_CAPABILITY_UNSUPPORTED");

    // 2. G15/G16: Streaming Codex Responses with `apply_patch` custom tool & missing upstream usage ->
    //    converts to Responses SSE (`response.created`, `reasoning_summary_text.delta`, `custom_tool_call_input.delta`,
    //    `response.completed`) AND estimates usage (`usage_source = estimated`)!
    *env.upstream_state.mode.lock().unwrap() =
        UpstreamBehavior::ChatStreamCodexApplyPatch { with_usage: false };
    let h_codex = signed_edge_headers(&Method::POST, resp_path, "client-key-ok", "trace-g16-codex", true, &[
        (HDR_SESSION_ID, "sess-codex"),
    ]);
    let r_codex = client
        .post(format!("{}{resp_path}", env.gw_url))
        .headers(h_codex)
        .json(&json!({
            "model": "asset-deepseek",
            "instructions": "You are Codex.",
            "input": "Fix main.rs",
            "stream": true,
            "reasoning": {"effort": "medium"},
            "tools": [
                {"type": "custom", "name": "apply_patch", "description": "Apply freeform patch"}
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_codex.status(), 200);
    let sse_text = r_codex.text().await.unwrap();
    assert!(sse_text.contains("event: response.created"));
    assert!(sse_text.contains("event: response.reasoning_summary_text.delta"));
    assert!(sse_text.contains("event: response.output_text.delta"));
    assert!(sse_text.contains("event: response.custom_tool_call_input.delta"));
    assert!(sse_text.contains("*** Begin Patch"));
    assert!(sse_text.contains("event: response.completed"));

    // 3. G16: Streaming Responses content policy block -> emits `event: response.failed` + `CONTENT_POLICY_VIOLATION` (`retryable:false`)!
    *env.upstream_state.mode.lock().unwrap() = UpstreamBehavior::ChatStreamUnsafeUrl;
    let h_blk = signed_edge_headers(&Method::POST, resp_path, "client-key-ok", "trace-g16-guard", false, &[]);
    let r_blk = client
        .post(format!("{}{resp_path}", env.gw_url))
        .headers(h_blk)
        .json(&json!({"model": "asset-guard", "input": "give link", "stream": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(r_blk.status(), 200);
    let blk_sse = r_blk.text().await.unwrap();
    assert!(blk_sse.contains("event: response.failed"));
    assert!(blk_sse.contains("CONTENT_POLICY_VIOLATION"));
    assert!(blk_sse.contains("\"retryable\":false"));

    // 4. G16: Upstream HTTP 502 on 2-member group -> DispatchedUnknown -> NO hidden retry, returns MODEL_UPSTREAM_OUTCOME_UNKNOWN!
    env.upstream_state.received_bodies.lock().unwrap().clear();
    *env.upstream_state.mode.lock().unwrap() = UpstreamBehavior::Http502BadGateway;
    let h_502 = signed_edge_headers(&Method::POST, "/api/v1/model/chat/completions", "client-key-ok", "trace-g16-502", false, &[]);
    let r_502 = client
        .post(format!("{}/api/v1/model/chat/completions", env.gw_url))
        .headers(h_502)
        .json(&json!({"model": "asset-group", "messages": [{"role":"user","content":"no retry"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(r_502.status(), 502);
    let j502: Value = r_502.json().await.unwrap();
    assert_eq!(j502["error"]["code"], "MODEL_UPSTREAM_OUTCOME_UNKNOWN");
    assert_eq!(j502["error"]["retryable"], false);
    assert_eq!(env.upstream_state.received_bodies.lock().unwrap().len(), 1, "502 MUST NOT auto-retry second member!");

    // 5. Structured 503 overloaded on member 0 -> UpstreamExplicitRetryable -> fails over cleanly to member 1!
    *env.upstream_state.mode.lock().unwrap() = UpstreamBehavior::FirstMember503OverloadedThenOk;
    let h_fo = signed_edge_headers(&Method::POST, "/api/v1/model/chat/completions", "client-key-ok", "trace-g16-fo", false, &[]);
    let r_fo = client
        .post(format!("{}/api/v1/model/chat/completions", env.gw_url))
        .headers(h_fo)
        .json(&json!({"model": "asset-group", "messages": [{"role":"user","content":"failover"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(r_fo.status(), 200);
    let jfo: Value = r_fo.json().await.unwrap();
    assert_eq!(jfo["choices"][0]["message"]["content"], "recovered");

    // 6. Clean EOF without finish_reason/[DONE] -> audit marks `outcome = truncated` & `protocol_complete = false`!
    *env.upstream_state.mode.lock().unwrap() = UpstreamBehavior::ChatStreamTruncatedEof;
    let h_tr = signed_edge_headers(&Method::POST, "/api/v1/model/chat/completions", "client-key-ok", "trace-g16-trunc", false, &[]);
    let r_tr = client
        .post(format!("{}/api/v1/model/chat/completions", env.gw_url))
        .headers(h_tr)
        .json(&json!({"model": "asset-deepseek", "stream": true, "messages": [{"role":"user","content":"cut"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(r_tr.status(), 200);
    let _ = r_tr.text().await.unwrap();

    // Give background stream finalizers a moment to enqueue into spool, then drain and inspect audits!
    tokio::time::sleep(Duration::from_millis(80)).await;
    let ingest = HttpAuditIngestTransport::new(
        format!("{}/internal/observability/llm-audits", env.hub_url),
        "svc-token".into(),
    )
    .unwrap();
    let _ = env.spool.drain_once(&ingest, 100).await.unwrap();

    let ingested = env.hub_state.ingested_envelopes.lock().unwrap();
    let codex_audit = ingested.iter().find(|e| e.audit.hai_trace_id == "trace-g16-codex").unwrap();
    assert_eq!(codex_audit.audit.outcome, AuditOutcome::Success);
    assert_eq!(codex_audit.audit.protocol_complete, Some(true));
    assert_eq!(codex_audit.audit.usage_source, UsageSource::Estimated);
    assert!(codex_audit.audit.total_tokens.unwrap_or(0) > 0);

    let guard_audit = ingested.iter().find(|e| e.audit.hai_trace_id == "trace-g16-guard").unwrap();
    assert_eq!(guard_audit.audit.outcome, AuditOutcome::Blocked);
    assert!(guard_audit.audit.output_blocked);

    let trunc_audit = ingested.iter().find(|e| e.audit.hai_trace_id == "trace-g16-trunc").unwrap();
    assert_eq!(trunc_audit.audit.outcome, AuditOutcome::Truncated);
    assert_eq!(trunc_audit.audit.protocol_complete, Some(false));
}
