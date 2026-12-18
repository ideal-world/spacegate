//! Contract 1: SpaceGate <-> hai-model-gateway HMAC-SHA256 internal trust,
//! unified `X-Hai-Trace-Id` + `traceparent` observation headers, and 7 business
//! correlation headers with `P0` priority-lane authorization guard.

use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use hai_quota_core::PriorityLane;
use hmac::{Hmac, Mac};
use http::{HeaderMap, HeaderValue, Method};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use tracing::warn;

type HmacSha256 = Hmac<Sha256>;

pub const HDR_INTERNAL_AUTH: &str = "x-hai-internal-auth";
pub const HDR_INTERNAL_KEY_ID: &str = "x-hai-internal-key-id";
pub const HDR_INTERNAL_TS: &str = "x-hai-internal-ts";
pub const HDR_TRACE_ID: &str = "x-hai-trace-id";
pub const HDR_TRACEPARENT: &str = "traceparent";
pub const HDR_REQUEST_ID: &str = "x-request-id";
pub const HDR_CLIENT_IP: &str = "x-hai-client-ip";
pub const HDR_GATEWAY_NAME: &str = "x-hai-gateway-name";
pub const HDR_ROUTE_NAME: &str = "x-hai-route-name";
pub const HDR_ORIGINAL_PATH: &str = "x-hai-original-path";
pub const HDR_TRUSTED_CALLER: &str = "x-hai-trusted-caller";

pub const HDR_SESSION_ID: &str = "x-hai-session-id";
pub const HDR_ROOT_SESSION_ID_COMPAT: &str = "x-hai-root-session-id";
pub const HDR_TURN_ID: &str = "x-hai-turn-id";
pub const HDR_RUN_ID: &str = "x-hai-run-id";
pub const HDR_PARENT_RUN_ID: &str = "x-hai-parent-run-id";
pub const HDR_ITEM_ID: &str = "x-hai-item-id";
pub const HDR_OPERATION: &str = "x-hai-operation";
pub const HDR_PRIORITY_LANE: &str = "x-hai-priority-lane";

/// Controls how `X-Hai-Internal-Ts` clock skew is handled during internal trust verification.
///
/// Private/air-gapped enterprise intranets often lack reliable NTP synchronization across nodes,
/// where strict timestamp enforcement would trigger 100% `403 TimestampSkewed` outages despite
/// valid HMAC-SHA256 authentication.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimestampCheckMode {
    /// Disable clock-skew checks entirely (HMAC signature still enforced).
    Off,
    /// Default for private intranets: log a warning when skew exceeds `max_skew_ms`,
    /// but allow requests with valid HMAC-SHA256 signatures to proceed.
    #[default]
    Warn,
    /// Strictly reject requests with `|now_ms - ts_ms| > max_skew_ms` (requires reliable NTP).
    Enforce,
}

impl TimestampCheckMode {
    pub fn parse_str(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "off" | "disabled" | "none" | "0" => Some(Self::Off),
            "warn" | "log" | "audit" => Some(Self::Warn),
            "enforce" | "strict" | "1" => Some(Self::Enforce),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InternalTrustConfig {
    /// Enforce HMAC signature verification on every request (must be `true` in production).
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Map of `key_id -> shared_secret` supporting dual-active key rotation.
    #[serde(default)]
    pub keys: HashMap<String, String>,
    /// Timestamp clock-skew enforcement policy (`warn` by default to prevent NTP-less intranet outages).
    #[serde(default)]
    pub timestamp_mode: TimestampCheckMode,
    /// Clock-skew threshold in milliseconds (`0` disables skew warnings/enforcement; default 30_000).
    #[serde(default = "default_max_skew_ms")]
    pub max_skew_ms: i64,
}

fn default_true() -> bool {
    true
}

fn default_max_skew_ms() -> i64 {
    30_000
}

impl Default for InternalTrustConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            keys: HashMap::new(),
            timestamp_mode: TimestampCheckMode::Warn,
            max_skew_ms: default_max_skew_ms(),
        }
    }
}

