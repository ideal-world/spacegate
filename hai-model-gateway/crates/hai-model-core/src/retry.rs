//! 4-state attempt classification, evidence-based retry attribution, and
//! orthogonal `client_committed` / `protocol_complete` / `outcome` state tracking.

use hai_llm_protocol::{ConversionMode, GatewayErrorCode, GatewayErrorEnvelope};
use serde::{Deserialize, Serialize};

/// 4-state attempt disposition per `Hai-Gateway-模型数据面与ModelE协同架构方案.md §3.2`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttemptDisposition {
    /// Request definitely did NOT reach upstream generation (DNS/TCP/TLS connect fail,
    /// member slot full, local circuit open, credential unavailable). Default retryable.
    NotDispatched,
    /// Protocol adapter confirmed upstream explicitly rejected BEFORE generating tokens
    /// (structured 429 rate-limit, structured 503 overloaded, Anthropic 529). Default retryable.
    UpstreamExplicitRetryable,
    /// Request was dispatched but execution outcome is unknown (HTTP 502, unstructured 503/504,
    /// TTFT timeout, headerless disconnect). Default NOT retryable to avoid duplicate billing;
    /// maps externally to `MODEL_UPSTREAM_OUTCOME_UNKNOWN` (`retryable: false`).
    DispatchedUnknown,
    /// Upstream returned a terminal non-retryable client error (e.g., 400/401/403/404/422).
    UpstreamNonRetryable,
    /// Response head/first frame already committed to client — NEVER retry or switch member.
    ClientCommitted,
}

impl AttemptDisposition {
    pub fn should_retry_next_member(self, retry_on_unknown_outcome: bool) -> bool {
        match self {
            Self::NotDispatched | Self::UpstreamExplicitRetryable => true,
            Self::DispatchedUnknown => retry_on_unknown_outcome,
            Self::UpstreamNonRetryable | Self::ClientCommitted => false,
        }
    }
}

/// Snapshot of a single upstream attempt persisted into `audit.llm_request_routing_snapshots.attempts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttemptRecord {
    pub attempt_no: u32,
    pub member_id: String,
    pub provider: String,
    pub upstream_model_id: String,
    pub endpoint: String,
    pub secret_version: Option<u64>,
    pub conversion_mode: String,
    pub status_code: Option<u16>,
    pub disposition: AttemptDisposition,
    pub error_code: Option<String>,
    pub duration_ms: u64,
}

pub fn conversion_mode_label(mode: ConversionMode) -> &'static str {
    match mode {
        ConversionMode::SameProtocolPassthrough => "same_protocol_fast_path",
        ConversionMode::CrossProtocolResponsesToChat => "responses_to_chat",
        ConversionMode::Unsupported => "unsupported",
    }
}

