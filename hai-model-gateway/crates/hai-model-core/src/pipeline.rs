//! End-to-end pure Rust model execution pipeline (`hai-model-core`).
//!
//! Decoupled from any concrete HTTP server framework (Axum/SpaceGate) so it runs
//! inside standalone `hai-model-gateway` today and remains embeddable in the future.

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use bytes::Bytes;
use chrono::Utc;
use futures_util::{Stream, StreamExt};
use hai_llm_protocol::{
    convert_chat_response_to_responses, convert_responses_request_to_chat,
    render_error_response_json, ChatToResponsesSseConverter, ConversionMode, GatewayErrorCode,
    GatewayErrorEnvelope, JsonBodyScanner, LlmProtocol, RewritePlan, SseUsageTap, UsageEstimator,
    UsageSource,
};
use hai_quota_core::{AdmissionRequest, LeaseGuard, QuotaEngine, QuotaError};
use http::{HeaderMap, HeaderName, HeaderValue, Method};
use url::Url;
use uuid::Uuid;

use crate::audit::{
    capture_body_direction, redact_headers, AuditMasterRecord, BodyDirectionManifest,
    BodyStorageBackend, CapturedGzipBlob, HttpAuditRecord, InterceptLayer, LlmAuditEnvelope,
    RoutingSnapshotRecord, ScopeStatus, UsageState, AUDIT_SCHEMA_VERSION,
    DEFAULT_MAX_CAPTURED_BODY_BYTES,
};
use crate::binding::{
    ApiKeyAuthRecord, AuthAndBindingProvider, AuthBindingError, BindingMember, ModelAssetBindingV2,
};
use crate::credentials::{
    inject_member_credentials, CredentialCache, CredentialError, CredentialOrigin,
    CredentialResolver,
};
use crate::entry::{
    classify_entry_path, extract_client_api_key, is_valid_logical_asset_id,
    sanitize_upstream_headers, BodyBudget, EntryRoute,
};
use crate::guard::{
    inspect_input_text, render_non_streaming_policy_violation_json,
    render_streaming_policy_violation_sse, ContentGuardConfig, ProtocolOutputGuard,
};
use crate::retry::{
    classify_upstream_http_failure, conversion_mode_label, AttemptDisposition, AttemptRecord,
    AuditOutcome,
};
use crate::selector::{
    extract_request_capabilities, precheck_binding_capabilities, select_candidates,
};
use crate::spool::{AuditSpool, BodyObjectStore};
use crate::trust::{
    now_epoch_ms, verify_internal_trust, InternalTrustConfig, TrustedEdgeContext, HDR_REQUEST_ID,
    HDR_TRACE_ID,
};

pub type BoxByteStream = Pin<Box<dyn Stream<Item = Result<Bytes, String>> + Send>>;

#[derive(Debug, Clone)]
pub struct PipelineConfig {
    pub gateway_instance_id: String,
    pub enable_responses_api: bool,
    pub trust: InternalTrustConfig,
    pub content_guard: ContentGuardConfig,
    pub audit_retention_days: i64,
    pub body_retention_days: i64,
    pub max_captured_body_bytes: usize,
    pub always_revalidate_after_dequeue: bool,
}

impl Default for PipelineConfig {
    fn default() -> Self {
        Self {
            gateway_instance_id: "hai-model-gateway-0".to_string(),
            enable_responses_api: true, // M1.5 enabled by default; set false for strict M1a
            trust: InternalTrustConfig::default(),
            content_guard: ContentGuardConfig::default(),
            audit_retention_days: 90,
            body_retention_days: 30,
            max_captured_body_bytes: DEFAULT_MAX_CAPTURED_BODY_BYTES,
            always_revalidate_after_dequeue: true,
        }
    }
}

pub struct InboundRequest {
    pub method: Method,
    pub raw_path: String,
    pub raw_query: String,
    pub headers: HeaderMap,
    pub body_stream: BoxByteStream,
}

pub enum GatewayResponseBody {
    Full(Bytes),
    Stream(BoxByteStream),
}

pub struct GatewayResponse {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: GatewayResponseBody,
}

pub struct UpstreamRequest {
    pub method: Method,
    pub url: Url,
    pub headers: HeaderMap,
    pub body: Bytes,
    pub timeout: Duration,
}

pub struct UpstreamResponse {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: BoxByteStream,
}

#[derive(Debug, Clone)]
pub enum UpstreamTransportError {
    /// Failed before transmitting request bytes (DNS/TCP/TLS connect error).
    NotDispatched(String),
    /// Request may have been received by upstream (TTFT timeout / headerless reset).
    DispatchedUnknown(String),
}

#[allow(async_fn_in_trait)]
pub trait UpstreamTransport: Send + Sync {
    fn send(
        &self,
        req: UpstreamRequest,
    ) -> impl Future<Output = Result<UpstreamResponse, UpstreamTransportError>> + Send;
}

pub struct ModelGatewayPipeline<A, C, O, Q, U, B> {
    pub config: PipelineConfig,
    pub body_budget: BodyBudget,
    pub auth_binding: A,
    pub credentials: CredentialResolver<C, O>,
    pub quota: Q,
    pub upstream: U,
    pub body_store: Arc<B>,
    pub spool: Option<Arc<AuditSpool>>,
}

