//! Contract 5a: Immutable `LlmAuditEnvelope` aligned 1:1 with the 3 Hub PG thin tables
//! (`audit.llm_request_audits`, `audit.llm_request_routing_snapshots`, `audit.llm_request_audit_http`),
//! deterministic gzip (`mtime = 0`), canonical `envelope_sha256`, and S3/OBS `body_ref` ownership rules.

use std::collections::BTreeMap;
use std::io::Write;

use chrono::{DateTime, Datelike, Duration, Utc};
use flate2::{Compression, GzBuilder};
use hai_llm_protocol::{LlmProtocol, TokenUsage, UsageSource};
use hai_quota_core::PriorityLane;
use http::HeaderMap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::retry::{AttemptRecord, AuditOutcome};

pub const AUDIT_SCHEMA_VERSION: u16 = 1;
pub const DEFAULT_MAX_CAPTURED_BODY_BYTES: usize = 4 * 1024 * 1024; // 4 MiB default capture cap
pub const MAX_VALIDATED_GZIP_BYTES: usize = 65 * 1024 * 1024; // 65 MiB Aether hard cap

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScopeStatus {
    Resolved,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InterceptLayer {
    SpacegateEdge,
    Hub,
    Gateway,
    Provider,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageState {
    Known,
    Partial,
    Unknown,
    NotApplicable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptureState {
    Complete,
    Partial,
    Omitted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PayloadState {
    Available,
    Omitted,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BodyStorageBackend {
    S3Object,
    DedicatedAuditPg,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BodyDirectionManifest {
    pub capture_state: CaptureState,
    pub capture_reason: Option<String>,
    pub payload_state: PayloadState,
    pub content_type: Option<String>,
    pub observed_bytes: u64,
    pub captured_bytes: u64,
    pub length_complete: bool,
    pub payload_bytes: u64,
    pub gzip_bytes: u64,
    pub payload_sha256: Option<String>,
    pub redacted: bool,
    pub body_ref: Option<String>,
}

impl BodyDirectionManifest {
    pub fn omitted(reason: &str, observed_bytes: u64, content_type: Option<String>) -> Self {
        Self {
            capture_state: CaptureState::Omitted,
            capture_reason: Some(reason.to_string()),
            payload_state: PayloadState::Omitted,
            content_type,
            observed_bytes,
            captured_bytes: 0,
            length_complete: true,
            payload_bytes: 0,
            gzip_bytes: 0,
            payload_sha256: None,
            redacted: false,
            body_ref: None,
        }
    }
}

/// Captured gzip body ready for external S3/OBS upload (never written to Hub business PG).
#[derive(Debug, Clone)]
pub struct CapturedGzipBlob {
    pub body_ref: String,
    pub payload_sha256: String,
    pub payload_bytes: u64,
    pub gzip_bytes: Vec<u8>,
}

/// Build an audit-scoped S3/OBS object key: `audit-bodies/{yyyy}/{mm}/{dd}/{audit_id}/{short_hash}.gz`.
pub fn build_body_ref(started_at: DateTime<Utc>, audit_id: Uuid, sha256_hex: &str) -> String {
    format!(
        "audit-bodies/{:04}/{:02}/{:02}/{}/{}.gz",
        started_at.year(),
        started_at.month(),
        started_at.day(),
        audit_id,
        &sha256_hex[..sha256_hex.len().min(32)]
    )
}

/// Verify that `body_ref` strictly belongs to `audit_id` (prevents cross-audit / cross-tenant read).
pub fn validate_body_ref_ownership(audit_id: Uuid, body_ref: &str) -> bool {
    if body_ref.contains("..") || !body_ref.starts_with("audit-bodies/") || !body_ref.ends_with(".gz") {
        return false;
    }
    let parts: Vec<&str> = body_ref.split('/').collect();
    // audit-bodies / yyyy / mm / dd / audit_id / file.gz
    parts.len() == 6 && parts[4] == audit_id.to_string()
}

/// Deterministic gzip compression with fixed `mtime = 0` so identical redacted payloads
/// produce byte-identical compressed blobs and reproducible hashes.
pub fn compress_deterministic_gzip(raw: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut encoder = GzBuilder::new()
        .mtime(0)
        .write(Vec::new(), Compression::default());
    encoder.write_all(raw)?;
    encoder.finish()
}

/// Redact sensitive headers before storing into `audit.llm_request_audit_http`.
pub fn redact_headers(headers: &HeaderMap) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for (name, val) in headers {
        let lower = name.as_str().to_ascii_lowercase();
        let redacted = matches!(
            lower.as_str(),
            "authorization"
                | "hai-api-key"
                | "x-api-key"
                | "cookie"
                | "set-cookie"
                | "proxy-authorization"
                | "x-hai-internal-auth"
        ) || lower.contains("secret")
            || lower.contains("token")
            || lower.contains("password");
        let v = if redacted {
            "[REDACTED]".to_string()
        } else {
            val.to_str().unwrap_or("[NON_UTF8]").to_string()
        };
        out.insert(lower, v);
    }
    out
}

/// Capture a body direction if enabled, enforcing max capture bytes, deterministic gzip,
/// and intra-audit deduplication when two directions share identical redacted SHA-256.
pub fn capture_body_direction(
    enabled: bool,
    audit_id: Uuid,
    started_at: DateTime<Utc>,
    raw_bytes: &[u8],
    observed_bytes: u64,
    content_type: Option<String>,
    max_capture_bytes: usize,
    existing_blobs: &mut Vec<CapturedGzipBlob>,
) -> BodyDirectionManifest {
    if !enabled {
        return BodyDirectionManifest::omitted("disabled", observed_bytes, content_type);
    }

    let (slice, capture_state, capture_reason, length_complete) =
        if raw_bytes.len() > max_capture_bytes {
            (
                &raw_bytes[..max_capture_bytes],
                CaptureState::Partial,
                Some("max_capture_bytes_truncated".to_string()),
                false,
            )
        } else {
            (raw_bytes, CaptureState::Complete, None, true)
        };

    let sha256_hex = format!("{:x}", Sha256::digest(slice));

    // Reuse existing blob ref ONLY within the same audit_id when final redacted bytes are identical.
    if let Some(existing) = existing_blobs.iter().find(|b| b.payload_sha256 == sha256_hex) {
        return BodyDirectionManifest {
            capture_state,
            capture_reason,
            payload_state: PayloadState::Available,
            content_type,
            observed_bytes,
            captured_bytes: slice.len() as u64,
            length_complete,
            payload_bytes: existing.payload_bytes,
            gzip_bytes: existing.gzip_bytes.len() as u64,
            payload_sha256: Some(sha256_hex),
            redacted: false,
            body_ref: Some(existing.body_ref.clone()),
        };
    }

    match compress_deterministic_gzip(slice) {
        Ok(gz) if gz.len() <= MAX_VALIDATED_GZIP_BYTES => {
            let body_ref = build_body_ref(started_at, audit_id, &sha256_hex);
            let gzip_len = gz.len() as u64;
            existing_blobs.push(CapturedGzipBlob {
                body_ref: body_ref.clone(),
                payload_sha256: sha256_hex.clone(),
                payload_bytes: slice.len() as u64,
                gzip_bytes: gz,
            });
            BodyDirectionManifest {
                capture_state,
                capture_reason,
                payload_state: PayloadState::Available,
                content_type,
                observed_bytes,
                captured_bytes: slice.len() as u64,
                length_complete,
                payload_bytes: slice.len() as u64,
                gzip_bytes: gzip_len,
                payload_sha256: Some(sha256_hex),
                redacted: false,
                body_ref: Some(body_ref),
            }
        }
        _ => BodyDirectionManifest::omitted("compress_failed_or_too_large", observed_bytes, content_type),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditMasterRecord {
    pub audit_id: Uuid,
    pub schema_version: u16,
    pub gateway_instance_id: String,
    /// Canonical SHA-256 of this envelope (excluding `envelope_sha256` itself).
    pub envelope_sha256: String,

    pub hai_trace_id: String,
    pub trace_id: Option<String>,
    pub request_id: Option<String>,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    pub run_id: Option<String>,
    pub parent_run_id: Option<String>,
    pub item_id: Option<String>,
    pub operation: Option<String>,
    pub priority_lane: Option<PriorityLane>,

    pub caller_own_paths: Option<String>,
    pub asset_own_paths: Option<String>,
    pub scope_status: ScopeStatus,
    pub app_id: Option<String>,
    pub caller_owner_id: Option<String>,
    pub api_key_id: Option<String>,
    pub asset_id: Option<String>,
    pub asset_version: Option<String>,

    pub selected_member_id: Option<String>,
    pub model: Option<String>,
    pub upstream_model: Option<String>,
    pub runtime_endpoint: Option<String>,
    pub upstream_endpoint: Option<String>,
    pub inbound_protocol: Option<LlmProtocol>,
    pub upstream_protocol: Option<LlmProtocol>,
    pub has_format_conversion: bool,
    pub is_streaming: bool,
    pub execution_mode: String,
    pub route_name: Option<String>,

    pub outcome: AuditOutcome,
    pub status_code: Option<u16>,
    pub failure_stage: Option<String>,
    pub intercept_layer: Option<InterceptLayer>,
    pub error_code: Option<String>,
    pub provider_called: bool,
    pub provider_response_received: bool,
    pub client_committed: bool,
    pub response_complete: bool,
    pub protocol_complete: Option<bool>,
    pub output_blocked: bool,
    pub unknown_outcome_retried: bool,

    pub usage_state: UsageState,
    pub usage_source: UsageSource,
    pub prompt_tokens: Option<u64>,
    pub completion_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
    pub cache_write_tokens: Option<u64>,
    pub reasoning_tokens: Option<u64>,

    pub queue_wait_ms: Option<u64>,
    pub cold_start_wait_ms: Option<u64>,
    pub first_byte_ms: Option<u64>,
    pub duration_ms: Option<u64>,
    pub attempt_count: u32,
    pub retry_count: u32,
    pub has_fallback: Option<bool>,

    pub started_at: DateTime<Utc>,
    pub completed_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

impl AuditMasterRecord {
    pub fn apply_usage(&mut self, usage: Option<&TokenUsage>, source: UsageSource) {
        self.usage_source = source;
        if let Some(u) = usage {
            self.prompt_tokens = u.prompt_tokens;
            self.completion_tokens = u.completion_tokens;
            self.total_tokens = u.total_tokens;
            self.cache_read_tokens = u.cache_hit_tokens;
            self.cache_write_tokens = u.cache_write_tokens;
            self.reasoning_tokens = u.reasoning_tokens;
            self.usage_state = if u.prompt_tokens.is_some() && u.completion_tokens.is_some() {
                UsageState::Known
            } else if u.has_core_counts() {
                UsageState::Partial
            } else {
                UsageState::Unknown
            };
        } else {
            self.usage_state = match source {
                UsageSource::NotApplicable => UsageState::NotApplicable,
                _ => UsageState::Unknown,
            };
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoutingSnapshotRecord {
    pub asset_id: String,
    pub asset_version: String,
    pub routing_strategy: String,
    pub selected_member_id: Option<String>,
    pub selected_provider: Option<String>,
    pub selected_endpoint: Option<String>,
    pub has_format_conversion: bool,
    pub attempts: Vec<AttemptRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HttpAuditRecord {
    pub body_storage_backend: BodyStorageBackend,
    pub body_expires_at: Option<DateTime<Utc>>,
    pub client_request_headers: Option<BTreeMap<String, String>>,
    pub client_response_headers: Option<BTreeMap<String, String>>,
    pub provider_request_headers: Option<BTreeMap<String, String>>,
    pub provider_response_headers: Option<BTreeMap<String, String>>,
    pub client_request: BodyDirectionManifest,
    pub client_response: BodyDirectionManifest,
    pub provider_request: BodyDirectionManifest,
    pub provider_response: BodyDirectionManifest,
}

impl HttpAuditRecord {
    pub fn downgrade_all_bodies_to_metadata_only(&mut self, reason: &str) {
        for m in [
            &mut self.client_request,
            &mut self.client_response,
            &mut self.provider_request,
            &mut self.provider_response,
        ] {
            if m.payload_state == PayloadState::Available {
                m.capture_state = CaptureState::Omitted;
                m.capture_reason = Some(reason.to_string());
                m.payload_state = PayloadState::Omitted;
                m.captured_bytes = 0;
                m.payload_bytes = 0;
                m.gzip_bytes = 0;
                m.payload_sha256 = None;
                m.body_ref = None;
            }
        }
    }

    pub fn has_any_available_body(&self) -> bool {
        self.client_request.payload_state == PayloadState::Available
            || self.client_response.payload_state == PayloadState::Available
            || self.provider_request.payload_state == PayloadState::Available
            || self.provider_response.payload_state == PayloadState::Available
    }
}

/// Immutable terminal audit envelope persisted to local RWO Spool and POSTed to
/// `POST /internal/observability/llm-audits`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmAuditEnvelope {
    pub audit: AuditMasterRecord,
    pub routing_snapshot: Option<RoutingSnapshotRecord>,
    pub http: HttpAuditRecord,
}

impl LlmAuditEnvelope {
    /// Seal the envelope by computing and stamping `audit.envelope_sha256` from fixed-order JSON.
    pub fn seal(mut self) -> Self {
        self.audit.envelope_sha256.clear();
        let digest = compute_canonical_envelope_sha256(&self);
        self.audit.envelope_sha256 = digest;
        self
    }

    pub fn verify_sha256(&self) -> bool {
        let mut copy = self.clone();
        copy.audit.envelope_sha256.clear();
        let expected = compute_canonical_envelope_sha256(&copy);
        expected == self.audit.envelope_sha256
    }

    pub fn default_expiry(completed_at: DateTime<Utc>, retention_days: i64) -> DateTime<Utc> {
        completed_at + Duration::days(retention_days.max(1))
    }
}

/// Recursively sort all JSON object keys lexicographically so canonical digest
/// computation is 100% invariant to struct field order and `serde_json/preserve_order`.
pub fn canonicalize_json_value(v: &serde_json::Value) -> serde_json::Value {
    match v {
        serde_json::Value::Object(map) => {
            let mut entries: Vec<(&String, &serde_json::Value)> = map.iter().collect();
            entries.sort_by(|a, b| a.0.cmp(b.0));
            let mut out = serde_json::Map::with_capacity(entries.len());
            for (k, val) in entries {
                out.insert(k.clone(), canonicalize_json_value(val));
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.iter().map(canonicalize_json_value).collect())
        }
        _ => v.clone(),
    }
}

/// Deterministic canonical SHA-256 over recursively key-sorted JSON
/// (requires `audit.envelope_sha256` to be empty during hashing).
pub fn compute_canonical_envelope_sha256(envelope: &LlmAuditEnvelope) -> String {
    let mut normalized = envelope.clone();
    normalized.audit.envelope_sha256.clear();
    let val = serde_json::to_value(&normalized).expect("audit envelope is always serializable");
    let canon = canonicalize_json_value(&val);
    let bytes = serde_json::to_vec(&canon).expect("canonical audit JSON is always serializable");
    format!("{:x}", Sha256::digest(&bytes))
}

/// Expected ACK body from `POST /internal/observability/llm-audits`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditIngestAck {
    pub committed: bool,
    pub audit_id: Uuid,
    pub envelope_sha256: String,
    #[serde(default)]
    pub discarded_reason: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_gzip_and_body_ref_ownership_and_intra_audit_dedup() {
        let audit_id = Uuid::new_v4();
        let started = Utc::now();
        let mut blobs = Vec::new();
        let payload = br#"{"model":"deepseek","messages":[{"role":"user","content":"hi"}]}"#;

        let m1 = capture_body_direction(
            true,
            audit_id,
            started,
            payload,
            payload.len() as u64,
            Some("application/json".into()),
            DEFAULT_MAX_CAPTURED_BODY_BYTES,
            &mut blobs,
        );
        let m2 = capture_body_direction(
            true,
            audit_id,
            started,
            payload,
            payload.len() as u64,
            Some("application/json".into()),
            DEFAULT_MAX_CAPTURED_BODY_BYTES,
            &mut blobs,
        );

        assert_eq!(blobs.len(), 1, "identical bytes in same audit must deduplicate blob");
        assert_eq!(m1.body_ref, m2.body_ref);
        assert!(validate_body_ref_ownership(audit_id, m1.body_ref.as_deref().unwrap()));
        assert!(!validate_body_ref_ownership(Uuid::new_v4(), m1.body_ref.as_deref().unwrap()));
        assert!(!validate_body_ref_ownership(audit_id, "audit-bodies/2026/12/15/../hack.gz"));

        // Deterministic gzip across calls
        let gz1 = compress_deterministic_gzip(payload).unwrap();
        let gz2 = compress_deterministic_gzip(payload).unwrap();
        assert_eq!(gz1, gz2);
    }
}