/// Classify an upstream HTTP status + optional error body by **evidence**, NOT blindly by status code!
///
/// Key contract guarantees:
/// - HTTP `502` is NEVER treated as `UpstreamExplicitRetryable` (proxy received invalid upstream
///   response; model may have already executed) -> `DispatchedUnknown`.
/// - HTTP `504` -> `DispatchedUnknown`.
/// - HTTP `429` or `529` with structured JSON error body or `Retry-After` header -> `UpstreamExplicitRetryable`.
/// - HTTP `503` ONLY counts as `UpstreamExplicitRetryable` when structured body explicitly signals
///   pre-execution overload (`overloaded`, `server_overloaded`, `rate_limit`, `queue_full`, `capacity`, `model_loading`);
///   otherwise -> `DispatchedUnknown`.
pub fn classify_upstream_http_failure(
    status: u16,
    body_bytes: &[u8],
    has_retry_after: bool,
) -> (AttemptDisposition, GatewayErrorEnvelope) {
    let body_text = String::from_utf8_lossy(body_bytes);
    let parsed_json = serde_json::from_slice::<serde_json::Value>(body_bytes).ok();

    match status {
        429 | 529 => {
            let has_structured_error = parsed_json
                .as_ref()
                .map_or(false, |v| v.get("error").is_some() || v.get("code").is_some());
            if has_structured_error || has_retry_after {
                (
                    AttemptDisposition::UpstreamExplicitRetryable,
                    GatewayErrorEnvelope::new(
                        GatewayErrorCode::ModelGroupOverloaded,
                        "upstream provider explicitly rejected request due to rate/overload limit",
                    ),
                )
            } else {
                (
                    AttemptDisposition::DispatchedUnknown,
                    GatewayErrorEnvelope::new(
                        GatewayErrorCode::ModelUpstreamOutcomeUnknown,
                        "upstream returned 429 without structured pre-execution rejection evidence",
                    ),
                )
            }
        }
        503 => {
            let lower = body_text.to_ascii_lowercase();
            let structured_overload = parsed_json.is_some()
                && (lower.contains("overloaded")
                    || lower.contains("capacity")
                    || lower.contains("queue_full")
                    || lower.contains("model_loading")
                    || lower.contains("rate_limit"));
            if structured_overload {
                (
                    AttemptDisposition::UpstreamExplicitRetryable,
                    GatewayErrorEnvelope::new(
                        GatewayErrorCode::ModelGroupOverloaded,
                        "upstream provider reported pre-execution overload (503)",
                    ),
                )
            } else {
                (
                    AttemptDisposition::DispatchedUnknown,
                    GatewayErrorEnvelope::new(
                        GatewayErrorCode::ModelUpstreamOutcomeUnknown,
                        "upstream returned 503 without pre-execution rejection proof; automatic retry suppressed",
                    ),
                )
            }
        }
        // RFC 9110: 502 Bad Gateway / 504 Gateway Timeout do NOT prove upstream never ran!
        502 | 504 => (
            AttemptDisposition::DispatchedUnknown,
            GatewayErrorEnvelope::new(
                GatewayErrorCode::ModelUpstreamOutcomeUnknown,
                format!("upstream returned HTTP {status} with unknown execution outcome; automatic retry suppressed"),
            ),
        ),
        500..=599 => (
            AttemptDisposition::DispatchedUnknown,
            GatewayErrorEnvelope::new(
                GatewayErrorCode::ModelUpstreamOutcomeUnknown,
                format!("upstream returned HTTP {status} server error with unknown execution outcome"),
            ),
        ),
        401 | 403 => (
            AttemptDisposition::UpstreamNonRetryable,
            GatewayErrorEnvelope::new(
                GatewayErrorCode::ModelBackendUnavailable,
                format!("upstream rejected gateway credentials with HTTP {status}"),
            ),
        ),
        400..=499 => {
            let msg = parsed_json
                .as_ref()
                .and_then(|v| v.get("error").and_then(|e| e.get("message")).and_then(|m| m.as_str()))
                .map(str::to_string)
                .unwrap_or_else(|| format!("upstream rejected request with HTTP {status}"));
            (
                AttemptDisposition::UpstreamNonRetryable,
                GatewayErrorEnvelope::new(GatewayErrorCode::InvalidRequest, msg),
            )
        }
        _ => (
            AttemptDisposition::DispatchedUnknown,
            GatewayErrorEnvelope::new(
                GatewayErrorCode::ModelUpstreamOutcomeUnknown,
                format!("unexpected upstream status HTTP {status}"),
            ),
        ),
    }
}

/// Orthogonal final request outcome persisted to `audit.llm_request_audits.outcome`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditOutcome {
    Success,
    Rejected,
    Error,
    Cancelled,
    Incomplete,
    Truncated,
    Blocked,
    Failed,
}

impl AuditOutcome {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Success => "success",
            Self::Rejected => "rejected",
            Self::Error => "error",
            Self::Cancelled => "cancelled",
            Self::Incomplete => "incomplete",
            Self::Truncated => "truncated",
            Self::Blocked => "blocked",
            Self::Failed => "failed",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_502_is_dispatched_unknown_and_never_auto_retries_by_default() {
        let (disp, env) = classify_upstream_http_failure(502, b"Bad Gateway", false);
        assert_eq!(disp, AttemptDisposition::DispatchedUnknown);
        assert!(!disp.should_retry_next_member(false));
        assert!(disp.should_retry_next_member(true));
        assert_eq!(env.code, GatewayErrorCode::ModelUpstreamOutcomeUnknown);
        assert!(!env.retryable);
    }

    #[test]
    fn structured_503_overloaded_and_429_are_explicitly_retryable_while_plain_503_is_unknown() {
        let (d1, _) = classify_upstream_http_failure(
            503,
            br#"{"error":{"type":"server_overloaded","message":"overloaded"}}"#,
            false,
        );
        assert_eq!(d1, AttemptDisposition::UpstreamExplicitRetryable);
        assert!(d1.should_retry_next_member(false));

        let (d2, env2) = classify_upstream_http_failure(503, b"Service Unavailable", false);
        assert_eq!(d2, AttemptDisposition::DispatchedUnknown);
        assert!(!d2.should_retry_next_member(false));
        assert_eq!(env2.code, GatewayErrorCode::ModelUpstreamOutcomeUnknown);

        let (d3, _) = classify_upstream_http_failure(
            429,
            br#"{"error":{"message":"rate limit reached"}}"#,
            true,
        );
        assert_eq!(d3, AttemptDisposition::UpstreamExplicitRetryable);
    }
}