impl<A, C, O, Q, U, B> ModelGatewayPipeline<A, C, O, Q, U, B>
where
    A: AuthAndBindingProvider,
    C: CredentialCache,
    O: CredentialOrigin,
    Q: QuotaEngine,
    U: UpstreamTransport,
    B: BodyObjectStore + 'static,
{
    pub async fn handle(&self, req: InboundRequest) -> GatewayResponse {
        let started_at = Utc::now();
        let started_inst = Instant::now();
        let audit_id = Uuid::now_v7();

        // 1. Verify SpaceGate internal HMAC trust & extract trace + 7 business correlation headers.
        let mut edge_ctx = match verify_internal_trust(
            &self.config.trust,
            &req.method,
            &req.raw_path,
            &req.raw_query,
            &req.headers,
            now_epoch_ms(),
        ) {
            Ok(ctx) => ctx,
            Err(err) => {
                let trace_id = req
                    .headers
                    .get(HDR_TRACE_ID)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("unknown")
                    .to_string();
                let env = GatewayErrorEnvelope::new(
                    GatewayErrorCode::Forbidden,
                    format!("internal trust verification failed: {err}"),
                )
                .with_trace_id(&trace_id);
                return build_json_error_response(
                    LlmProtocol::OpenAiChatCompletions,
                    &env,
                    &trace_id,
                    None,
                );
            }
        };

        // 2. Classify entry path strictly per §2.1 (+ explicit `/queue/status`).
        let route = match classify_entry_path(
            &req.method,
            &req.raw_path,
            self.config.enable_responses_api,
        ) {
            Ok(r) => r,
            Err(mut env) => {
                env = env.with_trace_id(&edge_ctx.hai_trace_id);
                return build_json_error_response(
                    LlmProtocol::OpenAiChatCompletions,
                    &env,
                    &edge_ctx.hai_trace_id,
                    edge_ctx.request_id.as_deref(),
                );
            }
        };

        // Handle non-inference control routes immediately without reading body or acquiring leases.
        match &route {
            EntryRoute::ModelCatalog => {
                let Some(api_key) = extract_client_api_key(&req.headers) else {
                    let env = GatewayErrorEnvelope::new(
                        GatewayErrorCode::Unauthorized,
                        "missing API key for model catalog",
                    )
                    .with_trace_id(&edge_ctx.hai_trace_id);
                    return build_json_error_response(
                        LlmProtocol::OpenAiChatCompletions,
                        &env,
                        &edge_ctx.hai_trace_id,
                        edge_ctx.request_id.as_deref(),
                    );
                };
                let client_mac = req
                    .headers
                    .get("hai-mac-addr")
                    .and_then(|v| v.to_str().ok());
                return match self
                    .auth_binding
                    .list_models(&api_key, &edge_ctx.client_ip, client_mac)
                    .await
                {
                    Ok(json_val) => {
                        let bytes = Bytes::from(serde_json::to_vec(&json_val).unwrap_or_default());
                        build_json_ok_response(
                            200,
                            bytes,
                            &edge_ctx.hai_trace_id,
                            edge_ctx.request_id.as_deref(),
                        )
                    }
                    Err(e) => map_auth_error_response(
                        e,
                        LlmProtocol::OpenAiChatCompletions,
                        &edge_ctx.hai_trace_id,
                        edge_ctx.request_id.as_deref(),
                    ),
                };
            }
            EntryRoute::QueueStatus { asset_id } => {
                return match self.quota.query_status(asset_id).await {
                    Ok(snapshot) => {
                        let bytes = Bytes::from(serde_json::to_vec(&snapshot).unwrap_or_default());
                        build_json_ok_response(
                            200,
                            bytes,
                            &edge_ctx.hai_trace_id,
                            edge_ctx.request_id.as_deref(),
                        )
                    }
                    Err(err) => {
                        let env = GatewayErrorEnvelope::new(
                            GatewayErrorCode::ModelBackendUnavailable,
                            format!("queue status lookup failed: {err}"),
                        )
                        .with_trace_id(&edge_ctx.hai_trace_id);
                        build_json_error_response(
                            LlmProtocol::OpenAiChatCompletions,
                            &env,
                            &edge_ctx.hai_trace_id,
                            edge_ctx.request_id.as_deref(),
                        )
                    }
                };
            }
            _ => {}
        }

        let (inbound_protocol, legacy_asset_id, legacy_subpath) = match &route {
            EntryRoute::UnifiedChat => (LlmProtocol::OpenAiChatCompletions, None, None),
            EntryRoute::UnifiedResponses => (LlmProtocol::OpenAiResponses, None, None),
            EntryRoute::LegacyModel {
                asset_id,
                subpath,
                inbound_protocol,
            } => (
                *inbound_protocol,
                Some(asset_id.clone()),
                Some(subpath.clone()),
            ),
            _ => unreachable!(),
        };

        // Extract client API key.
        let Some(api_key) = extract_client_api_key(&req.headers) else {
            let env = GatewayErrorEnvelope::new(
                GatewayErrorCode::Unauthorized,
                "missing API key (Hai-Api-Key or Authorization Bearer)",
            )
            .with_trace_id(&edge_ctx.hai_trace_id);
            return build_json_error_response(
                inbound_protocol,
                &env,
                &edge_ctx.hai_trace_id,
                edge_ctx.request_id.as_deref(),
            );
        };

        // 3. Read request body once under bounded memory + concurrency + timeout budget.
        let client_body = match read_bounded_body(req.body_stream, &self.body_budget).await {
            Ok(b) => b,
            Err(mut env) => {
                env = env.with_trace_id(&edge_ctx.hai_trace_id);
                return build_json_error_response(
                    inbound_protocol,
                    &env,
                    &edge_ctx.hai_trace_id,
                    edge_ctx.request_id.as_deref(),
                );
            }
        };

        // Scan JSON metadata once (for fast-path span offsets & unified model extraction).
        let scanned_meta = {
            let mut scanner = JsonBodyScanner::lenient();
            match scanner.push(&client_body).and_then(|_| scanner.finish()) {
                Ok(meta) => meta,
                Err(err) => {
                    let env = GatewayErrorEnvelope::new(
                        GatewayErrorCode::InvalidRequest,
                        format!("invalid JSON request body: {err}"),
                    )
                    .with_trace_id(&edge_ctx.hai_trace_id);
                    return build_json_error_response(
                        inbound_protocol,
                        &env,
                        &edge_ctx.hai_trace_id,
                        edge_ctx.request_id.as_deref(),
                    );
                }
            }
        };

        let body_json: serde_json::Value = match serde_json::from_slice(&client_body) {
            Ok(v) => v,
            Err(err) => {
                let env = GatewayErrorEnvelope::new(
                    GatewayErrorCode::InvalidRequest,
                    format!("malformed JSON body: {err}"),
                )
                .with_trace_id(&edge_ctx.hai_trace_id);
                return build_json_error_response(
                    inbound_protocol,
                    &env,
                    &edge_ctx.hai_trace_id,
                    edge_ctx.request_id.as_deref(),
                );
            }
        };

        // Resolve authoritative Hub logical `asset_id` strictly by entry category (G2 / G3).
        let requested_model_str = body_json
            .get("model")
            .and_then(|v| v.as_str())
            .map(str::to_string);

        let asset_id = if let Some(path_asset) = legacy_asset_id {
            // Legacy single-asset URL: authoritative ID is ALWAYS `{hubAssetId}` even if body `model` differs!
            path_asset
        } else {
            // Unified entry: top-level JSON `model` MUST be a valid Hub logical asset_id.
            let Some(m) = requested_model_str.as_deref() else {
                let env = GatewayErrorEnvelope::new(
                    GatewayErrorCode::InvalidRequest,
                    "unified model endpoint requires top-level string field `model`",
                )
                .with_param("model")
                .with_trace_id(&edge_ctx.hai_trace_id);
                return build_json_error_response(
                    inbound_protocol,
                    &env,
                    &edge_ctx.hai_trace_id,
                    edge_ctx.request_id.as_deref(),
                );
            };
            if !is_valid_logical_asset_id(m) {
                let env = GatewayErrorEnvelope::new(
                    GatewayErrorCode::InvalidRequest,
                    format!("invalid logical model asset id `{m}` (must match [A-Za-z0-9_-]{{1,128}})"),
                )
                .with_param("model")
                .with_trace_id(&edge_ctx.hai_trace_id);
                return build_json_error_response(
                    inbound_protocol,
                    &env,
                    &edge_ctx.hai_trace_id,
                    edge_ctx.request_id.as_deref(),
                );
            }
            m.to_string()
        };

        let requested_version = req
            .headers
            .get("hai-asset-version")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|v| !v.is_empty());

        // 4. Verify API Key, IP/MAC policy, P0 priority entitlement, and lock immutable ModelAssetBindingV2.
        let auth_rec = match self
            .auth_binding
            .verify_api_key(&api_key, &asset_id, requested_version)
            .await
        {
            Ok(rec) => rec,
            Err(e) => {
                return map_auth_error_response(
                    e,
                    inbound_protocol,
                    &edge_ctx.hai_trace_id,
                    edge_ctx.request_id.as_deref(),
                );
            }
        };

        if auth_rec.is_expired(Utc::now()) {
            let env = GatewayErrorEnvelope::new(
                GatewayErrorCode::Unauthorized,
                "API key has expired",
            )
            .with_trace_id(&edge_ctx.hai_trace_id);
            return build_json_error_response(
                inbound_protocol,
                &env,
                &edge_ctx.hai_trace_id,
                edge_ctx.request_id.as_deref(),
            );
        }

        if !auth_rec.authorizes_asset(&asset_id) {
            let env = GatewayErrorEnvelope::new(
                GatewayErrorCode::Forbidden,
                format!("API key is not authorized to invoke model asset `{asset_id}`"),
            )
            .with_trace_id(&edge_ctx.hai_trace_id);
            return build_json_error_response(
                inbound_protocol,
                &env,
                &edge_ctx.hai_trace_id,
                edge_ctx.request_id.as_deref(),
            );
        }

        let client_mac = req
            .headers
            .get("hai-mac-addr")
            .and_then(|v| v.to_str().ok());
        if let Err(reason) = auth_rec.check_client_network(&edge_ctx.client_ip, client_mac) {
            let env = GatewayErrorEnvelope::new(GatewayErrorCode::Forbidden, reason)
                .with_trace_id(&edge_ctx.hai_trace_id);
            return build_json_error_response(
                inbound_protocol,
                &env,
                &edge_ctx.hai_trace_id,
                edge_ctx.request_id.as_deref(),
            );
        }

        // Enforce P0 priority-lane security guardrail (G10).
        edge_ctx
            .correlation
            .apply_priority_authorization(auth_rec.is_p0_authorized());

        let binding = match self
            .auth_binding
            .resolve_binding_v2(&api_key, &auth_rec, &asset_id, requested_version)
            .await
        {
            Ok(b) => b,
            Err(e) => {
                return map_auth_error_response(
                    e,
                    inbound_protocol,
                    &edge_ctx.hai_trace_id,
                    edge_ctx.request_id.as_deref(),
                );
            }
        };

        if let Err(msg) = binding.validate() {
            let env = GatewayErrorEnvelope::new(GatewayErrorCode::ModelBackendUnavailable, msg)
                .with_trace_id(&edge_ctx.hai_trace_id);
            return build_json_error_response(
                inbound_protocol,
                &env,
                &edge_ctx.hai_trace_id,
                edge_ctx.request_id.as_deref(),
            );
        }

        // 5. Input guard hook & capability pre-check BEFORE entering quota queue.
        let requirements = extract_request_capabilities(inbound_protocol, &body_json);
        let is_streaming = requirements.stream;

        if let Some(hit) = inspect_input_text(&self.config.content_guard, &client_body) {
            let env = GatewayErrorEnvelope::new(
                GatewayErrorCode::ContentPolicyViolation,
                hit.reason,
            )
            .with_trace_id(&edge_ctx.hai_trace_id);
            self.enqueue_terminal_error_audit(
                audit_id,
                started_at,
                started_inst,
                &edge_ctx,
                Some(&auth_rec),
                Some(&binding),
                inbound_protocol,
                is_streaming,
                requested_model_str.as_deref(),
                &req.headers,
                &client_body,
                env.code.http_status(),
                AuditOutcome::Blocked,
                InterceptLayer::Gateway,
                "input_guard",
                Some(env.code.as_str()),
                true,
                0,
                Vec::new(),
            )
            .await;
            return build_json_error_response(
                inbound_protocol,
                &env,
                &edge_ctx.hai_trace_id,
                edge_ctx.request_id.as_deref(),
            );
        }

        if let Err(mut env) = precheck_binding_capabilities(&binding, &req.method, &requirements) {
            env = env.with_trace_id(&edge_ctx.hai_trace_id);
            self.enqueue_terminal_error_audit(
                audit_id,
                started_at,
                started_inst,
                &edge_ctx,
                Some(&auth_rec),
                Some(&binding),
                inbound_protocol,
                is_streaming,
                requested_model_str.as_deref(),
                &req.headers,
                &client_body,
                env.code.http_status(),
                AuditOutcome::Rejected,
                InterceptLayer::Gateway,
                "capability_precheck",
                Some(env.code.as_str()),
                false,
                0,
                Vec::new(),
            )
            .await;
            return build_json_error_response(
                inbound_protocol,
                &env,
                &edge_ctx.hai_trace_id,
                edge_ctx.request_id.as_deref(),
            );
        }

        // 6. Queue admission keyed by logical `(asset_id, resolved_asset_version)`.
        let admission_req = AdmissionRequest {
            request_id: audit_id,
            asset_id: binding.asset_id.clone(),
            asset_version: binding.resolved_asset_version.clone(),
            tenant_key: auth_rec.own_paths.clone(),
            priority_lane: edge_ctx.correlation.effective_priority_lane,
            limits: (&binding.asset_limits).into(),
            wait_timeout_ms: None,
        };

        let lease = match self.quota.acquire(admission_req).await {
            Ok(g) => g,
            Err(qerr) => {
                let mut env = match qerr {
                    QuotaError::RateLimited { retry_after_secs }
                    | QuotaError::ConcurrentRejected { retry_after_secs }
                    | QuotaError::QueueWaitTimeout { retry_after_secs } => {
                        GatewayErrorEnvelope::new(
                            GatewayErrorCode::ModelGroupOverloaded,
                            qerr.to_string(),
                        )
                        .with_retry_after(retry_after_secs)
                    }
                    QuotaError::Cancelled => GatewayErrorEnvelope::new(
                        GatewayErrorCode::RequestTimeout,
                        "request cancelled while waiting in queue",
                    ),
                    _ => GatewayErrorEnvelope::new(
                        GatewayErrorCode::ModelBackendUnavailable,
                        qerr.to_string(),
                    ),
                };
                env = env.with_trace_id(&edge_ctx.hai_trace_id);
                self.enqueue_terminal_error_audit(
                    audit_id,
                    started_at,
                    started_inst,
                    &edge_ctx,
                    Some(&auth_rec),
                    Some(&binding),
                    inbound_protocol,
                    is_streaming,
                    requested_model_str.as_deref(),
                    &req.headers,
                    &client_body,
                    env.code.http_status(),
                    AuditOutcome::Rejected,
                    InterceptLayer::Gateway,
                    "quota_admission",
                    Some(env.code.as_str()),
                    false,
                    0,
                    Vec::new(),
                )
                .await;
                return build_json_error_response(
                    inbound_protocol,
                    &env,
                    &edge_ctx.hai_trace_id,
                    edge_ctx.request_id.as_deref(),
                );
            }
        };

        let queue_wait_ms = lease.queue_wait_ms();

        // 7. Dequeue revalidation: verify key not revoked & exact `resolved_asset_version` still valid.
        if self.config.always_revalidate_after_dequeue || queue_wait_ms > 0 {
            if let Err(err) = self
                .auth_binding
                .revalidate_after_dequeue(&api_key, &binding.asset_id, &binding.resolved_asset_version)
                .await
            {
                lease.release().await;
                return map_auth_error_response(
                    err,
                    inbound_protocol,
                    &edge_ctx.hai_trace_id,
                    edge_ctx.request_id.as_deref(),
                );
            }
        }

        // 8. Select active candidates within the immutable release version (strict `config_order` `first_available`).
        let candidates = match select_candidates(&binding, &req.method, &requirements, Utc::now()) {
            Ok(c) => c,
            Err(mut env) => {
                lease.release().await;
                env = env.with_trace_id(&edge_ctx.hai_trace_id);
                return build_json_error_response(
                    inbound_protocol,
                    &env,
                    &edge_ctx.hai_trace_id,
                    edge_ctx.request_id.as_deref(),
                );
            }
        };

        // 9. Multi-attempt dispatch loop with 4-state retry attribution & dispatch-time credentials.
        let max_attempts = binding.routing_policy.max_attempts.max(1).min(candidates.len());
        let mut attempts: Vec<AttemptRecord> = Vec::new();
        let mut last_error: Option<GatewayErrorEnvelope> = None;
        let mut unknown_outcome_retried = false;
        let mut provider_called = false;

        for (idx, candidate) in candidates.iter().take(max_attempts).enumerate() {
            let attempt_no = (idx + 1) as u32;
            let attempt_start = Instant::now();
            let member = &candidate.member;
            let conv_mode = candidate.conversion_mode;

            // Fetch active credential right before dispatch (G7/G8 closed loop).
            let cred_env = if let Some(secret_id) = member.secret_id.as_deref().filter(|s| !s.is_empty()) {
                match self
                    .credentials
                    .resolve_active(
                        &binding.own_paths,
                        &binding.asset_id,
                        &binding.resolved_asset_version,
                        secret_id,
                    )
                    .await
                {
                    Ok(env) => Some(env),
                    Err(cerr) => {
                        let code = GatewayErrorCode::ModelBackendUnavailable;
                        attempts.push(AttemptRecord {
                            attempt_no,
                            member_id: member.member_id.clone(),
                            provider: member.provider.clone(),
                            upstream_model_id: member.upstream_model_id.clone(),
                            endpoint: member.runtime_endpoint.clone(),
                            secret_version: match &cerr {
                                CredentialError::Revoked { version, .. } => Some(*version),
                                _ => None,
                            },
                            conversion_mode: conversion_mode_label(conv_mode).to_string(),
                            status_code: Some(code.http_status()),
                            disposition: AttemptDisposition::NotDispatched,
                            error_code: Some(code.as_str().to_string()),
                            duration_ms: attempt_start.elapsed().as_millis() as u64,
                        });
                        last_error = Some(GatewayErrorEnvelope::new(code, cerr.to_string()));
                        continue;
                    }
                }
            } else {
                None
            };
            let secret_version = cred_env.as_ref().map(|c| c.secret_version);

            // Build upstream request payload via `hai-llm-protocol` (fast byte-patch OR Responses->Chat IR).
            let mut custom_tools: BTreeSet<String> = BTreeSet::new();
            let mut request_estimator = build_request_estimator(&body_json, requirements.uses_vision);
            let upstream_body = match conv_mode {
                ConversionMode::SameProtocolPassthrough => {
                    let include_usage =
                        is_streaming && member.protocol == LlmProtocol::OpenAiChatCompletions;
                    match RewritePlan::from_metadata(
                        &scanned_meta,
                        Some(&member.upstream_model_id),
                        include_usage,
                    )
                    .and_then(|plan| plan.apply_bytes(&client_body))
                    {
                        Ok(patched_bytes) => patched_bytes,
                        Err(_) => {
                            // Safe fallback if scanner encountered non-standard layout.
                            let mut patched = body_json.clone();
                            if let Some(obj) = patched.as_object_mut() {
                                obj.insert(
                                    "model".into(),
                                    serde_json::Value::String(member.upstream_model_id.clone()),
                                );
                                if include_usage {
                                    obj.insert(
                                        "stream_options".into(),
                                        serde_json::json!({"include_usage": true}),
                                    );
                                }
                            }
                            Bytes::from(serde_json::to_vec(&patched).unwrap_or_default())
                        }
                    }
                }
                ConversionMode::CrossProtocolResponsesToChat => {
                    let strict = binding.routing_policy.cross_protocol_mode
                        == crate::binding::CrossProtocolMode::Strict;
                    let cap = member.effective_capability();
                    match convert_responses_request_to_chat(
                        &client_body,
                        Some(&member.upstream_model_id),
                        Some(&cap),
                        strict,
                    ) {
                        Ok(converted) => {
                            custom_tools = converted.custom_tools;
                            request_estimator = converted.estimator;
                            converted.body
                        }
                        Err(perr) => {
                            lease.release().await;
                            let env = GatewayErrorEnvelope::new(perr.code, perr.message)
                                .with_trace_id(&edge_ctx.hai_trace_id);
                            return build_json_error_response(
                                inbound_protocol,
                                &env,
                                &edge_ctx.hai_trace_id,
                                edge_ctx.request_id.as_deref(),
                            );
                        }
                    }
                }
                ConversionMode::Unsupported => {
                    lease.release().await;
                    let env = GatewayErrorEnvelope::new(
                        GatewayErrorCode::ProtocolCapabilityUnsupported,
                        format!("conversion mode {:?} is not enabled in M1", conv_mode),
                    )
                    .with_trace_id(&edge_ctx.hai_trace_id);
                    return build_json_error_response(
                        inbound_protocol,
                        &env,
                        &edge_ctx.hai_trace_id,
                        edge_ctx.request_id.as_deref(),
                    );
                }
            };

            // Resolve upstream target URL & sanitize + inject credentials.
            let mut target_url = match resolve_upstream_url(
                member,
                conv_mode,
                legacy_subpath.as_deref(),
                &req.raw_query,
            ) {
                Ok(u) => u,
                Err(msg) => {
                    attempts.push(AttemptRecord {
                        attempt_no,
                        member_id: member.member_id.clone(),
                        provider: member.provider.clone(),
                        upstream_model_id: member.upstream_model_id.clone(),
                        endpoint: member.runtime_endpoint.clone(),
                        secret_version,
                        conversion_mode: conversion_mode_label(conv_mode).to_string(),
                        status_code: Some(503),
                        disposition: AttemptDisposition::NotDispatched,
                        error_code: Some(GatewayErrorCode::ModelBackendUnavailable.as_str().into()),
                        duration_ms: attempt_start.elapsed().as_millis() as u64,
                    });
                    last_error = Some(GatewayErrorEnvelope::new(
                        GatewayErrorCode::ModelBackendUnavailable,
                        msg,
                    ));
                    continue;
                }
            };

            let mut upstream_headers = sanitize_upstream_headers(
                &req.headers,
                &edge_ctx.hai_trace_id,
                edge_ctx.traceparent.as_deref(),
            );
            upstream_headers.insert(
                HeaderName::from_static("content-type"),
                HeaderValue::from_static("application/json"),
            );
            if let Err(cerr) = inject_member_credentials(
                &member.secret_params,
                cred_env.as_ref(),
                &mut upstream_headers,
                &mut target_url,
            ) {
                attempts.push(AttemptRecord {
                    attempt_no,
                    member_id: member.member_id.clone(),
                    provider: member.provider.clone(),
                    upstream_model_id: member.upstream_model_id.clone(),
                    endpoint: target_url.to_string(),
                    secret_version,
                    conversion_mode: conversion_mode_label(conv_mode).to_string(),
                    status_code: Some(503),
                    disposition: AttemptDisposition::NotDispatched,
                    error_code: Some(GatewayErrorCode::ModelBackendUnavailable.as_str().into()),
                    duration_ms: attempt_start.elapsed().as_millis() as u64,
                });
                last_error = Some(GatewayErrorEnvelope::new(
                    GatewayErrorCode::ModelBackendUnavailable,
                    cerr.to_string(),
                ));
                continue;
            }

            let timeout = Duration::from_secs(
                member
                    .limits
                    .timeout_sec
                    .or(binding.asset_limits.timeout_sec)
                    .unwrap_or(120)
                    .clamp(5, 600),
            );
            let upstream_endpoint_str = target_url.to_string();
            let redacted_provider_req_headers = redact_headers(&upstream_headers);

            let upstream_resp = match self
                .upstream
                .send(UpstreamRequest {
                    method: req.method.clone(),
                    url: target_url,
                    headers: upstream_headers,
                    body: upstream_body.clone(),
                    timeout,
                })
                .await
            {
                Ok(resp) => {
                    provider_called = true;
                    resp
                }
                Err(UpstreamTransportError::NotDispatched(msg)) => {
                    attempts.push(AttemptRecord {
                        attempt_no,
                        member_id: member.member_id.clone(),
                        provider: member.provider.clone(),
                        upstream_model_id: member.upstream_model_id.clone(),
                        endpoint: upstream_endpoint_str,
                        secret_version,
                        conversion_mode: conversion_mode_label(conv_mode).to_string(),
                        status_code: None,
                        disposition: AttemptDisposition::NotDispatched,
                        error_code: Some(GatewayErrorCode::ModelBackendUnavailable.as_str().into()),
                        duration_ms: attempt_start.elapsed().as_millis() as u64,
                    });
                    last_error = Some(GatewayErrorEnvelope::new(
                        GatewayErrorCode::ModelBackendUnavailable,
                        msg,
                    ));
                    continue;
                }
                Err(UpstreamTransportError::DispatchedUnknown(msg)) => {
                    provider_called = true;
                    let disp = AttemptDisposition::DispatchedUnknown;
                    let env = GatewayErrorEnvelope::new(
                        GatewayErrorCode::ModelUpstreamOutcomeUnknown,
                        msg,
                    );
                    attempts.push(AttemptRecord {
                        attempt_no,
                        member_id: member.member_id.clone(),
                        provider: member.provider.clone(),
                        upstream_model_id: member.upstream_model_id.clone(),
                        endpoint: upstream_endpoint_str,
                        secret_version,
                        conversion_mode: conversion_mode_label(conv_mode).to_string(),
                        status_code: Some(504),
                        disposition: disp,
                        error_code: Some(env.code.as_str().into()),
                        duration_ms: attempt_start.elapsed().as_millis() as u64,
                    });
                    last_error = Some(env);
                    if disp.should_retry_next_member(binding.routing_policy.retry_on_unknown_outcome)
                        && idx + 1 < max_attempts
                    {
                        unknown_outcome_retried = true;
                        continue;
                    }
                    break;
                }
            };

            let first_byte_ms = started_inst.elapsed().as_millis() as u64;

            // Handle non-2xx upstream responses with evidence-based classification.
            if upstream_resp.status >= 400 {
                let err_bytes = collect_stream_bounded(upstream_resp.body, 64 * 1024).await;
                let retry_after = upstream_resp
                    .headers
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.trim().parse::<u64>().ok());
                let (disp, mut env) = classify_upstream_http_failure(
                    upstream_resp.status,
                    &err_bytes,
                    retry_after.is_some(),
                );
                if let Some(ra) = retry_after {
                    env = env.with_retry_after(ra);
                }
                attempts.push(AttemptRecord {
                    attempt_no,
                    member_id: member.member_id.clone(),
                    provider: member.provider.clone(),
                    upstream_model_id: member.upstream_model_id.clone(),
                    endpoint: upstream_endpoint_str,
                    secret_version,
                    conversion_mode: conversion_mode_label(conv_mode).to_string(),
                    status_code: Some(upstream_resp.status),
                    disposition: disp,
                    error_code: Some(env.code.as_str().into()),
                    duration_ms: attempt_start.elapsed().as_millis() as u64,
                });
                last_error = Some(env);
                if disp.should_retry_next_member(binding.routing_policy.retry_on_unknown_outcome)
                    && idx + 1 < max_attempts
                {
                    if disp == AttemptDisposition::DispatchedUnknown {
                        unknown_outcome_retried = true;
                    }
                    continue;
                }
                break;
            }

            // 2xx SUCCESS PATH: commit to client — NEVER retry or switch member past this point!
            attempts.push(AttemptRecord {
                attempt_no,
                member_id: member.member_id.clone(),
                provider: member.provider.clone(),
                upstream_model_id: member.upstream_model_id.clone(),
                endpoint: upstream_endpoint_str.clone(),
                secret_version,
                conversion_mode: conversion_mode_label(conv_mode).to_string(),
                status_code: Some(upstream_resp.status),
                disposition: AttemptDisposition::ClientCommitted,
                error_code: None,
                duration_ms: attempt_start.elapsed().as_millis() as u64,
            });

            let redacted_provider_resp_headers = redact_headers(&upstream_resp.headers);
            let output_guard =
                ProtocolOutputGuard::new(&binding.allowed_output_targets, &self.config.content_guard);
            let has_conversion = conv_mode != ConversionMode::SameProtocolPassthrough;
            let provider_resp_ct = upstream_resp
                .headers
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let response_id = format!("resp_{}", audit_id.simple());
            let client_model_echo = requested_model_str
                .clone()
                .unwrap_or_else(|| binding.asset_id.clone());

            if !is_streaming {
                // Non-streaming 2xx path.
                let raw_provider_resp =
                    collect_stream_bounded(upstream_resp.body, 32 * 1024 * 1024).await;

                let (final_client_body, parsed_usage, usage_source, final_outcome, protocol_ok) =
                    if conv_mode == ConversionMode::CrossProtocolResponsesToChat {
                        match convert_chat_response_to_responses(
                            &raw_provider_resp,
                            &response_id,
                            &client_model_echo,
                            &custom_tools,
                        ) {
                            Ok(conv) => {
                                request_estimator.observe_output_text(&conv.output_text_for_estimation);
                                let resolved = request_estimator.resolve(conv.usage, true);
                                let usage_opt = resolved.usage.has_core_counts().then_some(resolved.usage);
                                (conv.body, usage_opt, resolved.source, AuditOutcome::Success, Some(true))
                            }
                            Err(perr) => {
                                lease.release().await;
                                let env = GatewayErrorEnvelope::new(perr.code, perr.message)
                                    .with_trace_id(&edge_ctx.hai_trace_id);
                                return build_json_error_response(
                                    inbound_protocol,
                                    &env,
                                    &edge_ctx.hai_trace_id,
                                    edge_ctx.request_id.as_deref(),
                                );
                            }
                        }
                    } else {
                        let parsed = hai_llm_protocol::parse_usage_from_json_bytes(&raw_provider_resp);
                        if parsed.is_none() {
                            if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&raw_provider_resp) {
                                observe_non_stream_chat_output_text(&val, &mut request_estimator);
                            }
                        }
                        let resolved = request_estimator.resolve(parsed, true);
                        let usage_opt = resolved.usage.has_core_counts().then_some(resolved.usage);
                        (
                            raw_provider_resp.clone(),
                            usage_opt,
                            resolved.source,
                            AuditOutcome::Success,
                            Some(true),
                        )
                    };

                // Run output content guard BEFORE sending HTTP 200 (blocks cleanly with HTTP 422!).
                let mut guard = output_guard;
                let (resp_status, resp_body, outcome, output_blocked, err_code) =
                    if let Some(hit) = guard.inspect_chunk(&final_client_body, true) {
                        let blocked_json = render_non_streaming_policy_violation_json(
                            inbound_protocol,
                            &edge_ctx.hai_trace_id,
                            &hit.reason,
                        );
                        (
                            GatewayErrorCode::ContentPolicyViolation.http_status(),
                            blocked_json,
                            AuditOutcome::Blocked,
                            true,
                            Some(GatewayErrorCode::ContentPolicyViolation.as_str().to_string()),
                        )
                    } else {
                        (
                            upstream_resp.status,
                            final_client_body,
                            final_outcome,
                            false,
                            None,
                        )
                    };

                let mut resp_headers = HeaderMap::new();
                resp_headers.insert(
                    HeaderName::from_static("content-type"),
                    HeaderValue::from_static("application/json"),
                );
                attach_trace_headers(
                    &mut resp_headers,
                    &edge_ctx.hai_trace_id,
                    edge_ctx.request_id.as_deref(),
                );

                // Emit audit envelope (bodies captured ONLY when explicitly enabled in audit_policy).
                let mut blobs = Vec::new();
                let cap_client = binding.audit_policy.capture_client_bodies;
                let cap_provider = binding.audit_policy.capture_provider_bodies;
                let max_cap = self.config.max_captured_body_bytes;

                let http_audit = HttpAuditRecord {
                    body_storage_backend: BodyStorageBackend::S3Object,
                    body_expires_at: if cap_client || cap_provider {
                        Some(LlmAuditEnvelope::default_expiry(
                            Utc::now(),
                            self.config.body_retention_days,
                        ))
                    } else {
                        None
                    },
                    client_request_headers: Some(redact_headers(&req.headers)),
                    client_response_headers: Some(redact_headers(&resp_headers)),
                    provider_request_headers: Some(redacted_provider_req_headers),
                    provider_response_headers: Some(redacted_provider_resp_headers),
                    client_request: capture_body_direction(
                        cap_client,
                        audit_id,
                        started_at,
                        &client_body,
                        client_body.len() as u64,
                        Some("application/json".into()),
                        max_cap,
                        &mut blobs,
                    ),
                    client_response: capture_body_direction(
                        cap_client,
                        audit_id,
                        started_at,
                        &resp_body,
                        resp_body.len() as u64,
                        Some("application/json".into()),
                        max_cap,
                        &mut blobs,
                    ),
                    provider_request: capture_body_direction(
                        cap_provider,
                        audit_id,
                        started_at,
                        &upstream_body,
                        upstream_body.len() as u64,
                        Some("application/json".into()),
                        max_cap,
                        &mut blobs,
                    ),
                    provider_response: capture_body_direction(
                        cap_provider,
                        audit_id,
                        started_at,
                        &raw_provider_resp,
                        raw_provider_resp.len() as u64,
                        provider_resp_ct,
                        max_cap,
                        &mut blobs,
                    ),
                };

                let completed_at = Utc::now();
                let mut master = build_audit_master(
                    audit_id,
                    &self.config,
                    &edge_ctx,
                    Some(&auth_rec),
                    Some(&binding),
                    Some(member),
                    Some(upstream_endpoint_str.as_str()),
                    inbound_protocol,
                    Some(member.protocol),
                    has_conversion,
                    false,
                    requested_model_str.as_deref(),
                    outcome,
                    Some(resp_status),
                    None,
                    Some(InterceptLayer::Gateway),
                    err_code,
                    true,
                    true,
                    true,
                    !output_blocked,
                    protocol_ok,
                    output_blocked,
                    unknown_outcome_retried,
                    queue_wait_ms,
                    Some(first_byte_ms),
                    started_inst.elapsed().as_millis() as u64,
                    &attempts,
                    started_at,
                    completed_at,
                );
                master.apply_usage(parsed_usage.as_ref(), usage_source);

                let envelope = LlmAuditEnvelope {
                    audit: master,
                    routing_snapshot: Some(build_routing_snapshot(
                        &binding,
                        Some(member),
                        Some(&upstream_endpoint_str),
                        has_conversion,
                        attempts,
                    )),
                    http: http_audit,
                }
                .seal();

                self.persist_blobs_and_enqueue(blobs, envelope).await;
                lease.release().await;

                return GatewayResponse {
                    status: resp_status,
                    headers: resp_headers,
                    body: GatewayResponseBody::Full(resp_body),
                };
            }

            // STREAMING (SSE) 2xx PATH: commit headers and wrap stream with converter,
            // output guard, SseUsageTap + UsageEstimator, cancel-safe LeaseGuard, and finalizer audit!
            let mut resp_headers = HeaderMap::new();
            resp_headers.insert(
                HeaderName::from_static("content-type"),
                HeaderValue::from_static("text/event-stream"),
            );
            resp_headers.insert(
                HeaderName::from_static("cache-control"),
                HeaderValue::from_static("no-cache"),
            );
            attach_trace_headers(
                &mut resp_headers,
                &edge_ctx.hai_trace_id,
                edge_ctx.request_id.as_deref(),
            );

            let sse_converter = if conv_mode == ConversionMode::CrossProtocolResponsesToChat {
                Some(ChatToResponsesSseConverter::new(
                    response_id.clone(),
                    client_model_echo,
                    custom_tools,
                    request_estimator.clone(),
                ))
            } else {
                None
            };

            let stream_ctx = StreamFinalizeContext {
                audit_id,
                config: self.config.clone(),
                edge_ctx: edge_ctx.clone(),
                auth_rec: auth_rec.clone(),
                binding: binding.clone(),
                member: member.clone(),
                upstream_endpoint: upstream_endpoint_str,
                inbound_protocol,
                has_conversion,
                requested_model: requested_model_str.clone(),
                client_req_headers: redact_headers(&req.headers),
                client_resp_headers: redact_headers(&resp_headers),
                provider_req_headers: redacted_provider_req_headers,
                provider_resp_headers: redacted_provider_resp_headers,
                provider_resp_ct,
                client_req_body: client_body,
                provider_req_body: upstream_body,
                attempts,
                queue_wait_ms,
                first_byte_ms,
                unknown_outcome_retried,
                started_at,
                started_inst,
                body_store: self.body_store.clone(),
                spool: self.spool.clone(),
            };

            let wrapped = ModelStreamingBody {
                inner: upstream_resp.body,
                lease: Some(lease),
                response_id,
                inbound_protocol,
                upstream_model: member.upstream_model_id.clone(),
                trace_id: edge_ctx.hai_trace_id.clone(),
                converter: sse_converter,
                guard: output_guard,
                usage_tap: SseUsageTap::with_estimator(request_estimator),
                pending_chunks: std::collections::VecDeque::new(),
                captured_client_resp: Vec::new(),
                captured_provider_resp: Vec::new(),
                observed_client_resp_bytes: 0,
                observed_provider_resp_bytes: 0,
                capture_client_bodies: binding.audit_policy.capture_client_bodies,
                capture_provider_bodies: binding.audit_policy.capture_provider_bodies,
                max_captured_bytes: self.config.max_captured_body_bytes,
                output_blocked: false,
                upstream_errored: false,
                eof_reached: false,
                finalized: false,
                ctx: Some(stream_ctx),
            };

            return GatewayResponse {
                status: upstream_resp.status,
                headers: resp_headers,
                body: GatewayResponseBody::Stream(Box::pin(wrapped)),
            };
        }

        // All attempts failed before committing to client.
        lease.release().await;
        let mut final_err = last_error.unwrap_or_else(|| {
            GatewayErrorEnvelope::new(
                GatewayErrorCode::ModelBackendUnavailable,
                "all candidate model members failed",
            )
        });
        final_err = final_err.with_trace_id(&edge_ctx.hai_trace_id);

        let status = match (final_err.code, attempts.last().and_then(|a| a.status_code)) {
            (GatewayErrorCode::ModelUpstreamOutcomeUnknown, Some(502)) => 502,
            _ => final_err.code.http_status(),
        };

        self.enqueue_terminal_error_audit(
            audit_id,
            started_at,
            started_inst,
            &edge_ctx,
            Some(&auth_rec),
            Some(&binding),
            inbound_protocol,
            is_streaming,
            requested_model_str.as_deref(),
            &req.headers,
            &client_body,
            status,
            AuditOutcome::Error,
            if provider_called {
                InterceptLayer::Provider
            } else {
                InterceptLayer::Gateway
            },
            "upstream_dispatch",
            Some(final_err.code.as_str()),
            false,
            queue_wait_ms,
            attempts,
        )
        .await;

        let mut resp = build_json_error_response(
            inbound_protocol,
            &final_err,
            &edge_ctx.hai_trace_id,
            edge_ctx.request_id.as_deref(),
        );
        resp.status = status;
        resp
    }

    async fn persist_blobs_and_enqueue(
        &self,
        blobs: Vec<CapturedGzipBlob>,
        mut envelope: LlmAuditEnvelope,
    ) {
        if !blobs.is_empty() {
            for blob in &blobs {
                if let Err(err) = self.body_store.put_gzip_blob(blob).await {
                    tracing::warn!(
                        audit_id = %envelope.audit.audit_id,
                        body_ref = %blob.body_ref,
                        error = %err,
                        "failed to upload gzip body blob to S3/OBS; degrading audit to metadata-only"
                    );
                    envelope
                        .http
                        .downgrade_all_bodies_to_metadata_only("storage_unavailable");
                    envelope = envelope.seal();
                    break;
                }
            }
        }
        if let Some(spool) = &self.spool {
            let _ = spool.enqueue(envelope);
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn enqueue_terminal_error_audit(
        &self,
        audit_id: Uuid,
        started_at: chrono::DateTime<Utc>,
        started_inst: Instant,
        edge_ctx: &TrustedEdgeContext,
        auth_rec: Option<&ApiKeyAuthRecord>,
        binding: Option<&ModelAssetBindingV2>,
        inbound_protocol: LlmProtocol,
        is_streaming: bool,
        requested_model: Option<&str>,
        req_headers: &HeaderMap,
        client_body: &[u8],
        status_code: u16,
        outcome: AuditOutcome,
        intercept_layer: InterceptLayer,
        failure_stage: &str,
        error_code: Option<&str>,
        output_blocked: bool,
        queue_wait_ms: u64,
        attempts: Vec<AttemptRecord>,
    ) {
        let Some(spool) = &self.spool else {
            return;
        };
        let completed_at = Utc::now();
        let provider_called = attempts.iter().any(|a| {
            !matches!(a.disposition, AttemptDisposition::NotDispatched)
        });
        let provider_resp_recv = attempts.iter().any(|a| a.status_code.is_some());
        let master = build_audit_master(
            audit_id,
            &self.config,
            edge_ctx,
            auth_rec,
            binding,
            None,
            None,
            inbound_protocol,
            None,
            false,
            is_streaming,
            requested_model,
            outcome,
            Some(status_code),
            Some(failure_stage.to_string()),
            Some(intercept_layer),
            error_code.map(str::to_string),
            provider_called,
            provider_resp_recv,
            false,
            false,
            Some(false),
            output_blocked,
            false,
            queue_wait_ms,
            None,
            started_inst.elapsed().as_millis() as u64,
            &attempts,
            started_at,
            completed_at,
        );

        let routing_snapshot = binding.map(|b| build_routing_snapshot(b, None, None, false, attempts));
        let http_audit = HttpAuditRecord {
            body_storage_backend: BodyStorageBackend::S3Object,
            body_expires_at: None,
            client_request_headers: Some(redact_headers(req_headers)),
            client_response_headers: None,
            provider_request_headers: None,
            provider_response_headers: None,
            client_request: BodyDirectionManifest::omitted(
                "disabled",
                client_body.len() as u64,
                Some("application/json".into()),
            ),
            client_response: BodyDirectionManifest::omitted("disabled", 0, None),
            provider_request: BodyDirectionManifest::omitted("disabled", 0, None),
            provider_response: BodyDirectionManifest::omitted("disabled", 0, None),
        };
        let envelope = LlmAuditEnvelope {
            audit: master,
            routing_snapshot,
            http: http_audit,
        }
        .seal();
        let _ = spool.enqueue(envelope);
    }
}

struct StreamFinalizeContext<B> {
    audit_id: Uuid,
    config: PipelineConfig,
    edge_ctx: TrustedEdgeContext,
    auth_rec: ApiKeyAuthRecord,
    binding: ModelAssetBindingV2,
    member: BindingMember,
    upstream_endpoint: String,
    inbound_protocol: LlmProtocol,
    has_conversion: bool,
    requested_model: Option<String>,
    client_req_headers: BTreeMap<String, String>,
    client_resp_headers: BTreeMap<String, String>,
    provider_req_headers: BTreeMap<String, String>,
    provider_resp_headers: BTreeMap<String, String>,
    provider_resp_ct: Option<String>,
    client_req_body: Bytes,
    provider_req_body: Bytes,
    attempts: Vec<AttemptRecord>,
    queue_wait_ms: u64,
    first_byte_ms: u64,
    unknown_outcome_retried: bool,
    started_at: chrono::DateTime<Utc>,
    started_inst: Instant,
    body_store: Arc<B>,
    spool: Option<Arc<AuditSpool>>,
}

struct ModelStreamingBody<B: BodyObjectStore + 'static> {
    inner: BoxByteStream,
    lease: Option<LeaseGuard>,
    response_id: String,
    inbound_protocol: LlmProtocol,
    upstream_model: String,
    trace_id: String,
    converter: Option<ChatToResponsesSseConverter>,
    guard: ProtocolOutputGuard,
    usage_tap: SseUsageTap,
    pending_chunks: std::collections::VecDeque<Bytes>,
    captured_client_resp: Vec<u8>,
    captured_provider_resp: Vec<u8>,
    observed_client_resp_bytes: u64,
    observed_provider_resp_bytes: u64,
    capture_client_bodies: bool,
    capture_provider_bodies: bool,
    max_captured_bytes: usize,
    output_blocked: bool,
    upstream_errored: bool,
    eof_reached: bool,
    finalized: bool,
    ctx: Option<StreamFinalizeContext<B>>,
}

