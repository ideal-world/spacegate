//! Contract 2: Three-category + queue-status entry classification, bounded body budget,
//! client API key extraction, and strict upstream header sanitization.

use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use std::time::Duration;

use hai_llm_protocol::{GatewayErrorCode, GatewayErrorEnvelope, LlmProtocol};
use http::{HeaderMap, HeaderName, HeaderValue, Method};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::trust::{HDR_TRACEPARENT, HDR_TRACE_ID};

pub const DEFAULT_MAX_REQUEST_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
pub const DEFAULT_MAX_TOTAL_BUFFER_BYTES: usize = 64 * 1024 * 1024; // 64 MiB
pub const DEFAULT_MAX_CONCURRENT_READS: usize = 16;
pub const DEFAULT_BODY_READ_TIMEOUT_MS: u64 = 15_000;

/// Strict asset ID validation for unified entry JSON `model` field (`[A-Za-z0-9_-]{1,128}`).
pub fn is_valid_logical_asset_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EntryRoute {
    /// `GET /api/v1/model/models` — no body read, no asset lease.
    ModelCatalog,
    /// `POST /api/v1/model/chat/completions` — asset_id comes from body `model`.
    UnifiedChat,
    /// `POST /api/v1/model/responses` — asset_id comes from body `model` (enabled in M1.5).
    UnifiedResponses,
    /// `GET /api/v1/model/{hubAssetId}/queue/status` — explicit queue status route so it never
    /// falls into legacy inference or pollutes model audits.
    QueueStatus { asset_id: String },
    /// Legacy single-asset route `/api/v1/model/{hubAssetId}[/{subpath...}]`.
    /// Authoritative `asset_id` is ALWAYS `{hubAssetId}` regardless of body `model`.
    LegacyModel {
        asset_id: String,
        subpath: String,
        inbound_protocol: LlmProtocol,
    },
}

const RESERVED_SINGLE_SEGMENTS: &[&str] = &[
    "messages",
    "embeddings",
    "completions",
    "files",
    "batches",
    "realtime",
];

const RESERVED_PREFIX_SEGMENTS: &[&str] = &["images", "audio", "models"];