impl InternalTrustConfig {
    /// Returns the non-negative skew threshold in milliseconds (`0` = disabled).
    /// No longer hard-clamped at 120_000ms so operators can configure wider windows when desired.
    pub fn effective_max_skew_ms(&self) -> i64 {
        self.max_skew_ms.max(0)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CorrelationHeaders {
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    pub run_id: Option<String>,
    pub parent_run_id: Option<String>,
    pub item_id: Option<String>,
    pub operation: Option<String>,
    /// Requested priority lane before API-Key `priority_lane:p0` entitlement check.
    pub requested_priority_lane: Option<PriorityLane>,
    /// Effective priority lane after entitlement check (unauthorized `P0` is downgraded to `P1`).
    pub effective_priority_lane: PriorityLane,
    pub priority_lane_downgraded: bool,
}

impl CorrelationHeaders {
    pub fn is_all_empty(&self) -> bool {
        self.session_id.is_none()
            && self.turn_id.is_none()
            && self.run_id.is_none()
            && self.parent_run_id.is_none()
            && self.item_id.is_none()
            && self.operation.is_none()
            && self.requested_priority_lane.is_none()
    }

    /// Enforce `priority_lane:p0` security guardrail: callers without explicit `P0` authorization
    /// are forcefully downgraded to `P1` and flagged for audit alerting.
    pub fn apply_priority_authorization(&mut self, p0_authorized: bool) {
        match self.requested_priority_lane {
            Some(PriorityLane::P0) if !p0_authorized => {
                self.effective_priority_lane = PriorityLane::P1;
                self.priority_lane_downgraded = true;
            }
            Some(lane) => {
                self.effective_priority_lane = lane;
                self.priority_lane_downgraded = false;
            }
            None => {
                self.effective_priority_lane = PriorityLane::P1;
                self.priority_lane_downgraded = false;
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedEdgeContext {
    pub hai_trace_id: String,
    pub traceparent: Option<String>,
    pub request_id: Option<String>,
    pub client_ip: String,
    pub gateway_name: String,
    pub route_name: String,
    pub original_path: String,
    pub trusted_caller: bool,
    pub correlation: CorrelationHeaders,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrustVerifyError {
    MissingHeader(&'static str),
    DuplicateHeader(&'static str),
    InvalidHeaderValue(&'static str),
    UnknownKeyId,
    TimestampSkewed,
    InvalidAuthHeader,
    SignatureMismatch,
    UntrustedCorrelationHeaders,
}

impl std::fmt::Display for TrustVerifyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MissingHeader(h) => write!(f, "missing required internal header `{h}`"),
            Self::DuplicateHeader(h) => write!(f, "duplicate signed header `{h}`"),
            Self::InvalidHeaderValue(h) => write!(f, "invalid characters in header `{h}`"),
            Self::UnknownKeyId => write!(f, "unknown internal signing key_id"),
            Self::TimestampSkewed => write!(f, "internal auth timestamp outside allowed skew window"),
            Self::InvalidAuthHeader => write!(f, "malformed X-Hai-Internal-Auth header"),
            Self::SignatureMismatch => write!(f, "internal HMAC-SHA256 signature mismatch"),
            Self::UntrustedCorrelationHeaders => {
                write!(f, "business correlation headers not permitted when X-Hai-Trusted-Caller=0")
            }
        }
    }
}

impl std::error::Error for TrustVerifyError {}

fn read_single_header<'a>(
    headers: &'a HeaderMap,
    name: &'static str,
    required: bool,
) -> Result<Option<&'a str>, TrustVerifyError> {
    let mut iter = headers.get_all(name).iter();
    let Some(first) = iter.next() else {
        return if required {
            Err(TrustVerifyError::MissingHeader(name))
        } else {
            Ok(None)
        };
    };
    if iter.next().is_some() {
        return Err(TrustVerifyError::DuplicateHeader(name));
    }
    let val = first
        .to_str()
        .map_err(|_| TrustVerifyError::InvalidHeaderValue(name))?;
    if val.contains('\r') || val.contains('\n') {
        return Err(TrustVerifyError::InvalidHeaderValue(name));
    }
    if required && val.is_empty() {
        return Err(TrustVerifyError::MissingHeader(name));
    }
    Ok(if val.is_empty() { None } else { Some(val) })
}

fn validate_ascii_correlation(val: &str, name: &'static str) -> Result<String, TrustVerifyError> {
    if val.is_empty() || val.len() > 128 {
        return Err(TrustVerifyError::InvalidHeaderValue(name));
    }
    if !val
        .bytes()
        .all(|b| b.is_ascii_graphic() || b == b' ')
    {
        return Err(TrustVerifyError::InvalidHeaderValue(name));
    }
    Ok(val.to_string())
}

/// Build the exact 19-line canonical string specified in `Hai-Gateway-M1契约冻结规范.md §1.4`.
#[allow(clippy::too_many_arguments)]
pub fn build_canonical_string(
    method: &Method,
    raw_path_without_query: &str,
    raw_query_or_empty: &str,
    key_id: &str,
    ts: &str,
    hai_trace_id: &str,
    traceparent: &str,
    request_id: &str,
    client_ip: &str,
    gateway_name: &str,
    route_name: &str,
    original_path: &str,
    trusted_caller: &str,
    session_id: &str,
    turn_id: &str,
    run_id: &str,
    parent_run_id: &str,
    item_id: &str,
    operation: &str,
    priority_lane: &str,
) -> String {
    format!(
        "v1\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n",
        method.as_str().to_ascii_uppercase(),
        raw_path_without_query,
        raw_query_or_empty,
        key_id,
        ts,
        hai_trace_id,
        traceparent,
        request_id,
        client_ip,
        gateway_name,
        route_name,
        original_path,
        trusted_caller,
        session_id,
        turn_id,
        run_id,
        parent_run_id,
        item_id,
        operation,
        priority_lane,
    )
}

pub fn compute_hmac_v1(secret: &str, canonical: &str) -> String {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key size");
    mac.update(canonical.as_bytes());
    let tag = mac.finalize().into_bytes();
    format!("v1={}", hex::encode(tag))
}

/// Helper used by SpaceGate edge signing and integration tests (G10) to attach
/// a valid `X-Hai-Internal-Auth` header covering all signed metadata & correlation headers.
pub fn sign_request_headers(
    method: &Method,
    raw_path_without_query: &str,
    raw_query_or_empty: &str,
    headers: &mut HeaderMap,
    key_id: &str,
    secret: &str,
    ts_ms: i64,
) {
    headers.insert(
        HDR_INTERNAL_KEY_ID,
        HeaderValue::from_str(key_id).expect("valid key_id"),
    );
    headers.insert(
        HDR_INTERNAL_TS,
        HeaderValue::from_str(&ts_ms.to_string()).expect("valid ts"),
    );

    let get = |name: &str| -> String {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };

    let canonical = build_canonical_string(
        method,
        raw_path_without_query,
        raw_query_or_empty,
        &get(HDR_INTERNAL_KEY_ID),
        &get(HDR_INTERNAL_TS),
        &get(HDR_TRACE_ID),
        &get(HDR_TRACEPARENT),
        &get(HDR_REQUEST_ID),
        &get(HDR_CLIENT_IP),
        &get(HDR_GATEWAY_NAME),
        &get(HDR_ROUTE_NAME),
        &get(HDR_ORIGINAL_PATH),
        &get(HDR_TRUSTED_CALLER),
        &get(HDR_SESSION_ID),
        &get(HDR_TURN_ID),
        &get(HDR_RUN_ID),
        &get(HDR_PARENT_RUN_ID),
        &get(HDR_ITEM_ID),
        &get(HDR_OPERATION),
        &get(HDR_PRIORITY_LANE),
    );
    let auth_val = compute_hmac_v1(secret, &canonical);
    headers.insert(
        HDR_INTERNAL_AUTH,
        HeaderValue::from_str(&auth_val).expect("valid auth header"),
    );
}

pub fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// Verify incoming internal SpaceGate headers or synthesize a dev-only context when
/// `config.enabled == false` (local standalone testing only).
pub fn verify_internal_trust(
    config: &InternalTrustConfig,
    method: &Method,
    raw_path_without_query: &str,
    raw_query_or_empty: &str,
    headers: &HeaderMap,
    now_ms: i64,
) -> Result<TrustedEdgeContext, TrustVerifyError> {
    if !config.enabled {
        let trace_id = headers
            .get(HDR_TRACE_ID)
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| uuid::Uuid::now_v7().to_string());
        let request_id = headers
            .get(HDR_REQUEST_ID)
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.is_empty())
            .map(str::to_string);
        let traceparent = headers
            .get(HDR_TRACEPARENT)
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.is_empty())
            .map(str::to_string);
        let client_ip = headers
            .get(HDR_CLIENT_IP)
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.is_empty())
            .unwrap_or("127.0.0.1")
            .to_string();
        return Ok(TrustedEdgeContext {
            hai_trace_id: trace_id,
            traceparent,
            request_id,
            client_ip,
            gateway_name: "local-dev".to_string(),
            route_name: "local-dev".to_string(),
            original_path: raw_path_without_query.to_string(),
            trusted_caller: false,
            correlation: CorrelationHeaders::default(),
        });
    }

    let auth_raw = read_single_header(headers, HDR_INTERNAL_AUTH, true)?.unwrap();
    let key_id = read_single_header(headers, HDR_INTERNAL_KEY_ID, true)?.unwrap();
    let ts_raw = read_single_header(headers, HDR_INTERNAL_TS, true)?.unwrap();
    let hai_trace_id = read_single_header(headers, HDR_TRACE_ID, true)?.unwrap();
    let traceparent = read_single_header(headers, HDR_TRACEPARENT, false)?;
    let request_id = read_single_header(headers, HDR_REQUEST_ID, false)?;
    let client_ip = read_single_header(headers, HDR_CLIENT_IP, true)?.unwrap();
    let gateway_name = read_single_header(headers, HDR_GATEWAY_NAME, true)?.unwrap();
    let route_name = read_single_header(headers, HDR_ROUTE_NAME, true)?.unwrap();
    let original_path = read_single_header(headers, HDR_ORIGINAL_PATH, true)?.unwrap();
    let trusted_caller_raw = read_single_header(headers, HDR_TRUSTED_CALLER, true)?.unwrap();

    let trusted_caller = match trusted_caller_raw {
        "1" => true,
        "0" => false,
        _ => return Err(TrustVerifyError::InvalidHeaderValue(HDR_TRUSTED_CALLER)),
    };

    let session_raw = read_single_header(headers, HDR_SESSION_ID, false)?;
    let turn_raw = read_single_header(headers, HDR_TURN_ID, false)?;
    let run_raw = read_single_header(headers, HDR_RUN_ID, false)?;
    let parent_run_raw = read_single_header(headers, HDR_PARENT_RUN_ID, false)?;
    let item_raw = read_single_header(headers, HDR_ITEM_ID, false)?;
    let operation_raw = read_single_header(headers, HDR_OPERATION, false)?;
    let priority_raw = read_single_header(headers, HDR_PRIORITY_LANE, false)?;

    // Reject spoofed/leaked correlation headers when caller is marked untrusted (`0`).
    if !trusted_caller
        && (session_raw.is_some()
            || turn_raw.is_some()
            || run_raw.is_some()
            || parent_run_raw.is_some()
            || item_raw.is_some()
            || operation_raw.is_some()
            || priority_raw.is_some())
    {
        return Err(TrustVerifyError::UntrustedCorrelationHeaders);
    }

    let secret = config
        .keys
        .get(key_id)
        .ok_or(TrustVerifyError::UnknownKeyId)?;

    let ts_ms: i64 = ts_raw
        .parse()
        .map_err(|_| TrustVerifyError::InvalidHeaderValue(HDR_INTERNAL_TS))?;

    let sig_hex = auth_raw
        .strip_prefix("v1=")
        .ok_or(TrustVerifyError::InvalidAuthHeader)?;
    let provided_tag = hex::decode(sig_hex).map_err(|_| TrustVerifyError::InvalidAuthHeader)?;

    let canonical = build_canonical_string(
        method,
        raw_path_without_query,
        raw_query_or_empty,
        key_id,
        ts_raw,
        hai_trace_id,
        traceparent.unwrap_or(""),
        request_id.unwrap_or(""),
        client_ip,
        gateway_name,
        route_name,
        original_path,
        trusted_caller_raw,
        session_raw.unwrap_or(""),
        turn_raw.unwrap_or(""),
        run_raw.unwrap_or(""),
        parent_run_raw.unwrap_or(""),
        item_raw.unwrap_or(""),
        operation_raw.unwrap_or(""),
        priority_raw.unwrap_or(""),
    );

    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key size");
    mac.update(canonical.as_bytes());
    mac.verify_slice(&provided_tag)
        .map_err(|_| TrustVerifyError::SignatureMismatch)?;

    // Evaluate clock skew AFTER verifying HMAC so unauthenticated probes cannot spam skew warnings.
    let skew_ms = (now_ms - ts_ms).abs();
    let max_skew_ms = config.effective_max_skew_ms();
    if max_skew_ms > 0 && skew_ms > max_skew_ms {
        match config.timestamp_mode {
            TimestampCheckMode::Off => {}
            TimestampCheckMode::Warn => {
                warn!(
                    skew_ms,
                    max_skew_ms,
                    key_id,
                    hai_trace_id,
                    gateway_name,
                    "internal trust clock skew exceeded threshold (timestamp_mode=warn; request allowed)"
                );
            }
            TimestampCheckMode::Enforce => {
                return Err(TrustVerifyError::TimestampSkewed);
            }
        }
    }

    let session_id = match session_raw {
        Some(v) => Some(validate_ascii_correlation(v, HDR_SESSION_ID)?),
        None => None,
    };
    let turn_id = match turn_raw {
        Some(v) => Some(validate_ascii_correlation(v, HDR_TURN_ID)?),
        None => None,
    };
    let run_id = match run_raw {
        Some(v) => Some(validate_ascii_correlation(v, HDR_RUN_ID)?),
        None => None,
    };
    let parent_run_id = match parent_run_raw {
        Some(v) => Some(validate_ascii_correlation(v, HDR_PARENT_RUN_ID)?),
        None => None,
    };
    let item_id = match item_raw {
        Some(v) => Some(validate_ascii_correlation(v, HDR_ITEM_ID)?),
        None => None,
    };
    let operation = match operation_raw {
        Some(v) => Some(validate_ascii_correlation(v, HDR_OPERATION)?),
        None => None,
    };
    let requested_priority_lane = match priority_raw {
        Some(v) => Some(
            PriorityLane::parse_strict(v)
                .ok_or(TrustVerifyError::InvalidHeaderValue(HDR_PRIORITY_LANE))?,
        ),
        None => None,
    };

    let mut correlation = CorrelationHeaders {
        session_id,
        turn_id,
        run_id,
        parent_run_id,
        item_id,
        operation,
        requested_priority_lane,
        effective_priority_lane: PriorityLane::P1,
        priority_lane_downgraded: false,
    };
    // Default until API Key entitlement check explicitly authorizes P0.
    correlation.apply_priority_authorization(false);

    Ok(TrustedEdgeContext {
        hai_trace_id: hai_trace_id.to_string(),
        traceparent: traceparent.map(str::to_string),
        request_id: request_id.map(str::to_string),
        client_ip: client_ip.to_string(),
        gateway_name: gateway_name.to_string(),
        route_name: route_name.to_string(),
        original_path: original_path.to_string(),
        trusted_caller,
        correlation,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_headers(trusted: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(HDR_TRACE_ID, HeaderValue::from_static("0190a1b2-c3d4-7000-8000-000000000001"));
        h.insert(HDR_TRACEPARENT, HeaderValue::from_static("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"));
        h.insert(HDR_REQUEST_ID, HeaderValue::from_static("req-123"));
        h.insert(HDR_CLIENT_IP, HeaderValue::from_static("10.0.0.5"));
        h.insert(HDR_GATEWAY_NAME, HeaderValue::from_static("hai-gateway"));
        h.insert(HDR_ROUTE_NAME, HeaderValue::from_static("hai-model-route"));
        h.insert(HDR_ORIGINAL_PATH, HeaderValue::from_static("/api/v1/model/chat/completions"));
        h.insert(HDR_TRUSTED_CALLER, HeaderValue::from_str(trusted).unwrap());
        h
    }

    fn cfg() -> InternalTrustConfig {
        let mut keys = HashMap::new();
        keys.insert("k1".to_string(), "super-secret-1".to_string());
        keys.insert("k2".to_string(), "super-secret-2".to_string());
        InternalTrustConfig {
            enabled: true,
            keys,
            timestamp_mode: TimestampCheckMode::Warn,
            max_skew_ms: 30_000,
        }
    }

    #[test]
    fn verifies_signed_trusted_caller_with_7_correlation_headers_and_p0_guard() {
        let mut h = base_headers("1");
        h.insert(HDR_SESSION_ID, HeaderValue::from_static("sess-1"));
        h.insert(HDR_TURN_ID, HeaderValue::from_static("turn-1"));
        h.insert(HDR_RUN_ID, HeaderValue::from_static("run-1"));
        h.insert(HDR_PARENT_RUN_ID, HeaderValue::from_static("parent-0"));
        h.insert(HDR_ITEM_ID, HeaderValue::from_static("item-9"));
        h.insert(HDR_OPERATION, HeaderValue::from_static("codex_agent_step"));
        h.insert(HDR_PRIORITY_LANE, HeaderValue::from_static("P0"));

        let now = 1_750_000_000_000;
        sign_request_headers(&Method::POST, "/api/v1/model/chat/completions", "", &mut h, "k2", "super-secret-2", now);

        let mut ctx = verify_internal_trust(&cfg(), &Method::POST, "/api/v1/model/chat/completions", "", &h, now + 5_000).unwrap();
        assert!(ctx.trusted_caller);
        assert_eq!(ctx.correlation.session_id.as_deref(), Some("sess-1"));
        assert_eq!(ctx.correlation.requested_priority_lane, Some(PriorityLane::P0));
        // Before explicit P0 authorization, forced downgrade to P1!
        assert_eq!(ctx.correlation.effective_priority_lane, PriorityLane::P1);
        assert!(ctx.correlation.priority_lane_downgraded);

        // Once authorized, P0 is granted.
        ctx.correlation.apply_priority_authorization(true);
        assert_eq!(ctx.correlation.effective_priority_lane, PriorityLane::P0);
        assert!(!ctx.correlation.priority_lane_downgraded);
    }

    #[test]
    fn rejects_tampering_skew_duplicate_and_untrusted_correlation_headers() {
        let now = 1_750_000_000_000;
        let mut h = base_headers("0");
        sign_request_headers(&Method::POST, "/api/v1/model/chat/completions", "", &mut h, "k1", "super-secret-1", now);

        // Default Warn mode allows 8-hour intranet clock drift as long as HMAC is valid!
        let eight_hours_ms = 8 * 3600 * 1000;
        assert!(
            verify_internal_trust(
                &cfg(),
                &Method::POST,
                "/api/v1/model/chat/completions",
                "",
                &h,
                now + eight_hours_ms
            )
            .is_ok()
        );

        // Enforce mode strictly rejects skew > max_skew_ms
        let mut enforce_cfg = cfg();
        enforce_cfg.timestamp_mode = TimestampCheckMode::Enforce;
        assert_eq!(
            verify_internal_trust(
                &enforce_cfg,
                &Method::POST,
                "/api/v1/model/chat/completions",
                "",
                &h,
                now + 31_000
            ),
            Err(TrustVerifyError::TimestampSkewed)
        );

        // Tampered header rejected
        let mut tampered = h.clone();
        tampered.insert(HDR_CLIENT_IP, HeaderValue::from_static("1.2.3.4"));
        assert_eq!(
            verify_internal_trust(&cfg(), &Method::POST, "/api/v1/model/chat/completions", "", &tampered, now),
            Err(TrustVerifyError::SignatureMismatch)
        );

        // Duplicate signed header rejected
        let mut dup = h.clone();
        dup.append(HDR_TRACE_ID, HeaderValue::from_static("second-trace"));
        assert_eq!(
            verify_internal_trust(&cfg(), &Method::POST, "/api/v1/model/chat/completions", "", &dup, now),
            Err(TrustVerifyError::DuplicateHeader(HDR_TRACE_ID))
        );

        // Untrusted caller carrying correlation header rejected even if signed
        let mut untrusted = base_headers("0");
        untrusted.insert(HDR_SESSION_ID, HeaderValue::from_static("spoofed"));
        sign_request_headers(&Method::POST, "/api/v1/model/chat/completions", "", &mut untrusted, "k1", "super-secret-1", now);
        assert_eq!(
            verify_internal_trust(&cfg(), &Method::POST, "/api/v1/model/chat/completions", "", &untrusted, now),
            Err(TrustVerifyError::UntrustedCorrelationHeaders)
        );
    }
}