impl<B: BodyObjectStore + 'static> ModelStreamingBody<B> {
    fn record_outbound_chunk(&mut self, chunk: &Bytes) {
        self.observed_client_resp_bytes =
            self.observed_client_resp_bytes.saturating_add(chunk.len() as u64);
        self.usage_tap.push_bytes(chunk);
        if self.capture_client_bodies && self.captured_client_resp.len() < self.max_captured_bytes {
            let take = (self.max_captured_bytes - self.captured_client_resp.len()).min(chunk.len());
            self.captured_client_resp.extend_from_slice(&chunk[..take]);
        }
    }

    fn finalize_and_emit(&mut self, cancelled_by_drop: bool) {
        if self.finalized {
            return;
        }
        self.finalized = true;
        // Drop lease immediately so Redis/in-memory slot frees in <= 1s!
        let _ = self.lease.take();
        self.usage_tap.finish();

        let Some(ctx) = self.ctx.take() else {
            return;
        };

        let completed_at = Utc::now();
        let (protocol_complete, terminal_failed, resolved) = if let Some(conv) = &self.converter {
            (
                conv.protocol_complete(),
                conv.terminal_failed() || self.usage_tap.terminal_failed(),
                conv.resolved_usage(),
            )
        } else {
            (
                self.usage_tap.protocol_complete(),
                self.usage_tap.terminal_failed(),
                self.usage_tap.resolved_usage(),
            )
        };

        let outcome = if self.output_blocked {
            AuditOutcome::Blocked
        } else if cancelled_by_drop && !self.eof_reached {
            AuditOutcome::Cancelled
        } else if terminal_failed {
            AuditOutcome::Failed
        } else if self.upstream_errored {
            AuditOutcome::Truncated
        } else if !protocol_complete {
            // Bare EOF without protocol-required terminal event MUST NOT be marked Success!
            AuditOutcome::Truncated
        } else {
            AuditOutcome::Success
        };

        let resolved_usage = (
            resolved.usage.has_core_counts().then_some(resolved.usage),
            resolved.source,
        );

        let mut blobs = Vec::new();
        let max_cap = ctx.config.max_captured_body_bytes;
        let http_audit = HttpAuditRecord {
            body_storage_backend: BodyStorageBackend::S3Object,
            body_expires_at: if self.capture_client_bodies || self.capture_provider_bodies {
                Some(LlmAuditEnvelope::default_expiry(
                    completed_at,
                    ctx.config.body_retention_days,
                ))
            } else {
                None
            },
            client_request_headers: Some(ctx.client_req_headers),
            client_response_headers: Some(ctx.client_resp_headers),
            provider_request_headers: Some(ctx.provider_req_headers),
            provider_response_headers: Some(ctx.provider_resp_headers),
            client_request: capture_body_direction(
                self.capture_client_bodies,
                ctx.audit_id,
                ctx.started_at,
                &ctx.client_req_body,
                ctx.client_req_body.len() as u64,
                Some("application/json".into()),
                max_cap,
                &mut blobs,
            ),
            client_response: capture_body_direction(
                self.capture_client_bodies,
                ctx.audit_id,
                ctx.started_at,
                &self.captured_client_resp,
                self.observed_client_resp_bytes,
                Some("text/event-stream".into()),
                max_cap,
                &mut blobs,
            ),
            provider_request: capture_body_direction(
                self.capture_provider_bodies,
                ctx.audit_id,
                ctx.started_at,
                &ctx.provider_req_body,
                ctx.provider_req_body.len() as u64,
                Some("application/json".into()),
                max_cap,
                &mut blobs,
            ),
            provider_response: capture_body_direction(
                self.capture_provider_bodies,
                ctx.audit_id,
                ctx.started_at,
                &self.captured_provider_resp,
                self.observed_provider_resp_bytes,
                ctx.provider_resp_ct,
                max_cap,
                &mut blobs,
            ),
        };

        let mut master = build_audit_master(
            ctx.audit_id,
            &ctx.config,
            &ctx.edge_ctx,
            Some(&ctx.auth_rec),
            Some(&ctx.binding),
            Some(&ctx.member),
            Some(&ctx.upstream_endpoint),
            ctx.inbound_protocol,
            Some(ctx.member.protocol),
            ctx.has_conversion,
            true,
            ctx.requested_model.as_deref(),
            outcome,
            Some(200),
            None,
            Some(InterceptLayer::Gateway),
            if self.output_blocked {
                Some(GatewayErrorCode::ContentPolicyViolation.as_str().to_string())
            } else {
                None
            },
            true,
            true,
            true,
            protocol_complete && !self.output_blocked,
            Some(protocol_complete),
            self.output_blocked,
            ctx.unknown_outcome_retried,
            ctx.queue_wait_ms,
            Some(ctx.first_byte_ms),
            ctx.started_inst.elapsed().as_millis() as u64,
            &ctx.attempts,
            ctx.started_at,
            completed_at,
        );
        master.apply_usage(resolved_usage.0.as_ref(), resolved_usage.1);

        let envelope = LlmAuditEnvelope {
            audit: master,
            routing_snapshot: Some(build_routing_snapshot(
                &ctx.binding,
                Some(&ctx.member),
                Some(&ctx.upstream_endpoint),
                ctx.has_conversion,
                ctx.attempts,
            )),
            http: http_audit,
        }
        .seal();

        let spool = ctx.spool;
        let body_store = ctx.body_store;
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let mut env = envelope;
                if !blobs.is_empty() {
                    for blob in &blobs {
                        if body_store.put_gzip_blob(blob).await.is_err() {
                            env.http
                                .downgrade_all_bodies_to_metadata_only("storage_unavailable");
                            env = env.seal();
                            break;
                        }
                    }
                }
                if let Some(sp) = spool {
                    let _ = sp.enqueue(env);
                }
            });
        }
    }
}