/// Classify any `/api/v1/model...` request strictly according to `Hai-Gateway-M1契约冻结规范.md §2.1`.
pub fn classify_entry_path(
    method: &Method,
    raw_path: &str,
    enable_responses_api: bool,
) -> Result<EntryRoute, GatewayErrorEnvelope> {
    let path = raw_path.split('?').next().unwrap_or(raw_path);
    let trimmed = path.trim_end_matches('/');

    let Some(rest) = trimmed.strip_prefix("/api/v1/model") else {
        return Err(GatewayErrorEnvelope::new(
            GatewayErrorCode::InvalidRequest,
            "path must start with /api/v1/model",
        ));
    };

    let rel = rest.trim_start_matches('/');
    if rel.is_empty() {
        return Err(GatewayErrorEnvelope::new(
            GatewayErrorCode::InvalidRequest,
            "missing model asset id or standard endpoint path",
        ));
    }

    // 1. Model catalog: GET /api/v1/model/models
    if rel == "models" {
        if *method != Method::GET {
            return Err(GatewayErrorEnvelope::new(
                GatewayErrorCode::InvalidRequest,
                "GET is required for /api/v1/model/models",
            ));
        }
        return Ok(EntryRoute::ModelCatalog);
    }

    // 2. Unified Chat Completions: POST /api/v1/model/chat/completions
    if rel == "chat/completions" {
        if *method != Method::POST {
            return Err(GatewayErrorEnvelope::new(
                GatewayErrorCode::InvalidRequest,
                "POST is required for /api/v1/model/chat/completions",
            ));
        }
        return Ok(EntryRoute::UnifiedChat);
    }

    // 3. Unified Responses: POST /api/v1/model/responses
    if rel == "responses" {
        if !enable_responses_api {
            return Err(GatewayErrorEnvelope::new(
                GatewayErrorCode::ProtocolCapabilityUnsupported,
                "openai_responses endpoint is disabled in M1a mode; enable M1.5 responses support",
            ));
        }
        if *method != Method::POST {
            return Err(GatewayErrorEnvelope::new(
                GatewayErrorCode::InvalidRequest,
                "POST is required for /api/v1/model/responses",
            ));
        }
        return Ok(EntryRoute::UnifiedResponses);
    }

    let mut segments = rel.split('/');
    let first = segments.next().unwrap_or_default();
    let tail: Vec<&str> = segments.collect();

    // 4. Reserved standard paths must NEVER fall into LegacyModel!
    if first == "chat"
        || RESERVED_SINGLE_SEGMENTS.contains(&first)
        || (RESERVED_PREFIX_SEGMENTS.contains(&first) && !tail.is_empty())
    {
        return Err(GatewayErrorEnvelope::new(
            GatewayErrorCode::ProtocolCapabilityUnsupported,
            format!("standard model path `/api/v1/model/{rel}` is reserved and unsupported in this release"),
        ));
    }

    // 5. Legacy /queue/status query: GET /api/v1/model/{hubAssetId}/queue/status
    if tail == ["queue", "status"] {
        if *method != Method::GET {
            return Err(GatewayErrorEnvelope::new(
                GatewayErrorCode::InvalidRequest,
                "GET is required for /queue/status",
            ));
        }
        return Ok(EntryRoute::QueueStatus {
            asset_id: first.to_string(),
        });
    }

    // 6. Legacy single-asset route: /api/v1/model/{hubAssetId}[/{subpath...}]
    let subpath = if tail.is_empty() {
        String::new()
    } else {
        format!("/{}", tail.join("/"))
    };

    let inbound_protocol = if subpath == "/responses" || subpath.ends_with("/responses") {
        if !enable_responses_api {
            return Err(GatewayErrorEnvelope::new(
                GatewayErrorCode::ProtocolCapabilityUnsupported,
                "openai_responses subpath is disabled in M1a mode",
            ));
        }
        LlmProtocol::OpenAiResponses
    } else if subpath == "/messages" || subpath.ends_with("/messages") {
        return Err(GatewayErrorEnvelope::new(
            GatewayErrorCode::ProtocolCapabilityUnsupported,
            "anthropic_messages is not enabled until M2",
        ));
    } else {
        LlmProtocol::OpenAiChatCompletions
    };

    Ok(EntryRoute::LegacyModel {
        asset_id: first.to_string(),
        subpath,
        inbound_protocol,
    })
}