impl<B: BodyObjectStore + 'static> Drop for ModelStreamingBody<B> {
    fn drop(&mut self) {
        self.finalize_and_emit(true);
    }
}

impl<B: BodyObjectStore + 'static> Stream for ModelStreamingBody<B> {
    type Item = Result<Bytes, String>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();

        if let Some(chunk) = this.pending_chunks.pop_front() {
            return Poll::Ready(Some(Ok(chunk)));
        }
        if this.output_blocked || this.eof_reached {
            this.finalize_and_emit(false);
            return Poll::Ready(None);
        }

        loop {
            match this.inner.as_mut().poll_next(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Some(Ok(raw_chunk))) => {
                    this.observed_provider_resp_bytes = this
                        .observed_provider_resp_bytes
                        .saturating_add(raw_chunk.len() as u64);
                    if this.capture_provider_bodies
                        && this.captured_provider_resp.len() < this.max_captured_bytes
                    {
                        let take = (this.max_captured_bytes - this.captured_provider_resp.len())
                            .min(raw_chunk.len());
                        this.captured_provider_resp
                            .extend_from_slice(&raw_chunk[..take]);
                    }

                    let out_chunks: Vec<Bytes> = if let Some(conv) = this.converter.as_mut() {
                        conv.push_chunk(&raw_chunk)
                    } else {
                        vec![raw_chunk]
                    };

                    for out in out_chunks {
                        if let Some(hit) = this.guard.inspect_chunk(&out, false) {
                            let violation_sse = if let Some(conv) = this.converter.as_mut() {
                                conv.emit_policy_violation(&hit.reason)
                            } else {
                                render_streaming_policy_violation_sse(
                                    this.inbound_protocol,
                                    &this.response_id,
                                    &this.upstream_model,
                                    &this.trace_id,
                                    &hit.reason,
                                )
                            };
                            this.output_blocked = true;
                            this.record_outbound_chunk(&violation_sse);
                            this.pending_chunks.push_back(violation_sse);
                            break;
                        }
                        this.record_outbound_chunk(&out);
                        this.pending_chunks.push_back(out);
                    }

                    if let Some(first) = this.pending_chunks.pop_front() {
                        return Poll::Ready(Some(Ok(first)));
                    }
                }
                Poll::Ready(Some(Err(err))) => {
                    this.upstream_errored = true;
                    this.eof_reached = true;
                    this.finalize_and_emit(false);
                    return Poll::Ready(Some(Err(err)));
                }
                Poll::Ready(None) => {
                    this.eof_reached = true;
                    if let Some(tails) = this.converter.as_mut().map(|c| c.finish()) {
                        for tail in tails {
                            if let Some(hit) = this.guard.inspect_chunk(&tail, true) {
                                let violation_sse = this
                                    .converter
                                    .as_mut()
                                    .map(|c| c.emit_policy_violation(&hit.reason))
                                    .unwrap_or_else(|| {
                                        render_streaming_policy_violation_sse(
                                            this.inbound_protocol,
                                            &this.response_id,
                                            &this.upstream_model,
                                            &this.trace_id,
                                            &hit.reason,
                                        )
                                    });
                                this.output_blocked = true;
                                this.record_outbound_chunk(&violation_sse);
                                this.pending_chunks.push_back(violation_sse);
                                break;
                            }
                            this.record_outbound_chunk(&tail);
                            this.pending_chunks.push_back(tail);
                        }
                    } else if let Some(hit) = this.guard.inspect_chunk(&[], true) {
                        let violation_sse = render_streaming_policy_violation_sse(
                            this.inbound_protocol,
                            &this.response_id,
                            &this.upstream_model,
                            &this.trace_id,
                            &hit.reason,
                        );
                        this.output_blocked = true;
                        this.record_outbound_chunk(&violation_sse);
                        this.pending_chunks.push_back(violation_sse);
                    }
                    if let Some(first) = this.pending_chunks.pop_front() {
                        return Poll::Ready(Some(Ok(first)));
                    }
                    this.finalize_and_emit(false);
                    return Poll::Ready(None);
                }
            }
        }
    }
}

/// Resolve final upstream URL without double-appending `/v1` or protocol endpoint suffix.
pub fn resolve_upstream_url(
    member: &BindingMember,
    conv_mode: ConversionMode,
    legacy_subpath: Option<&str>,
    raw_query: &str,
) -> Result<Url, String> {
    let base = member.runtime_endpoint.trim().trim_end_matches('/');
    let target_suffix = match conv_mode {
        ConversionMode::CrossProtocolResponsesToChat => "/chat/completions",
        ConversionMode::SameProtocolPassthrough => match member.protocol {
            LlmProtocol::OpenAiChatCompletions => {
                if let Some(sub) = legacy_subpath.filter(|s| !s.is_empty()) {
                    sub
                } else {
                    "/chat/completions"
                }
            }
            LlmProtocol::OpenAiResponses => "/responses",
            LlmProtocol::AnthropicMessages => "/messages",
        },
        ConversionMode::Unsupported => "/chat/completions",
    };

    let full = if base.ends_with(target_suffix) {
        base.to_string()
    } else {
        format!("{base}{target_suffix}")
    };

    let mut url = Url::parse(&full).map_err(|e| format!("invalid runtime_endpoint `{full}`: {e}"))?;
    if !raw_query.is_empty() {
        url.set_query(Some(raw_query));
    }
    Ok(url)
}