/// Extract client API Key from `Hai-Api-Key`, `Authorization: Bearer ...`, or `x-api-key`.
pub fn extract_client_api_key(headers: &HeaderMap) -> Option<String> {
    if let Some(v) = headers.get("hai-api-key").and_then(|h| h.to_str().ok()) {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Some(v) = headers.get("authorization").and_then(|h| h.to_str().ok()) {
        let trimmed = v.trim();
        if let Some(token) = trimmed
            .strip_prefix("Bearer ")
            .or_else(|| trimmed.strip_prefix("bearer "))
        {
            let token = token.trim();
            if !token.is_empty() {
                return Some(token.to_string());
            }
        }
    }
    if let Some(v) = headers.get("x-api-key").and_then(|h| h.to_str().ok()) {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

/// Headers stripped unconditionally before forwarding any request to upstream LLM providers.
const STRIPPED_UPSTREAM_HEADERS: &[&str] = &[
    "hai-api-key",
    "authorization",
    "x-api-key",
    "hai-owner",
    "hai-runtime-model-id",
    "hai-asset-version",
    "hai-mac-addr",
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "upgrade",
];

/// Build sanitized upstream headers: strips all client credentials, hop-by-hop headers,
/// and all `x-hai-*` headers, then re-attaches ONLY canonical `X-Hai-Trace-Id` and `traceparent`.
pub fn sanitize_upstream_headers(
    inbound: &HeaderMap,
    hai_trace_id: &str,
    traceparent: Option<&str>,
) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (name, value) in inbound {
        let lower = name.as_str().to_ascii_lowercase();
        if lower.starts_with("x-hai-") || STRIPPED_UPSTREAM_HEADERS.contains(&lower.as_str()) {
            continue;
        }
        out.append(name.clone(), value.clone());
    }
    if let Ok(v) = HeaderValue::from_str(hai_trace_id) {
        out.insert(HeaderName::from_static(HDR_TRACE_ID), v);
    }
    if let Some(tp) = traceparent {
        if let Ok(v) = HeaderValue::from_str(tp) {
            out.insert(HeaderName::from_static(HDR_TRACEPARENT), v);
        }
    }
    out
}

/// Bounded body budget enforcing per-request max bytes (16 MiB), instance total memory budget (64 MiB),
/// concurrent body reads (16), and read timeout (15s).
#[derive(Clone)]
pub struct BodyBudget {
    max_request_bytes: usize,
    max_total_bytes: usize,
    read_timeout: Duration,
    used_bytes: Arc<AtomicUsize>,
    concurrency: Arc<Semaphore>,
}

impl Default for BodyBudget {
    fn default() -> Self {
        Self::new(
            DEFAULT_MAX_REQUEST_BYTES,
            DEFAULT_MAX_TOTAL_BUFFER_BYTES,
            DEFAULT_MAX_CONCURRENT_READS,
            Duration::from_millis(DEFAULT_BODY_READ_TIMEOUT_MS),
        )
    }
}

impl BodyBudget {
    pub fn new(
        max_request_bytes: usize,
        max_total_bytes: usize,
        max_concurrent_reads: usize,
        read_timeout: Duration,
    ) -> Self {
        Self {
            max_request_bytes,
            max_total_bytes,
            read_timeout,
            used_bytes: Arc::new(AtomicUsize::new(0)),
            concurrency: Arc::new(Semaphore::new(max_concurrent_reads.max(1))),
        }
    }

    pub fn max_request_bytes(&self) -> usize {
        self.max_request_bytes
    }

    pub fn read_timeout(&self) -> Duration {
        self.read_timeout
    }

    pub async fn acquire_read_slot(&self) -> Result<BodyReadPermit, GatewayErrorEnvelope> {
        let permit = tokio::time::timeout(self.read_timeout, self.concurrency.clone().acquire_owned())
            .await
            .map_err(|_| {
                GatewayErrorEnvelope::new(
                    GatewayErrorCode::RequestTimeout,
                    "timed out waiting for request body read slot",
                )
            })?
            .map_err(|_| {
                GatewayErrorEnvelope::new(
                    GatewayErrorCode::ModelBackendUnavailable,
                    "body budget pool closed",
                )
            })?;
        Ok(BodyReadPermit {
            used_bytes: self.used_bytes.clone(),
            max_request_bytes: self.max_request_bytes,
            max_total_bytes: self.max_total_bytes,
            reserved: 0,
            _permit: permit,
        })
    }
}

pub struct BodyReadPermit {
    used_bytes: Arc<AtomicUsize>,
    max_request_bytes: usize,
    max_total_bytes: usize,
    reserved: usize,
    _permit: OwnedSemaphorePermit,
}

impl BodyReadPermit {
    pub fn reserve_more(&mut self, additional: usize) -> Result<(), GatewayErrorEnvelope> {
        let next_req = self.reserved.saturating_add(additional);
        if next_req > self.max_request_bytes {
            return Err(GatewayErrorEnvelope::new(
                GatewayErrorCode::PayloadTooLarge,
                format!(
                    "request body exceeds limit of {} bytes",
                    self.max_request_bytes
                ),
            ));
        }

        loop {
            let cur = self.used_bytes.load(Ordering::Acquire);
            let next_total = cur.saturating_add(additional);
            if next_total > self.max_total_bytes {
                return Err(GatewayErrorEnvelope::new(
                    GatewayErrorCode::ModelGroupOverloaded,
                    "gateway instance request body memory budget exhausted",
                )
                .with_retry_after(2));
            }
            if self
                .used_bytes
                .compare_exchange(cur, next_total, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                self.reserved = next_req;
                return Ok(());
            }
        }
    }
}

impl Drop for BodyReadPermit {
    fn drop(&mut self) {
        if self.reserved > 0 {
            self.used_bytes.fetch_sub(self.reserved, Ordering::AcqRel);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_all_entry_categories_and_blocks_reserved_paths() {
        assert_eq!(
            classify_entry_path(&Method::GET, "/api/v1/model/models/", false).unwrap(),
            EntryRoute::ModelCatalog
        );
        assert_eq!(
            classify_entry_path(&Method::POST, "/api/v1/model/chat/completions", false).unwrap(),
            EntryRoute::UnifiedChat
        );
        // M1a rejects /responses; M1.5 allows it
        assert_eq!(
            classify_entry_path(&Method::POST, "/api/v1/model/responses", false)
                .unwrap_err()
                .code,
            GatewayErrorCode::ProtocolCapabilityUnsupported
        );
        assert_eq!(
            classify_entry_path(&Method::POST, "/api/v1/model/responses", true).unwrap(),
            EntryRoute::UnifiedResponses
        );
        // Reserved standard paths never fall through to LegacyModel
        for reserved in [
            "/api/v1/model/messages",
            "/api/v1/model/embeddings",
            "/api/v1/model/images/generations",
            "/api/v1/model/audio/transcriptions",
            "/api/v1/model/models/foo",
        ] {
            assert_eq!(
                classify_entry_path(&Method::POST, reserved, true)
                    .unwrap_err()
                    .code,
                GatewayErrorCode::ProtocolCapabilityUnsupported,
                "failed for {reserved}"
            );
        }
        // Queue status explicitly classified
        assert_eq!(
            classify_entry_path(&Method::GET, "/api/v1/model/asset-42/queue/status", false).unwrap(),
            EntryRoute::QueueStatus {
                asset_id: "asset-42".into()
            }
        );
        // Legacy single-asset route
        assert_eq!(
            classify_entry_path(&Method::POST, "/api/v1/model/A4fisBz/chat/completions", false).unwrap(),
            EntryRoute::LegacyModel {
                asset_id: "A4fisBz".into(),
                subpath: "/chat/completions".into(),
                inbound_protocol: LlmProtocol::OpenAiChatCompletions,
            }
        );
    }

    #[test]
    fn upstream_header_sanitizer_strips_credentials_and_internal_headers() {
        let mut h = HeaderMap::new();
        h.insert("content-type", HeaderValue::from_static("application/json"));
        h.insert("hai-api-key", HeaderValue::from_static("secret-client-key"));
        h.insert("authorization", HeaderValue::from_static("Bearer client-token"));
        h.insert("x-api-key", HeaderValue::from_static("anthropic-client-key"));
        h.insert("x-hai-internal-auth", HeaderValue::from_static("v1=abc"));
        h.insert("x-hai-session-id", HeaderValue::from_static("sess-1"));
        h.insert("x-hai-priority-lane", HeaderValue::from_static("P0"));

        let out = sanitize_upstream_headers(&h, "trace-xyz", Some("00-abc-def-01"));
        assert!(out.get("hai-api-key").is_none());
        assert!(out.get("authorization").is_none());
        assert!(out.get("x-api-key").is_none());
        assert!(out.get("x-hai-internal-auth").is_none());
        assert!(out.get("x-hai-session-id").is_none());
        assert!(out.get("x-hai-priority-lane").is_none());
        assert_eq!(out.get("content-type").unwrap(), "application/json");
        assert_eq!(out.get("x-hai-trace-id").unwrap(), "trace-xyz");
        assert_eq!(out.get("traceparent").unwrap(), "00-abc-def-01");
    }
}