fn build_request_estimator(body_json: &serde_json::Value, uses_vision: bool) -> UsageEstimator {
    let mut est = UsageEstimator::new();
    if uses_vision {
        est.mark_multimodal();
    }
    if let Some(instr) = body_json.get("instructions").and_then(|v| v.as_str()) {
        est.observe_input_text(instr);
    }
    if let Some(messages) = body_json.get("messages").and_then(|v| v.as_array()) {
        for msg in messages {
            if let Some(s) = msg.get("content").and_then(|v| v.as_str()) {
                est.observe_input_text(s);
            } else if let Some(parts) = msg.get("content").and_then(|v| v.as_array()) {
                for part in parts {
                    if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
                        est.observe_input_text(t);
                    }
                }
            }
        }
    }
    if let Some(s) = body_json.get("input").and_then(|v| v.as_str()) {
        est.observe_input_text(s);
    }
    est
}

fn observe_non_stream_chat_output_text(val: &serde_json::Value, est: &mut UsageEstimator) {
    if let Some(choices) = val.get("choices").and_then(|v| v.as_array()) {
        for c in choices {
            if let Some(msg) = c.get("message") {
                for field in ["content", "reasoning_content", "reasoning"] {
                    if let Some(t) = msg.get(field).and_then(|v| v.as_str()) {
                        est.observe_output_text(t);
                    }
                }
            }
        }
    }
}

async fn read_bounded_body(
    mut stream: BoxByteStream,
    budget: &BodyBudget,
) -> Result<Bytes, GatewayErrorEnvelope> {
    let mut permit = budget.acquire_read_slot().await?;
    let mut buf = Vec::new();
    let deadline = tokio::time::Instant::now() + budget.read_timeout();

    loop {
        let next = tokio::time::timeout_at(deadline, stream.next())
            .await
            .map_err(|_| {
                GatewayErrorEnvelope::new(
                    GatewayErrorCode::RequestTimeout,
                    "timed out reading client request body",
                )
            })?;
        match next {
            Some(Ok(chunk)) => {
                permit.reserve_more(chunk.len())?;
                buf.extend_from_slice(&chunk);
            }
            Some(Err(err)) => {
                return Err(GatewayErrorEnvelope::new(
                    GatewayErrorCode::InvalidRequest,
                    format!("error reading client request body: {err}"),
                ));
            }
            None => return Ok(Bytes::from(buf)),
        }
    }
}

async fn collect_stream_bounded(mut stream: BoxByteStream, max_bytes: usize) -> Bytes {
    let mut out = Vec::new();
    while let Some(item) = stream.next().await {
        if let Ok(chunk) = item {
            if out.len() >= max_bytes {
                break;
            }
            let take = (max_bytes - out.len()).min(chunk.len());
            out.extend_from_slice(&chunk[..take]);
        } else {
            break;
        }
    }
    Bytes::from(out)
}

fn attach_trace_headers(headers: &mut HeaderMap, hai_trace_id: &str, request_id: Option<&str>) {
    if let Ok(v) = HeaderValue::from_str(hai_trace_id) {
        headers.insert(HeaderName::from_static(HDR_TRACE_ID), v);
    }
    if let Some(rid) = request_id {
        if let Ok(v) = HeaderValue::from_str(rid) {
            headers.insert(HeaderName::from_static(HDR_REQUEST_ID), v);
        }
    }
}

fn build_json_ok_response(
    status: u16,
    body: Bytes,
    hai_trace_id: &str,
    request_id: Option<&str>,
) -> GatewayResponse {
    let mut headers = HeaderMap::new();
    headers.insert(
        HeaderName::from_static("content-type"),
        HeaderValue::from_static("application/json"),
    );
    attach_trace_headers(&mut headers, hai_trace_id, request_id);
    GatewayResponse {
        status,
        headers,
        body: GatewayResponseBody::Full(body),
    }
}

fn build_json_error_response(
    inbound_protocol: LlmProtocol,
    env: &GatewayErrorEnvelope,
    hai_trace_id: &str,
    request_id: Option<&str>,
) -> GatewayResponse {
    let mut headers = HeaderMap::new();
    headers.insert(
        HeaderName::from_static("content-type"),
        HeaderValue::from_static("application/json"),
    );
    if let Some(ra) = env.retry_after_secs {
        if let Ok(v) = HeaderValue::from_str(&ra.to_string()) {
            headers.insert(HeaderName::from_static("retry-after"), v);
        }
    }
    attach_trace_headers(&mut headers, hai_trace_id, request_id);
    GatewayResponse {
        status: env.code.http_status(),
        headers,
        body: GatewayResponseBody::Full(render_error_response_json(inbound_protocol, env)),
    }
}

fn map_auth_error_response(
    err: AuthBindingError,
    inbound_protocol: LlmProtocol,
    hai_trace_id: &str,
    request_id: Option<&str>,
) -> GatewayResponse {
    let env = match err {
        AuthBindingError::Unauthorized(m) => {
            GatewayErrorEnvelope::new(GatewayErrorCode::Unauthorized, m)
        }
        AuthBindingError::Forbidden(m) => GatewayErrorEnvelope::new(GatewayErrorCode::Forbidden, m),
        AuthBindingError::NotFound(m) => {
            GatewayErrorEnvelope::new(GatewayErrorCode::InvalidRequest, m)
        }
        AuthBindingError::BackendUnavailable(m) => {
            GatewayErrorEnvelope::new(GatewayErrorCode::ModelBackendUnavailable, m)
        }
    }
    .with_trace_id(hai_trace_id);
    build_json_error_response(inbound_protocol, &env, hai_trace_id, request_id)
}

fn build_routing_snapshot(
    binding: &ModelAssetBindingV2,
    selected: Option<&BindingMember>,
    selected_endpoint: Option<&str>,
    has_conversion: bool,
    attempts: Vec<AttemptRecord>,
) -> RoutingSnapshotRecord {
    RoutingSnapshotRecord {
        asset_id: binding.asset_id.clone(),
        asset_version: binding.resolved_asset_version.clone(),
        routing_strategy: format!("{:?}", binding.routing_policy.strategy).to_ascii_lowercase(),
        selected_member_id: selected.map(|m| m.member_id.clone()),
        selected_provider: selected.map(|m| m.provider.clone()),
        selected_endpoint: selected_endpoint.map(str::to_string),
        has_format_conversion: has_conversion,
        attempts,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_audit_master(
    audit_id: Uuid,
    config: &PipelineConfig,
    edge_ctx: &TrustedEdgeContext,
    auth_rec: Option<&ApiKeyAuthRecord>,
    binding: Option<&ModelAssetBindingV2>,
    selected: Option<&BindingMember>,
    upstream_endpoint: Option<&str>,
    inbound_protocol: LlmProtocol,
    upstream_protocol: Option<LlmProtocol>,
    has_format_conversion: bool,
    is_streaming: bool,
    requested_model: Option<&str>,
    outcome: AuditOutcome,
    status_code: Option<u16>,
    failure_stage: Option<String>,
    intercept_layer: Option<InterceptLayer>,
    error_code: Option<String>,
    provider_called: bool,
    provider_response_received: bool,
    client_committed: bool,
    response_complete: bool,
    protocol_complete: Option<bool>,
    output_blocked: bool,
    unknown_outcome_retried: bool,
    queue_wait_ms: u64,
    first_byte_ms: Option<u64>,
    duration_ms: u64,
    attempts: &[AttemptRecord],
    started_at: chrono::DateTime<Utc>,
    completed_at: chrono::DateTime<Utc>,
) -> AuditMasterRecord {
    let caller_own_paths = auth_rec
        .map(|a| a.own_paths.clone())
        .filter(|s| !s.is_empty());
    let scope_status = if caller_own_paths.is_some() {
        ScopeStatus::Resolved
    } else {
        ScopeStatus::Unknown
    };
    let attempt_count = attempts.len() as u32;
    let retry_count = attempt_count.saturating_sub(1);
    let has_fallback = if attempt_count > 1 {
        Some(true)
    } else if attempt_count == 1 {
        Some(false)
    } else {
        None
    };

    AuditMasterRecord {
        audit_id,
        schema_version: AUDIT_SCHEMA_VERSION,
        gateway_instance_id: config.gateway_instance_id.clone(),
        envelope_sha256: String::new(),
        hai_trace_id: edge_ctx.hai_trace_id.clone(),
        trace_id: edge_ctx.traceparent.clone(),
        request_id: edge_ctx.request_id.clone(),
        session_id: edge_ctx.correlation.session_id.clone(),
        turn_id: edge_ctx.correlation.turn_id.clone(),
        run_id: edge_ctx.correlation.run_id.clone(),
        parent_run_id: edge_ctx.correlation.parent_run_id.clone(),
        item_id: edge_ctx.correlation.item_id.clone(),
        operation: edge_ctx.correlation.operation.clone(),
        priority_lane: Some(edge_ctx.correlation.effective_priority_lane),
        caller_own_paths,
        asset_own_paths: binding.map(|b| b.own_paths.clone()),
        scope_status,
        app_id: auth_rec.and_then(|a| a.app_id.clone()),
        caller_owner_id: auth_rec.and_then(|a| a.owner.clone()),
        api_key_id: auth_rec
            .map(|a| a.api_key_id.clone())
            .filter(|s| !s.is_empty()),
        asset_id: binding.map(|b| b.asset_id.clone()),
        asset_version: binding.map(|b| b.resolved_asset_version.clone()),
        selected_member_id: selected.map(|m| m.member_id.clone()),
        model: requested_model.map(str::to_string),
        upstream_model: selected.map(|m| m.upstream_model_id.clone()),
        runtime_endpoint: selected.map(|m| m.runtime_endpoint.clone()),
        upstream_endpoint: upstream_endpoint.map(str::to_string),
        inbound_protocol: Some(inbound_protocol),
        upstream_protocol,
        has_format_conversion,
        is_streaming,
        execution_mode: "sync".to_string(),
        route_name: Some(edge_ctx.route_name.clone()),
        outcome,
        status_code,
        failure_stage,
        intercept_layer,
        error_code,
        provider_called,
        provider_response_received,
        client_committed,
        response_complete,
        protocol_complete,
        output_blocked,
        unknown_outcome_retried,
        usage_state: UsageState::Unknown,
        usage_source: UsageSource::Unknown,
        prompt_tokens: None,
        completion_tokens: None,
        total_tokens: None,
        cache_read_tokens: None,
        cache_write_tokens: None,
        reasoning_tokens: None,
        queue_wait_ms: Some(queue_wait_ms),
        cold_start_wait_ms: Some(0),
        first_byte_ms,
        duration_ms: Some(duration_ms),
        attempt_count,
        retry_count,
        has_fallback,
        started_at,
        completed_at,
        expires_at: LlmAuditEnvelope::default_expiry(completed_at, config.audit_retention_days),
    }
}
