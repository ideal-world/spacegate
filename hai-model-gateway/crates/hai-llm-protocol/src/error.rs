//! Deterministic external error codes and protocol-native error payload renderers
//! (both non-streaming JSON and streaming SSE terminal frames).

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::protocol::LlmProtocol;
use crate::usage::TokenUsage;

/// Unified deterministic gateway error codes across HAI Infra / AgentE / SpaceGate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum GatewayErrorCode {
    ProtocolCapabilityUnsupported,
    ContentPolicyViolation,
    ModelGroupOverloaded,
    ModelBackendUnavailable,
    ModelUpstreamOutcomeUnknown,
    InvalidRequest,
    Unauthorized,
    Forbidden,
    PayloadTooLarge,
    RequestTimeout,
}

impl GatewayErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ProtocolCapabilityUnsupported => "PROTOCOL_CAPABILITY_UNSUPPORTED",
            Self::ContentPolicyViolation => "CONTENT_POLICY_VIOLATION",
            Self::ModelGroupOverloaded => "MODEL_GROUP_OVERLOADED",
            Self::ModelBackendUnavailable => "MODEL_BACKEND_UNAVAILABLE",
            Self::ModelUpstreamOutcomeUnknown => "MODEL_UPSTREAM_OUTCOME_UNKNOWN",
            Self::InvalidRequest => "INVALID_REQUEST",
            Self::Unauthorized => "UNAUTHORIZED",
            Self::Forbidden => "FORBIDDEN",
            Self::PayloadTooLarge => "PAYLOAD_TOO_LARGE",
            Self::RequestTimeout => "REQUEST_TIMEOUT",
        }
    }

    pub const fn http_status(self) -> u16 {
        match self {
            Self::ProtocolCapabilityUnsupported | Self::InvalidRequest => 400,
            Self::Unauthorized => 401,
            Self::Forbidden => 403,
            Self::RequestTimeout => 408,
            Self::PayloadTooLarge => 413,
            Self::ContentPolicyViolation => 422,
            Self::ModelGroupOverloaded => 429,
            Self::ModelBackendUnavailable => 503,
            Self::ModelUpstreamOutcomeUnknown => 504,
        }
    }

    pub const fn retryable(self) -> bool {
        matches!(
            self,
            Self::ModelGroupOverloaded | Self::ModelBackendUnavailable
        )
    }

    pub const fn openai_error_type(self) -> &'static str {
        match self {
            Self::ProtocolCapabilityUnsupported
            | Self::InvalidRequest
            | Self::PayloadTooLarge => "invalid_request_error",
            Self::Unauthorized => "authentication_error",
            Self::Forbidden => "permission_error",
            Self::ContentPolicyViolation => "content_policy_error",
            Self::ModelGroupOverloaded => "rate_limit_error",
            Self::ModelBackendUnavailable => "server_error",
            Self::ModelUpstreamOutcomeUnknown | Self::RequestTimeout => "upstream_timeout_error",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GatewayErrorEnvelope {
    pub code: GatewayErrorCode,
    pub message: String,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub param: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
}

impl GatewayErrorEnvelope {
    pub fn new(code: GatewayErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retryable: code.retryable(),
            param: None,
            trace_id: None,
            retry_after_secs: None,
        }
    }

    pub fn with_param(mut self, param: impl Into<String>) -> Self {
        self.param = Some(param.into());
        self
    }

    pub fn with_trace_id(mut self, trace_id: impl Into<String>) -> Self {
        self.trace_id = Some(trace_id.into());
        self
    }

    pub fn with_retry_after(mut self, secs: u64) -> Self {
        self.retry_after_secs = Some(secs);
        self
    }
}

/// Renders a non-streaming JSON error body conforming to the client's ingress protocol.
pub fn render_error_response_json(protocol: LlmProtocol, env: &GatewayErrorEnvelope) -> Bytes {
    let payload: Value = match protocol {
        LlmProtocol::OpenAiChatCompletions | LlmProtocol::OpenAiResponses => {
            let mut err_obj = json!({
                "message": env.message,
                "type": env.code.openai_error_type(),
                "code": env.code.as_str(),
                "retryable": env.retryable,
            });
            if let Some(param) = &env.param {
                err_obj["param"] = Value::String(param.clone());
            } else {
                err_obj["param"] = Value::Null;
            }
            if let Some(trace_id) = &env.trace_id {
                err_obj["trace_id"] = Value::String(trace_id.clone());
            }
            json!({ "error": err_obj })
        }
        LlmProtocol::AnthropicMessages => {
            let mut err_obj = json!({
                "type": env.code.openai_error_type(),
                "code": env.code.as_str(),
                "message": env.message,
                "retryable": env.retryable,
            });
            if let Some(trace_id) = &env.trace_id {
                err_obj["trace_id"] = Value::String(trace_id.clone());
            }
            json!({
                "type": "error",
                "error": err_obj,
            })
        }
    };
    Bytes::from(serde_json::to_vec(&payload).unwrap_or_else(|_| {
        b"{\"error\":{\"code\":\"MODEL_BACKEND_UNAVAILABLE\",\"message\":\"serialization error\",\"retryable\":false}}".to_vec()
    }))
}

/// Renders an OpenAI Responses API terminal `event: response.failed` SSE frame.
/// Always carries deterministic `code` and `retryable` so AgentE never blindly retries policy violations.
pub fn render_responses_failed_sse(
    response_id: &str,
    model: &str,
    code: GatewayErrorCode,
    message: &str,
    usage: Option<&TokenUsage>,
) -> Bytes {
    let usage_val = usage
        .map(|u| {
            json!({
                "input_tokens": u.prompt_tokens.unwrap_or(0),
                "output_tokens": u.completion_tokens.unwrap_or(0),
                "total_tokens": u.total_tokens.unwrap_or_else(|| {
                    u.prompt_tokens.unwrap_or(0).saturating_add(u.completion_tokens.unwrap_or(0))
                }),
            })
        })
        .unwrap_or(Value::Null);

    let event = json!({
        "type": "response.failed",
        "response": {
            "id": response_id,
            "object": "response",
            "status": "failed",
            "model": model,
            "error": {
                "code": code.as_str(),
                "message": message,
                "retryable": code.retryable(),
            },
            "output": [],
            "usage": usage_val,
        }
    });
    let mut buf = String::from("event: response.failed\ndata: ");
    buf.push_str(&event.to_string());
    buf.push_str("\n\n");
    Bytes::from(buf)
}

/// Renders an OpenAI Chat Completions terminal content-filter SSE chunk + `[DONE]`.
pub fn render_chat_content_filter_sse(
    completion_id: &str,
    model: &str,
    message: Option<&str>,
) -> Bytes {
    let mut chunk = json!({
        "id": completion_id,
        "object": "chat.completion.chunk",
        "model": model,
        "choices": [{
            "index": 0,
            "delta": {},
            "finish_reason": "content_filter",
        }],
        "error": {
            "code": GatewayErrorCode::ContentPolicyViolation.as_str(),
            "message": message.unwrap_or("response blocked by content policy"),
            "retryable": false,
        }
    });
    if message.is_none() {
        chunk["error"]["message"] = Value::String("response blocked by content policy".to_string());
    }
    let mut buf = String::from("data: ");
    buf.push_str(&chunk.to_string());
    buf.push_str("\n\ndata: [DONE]\n\n");
    Bytes::from(buf)
}

/// Renders an Anthropic SSE terminal `event: error` frame.
pub fn render_anthropic_error_sse(code: GatewayErrorCode, message: &str) -> Bytes {
    let event = json!({
        "type": "error",
        "error": {
            "type": code.openai_error_type(),
            "code": code.as_str(),
            "message": message,
            "retryable": code.retryable(),
        }
    });
    let mut buf = String::from("event: error\ndata: ");
    buf.push_str(&event.to_string());
    buf.push_str("\n\n");
    Bytes::from(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_error_codes_have_expected_status_and_retryability() {
        assert_eq!(GatewayErrorCode::ProtocolCapabilityUnsupported.http_status(), 400);
        assert!(!GatewayErrorCode::ProtocolCapabilityUnsupported.retryable());

        assert_eq!(GatewayErrorCode::ContentPolicyViolation.http_status(), 422);
        assert!(!GatewayErrorCode::ContentPolicyViolation.retryable());

        assert_eq!(GatewayErrorCode::ModelGroupOverloaded.http_status(), 429);
        assert!(GatewayErrorCode::ModelGroupOverloaded.retryable());

        assert_eq!(GatewayErrorCode::ModelBackendUnavailable.http_status(), 503);
        assert!(GatewayErrorCode::ModelBackendUnavailable.retryable());

        assert_eq!(GatewayErrorCode::ModelUpstreamOutcomeUnknown.http_status(), 504);
        assert!(!GatewayErrorCode::ModelUpstreamOutcomeUnknown.retryable());
    }

    #[test]
    fn responses_failed_sse_contains_non_retryable_policy_violation() {
        let sse = render_responses_failed_sse(
            "resp_123",
            "qwen3-coder",
            GatewayErrorCode::ContentPolicyViolation,
            "blocked by guard",
            None,
        );
        let text = std::str::from_utf8(&sse).unwrap();
        assert!(text.starts_with("event: response.failed\ndata: "));
        let data = text
            .lines()
            .find_map(|l| l.strip_prefix("data: "))
            .unwrap();
        let v: Value = serde_json::from_str(data).unwrap();
        assert_eq!(v["type"], "response.failed");
        assert_eq!(v["response"]["status"], "failed");
        assert_eq!(v["response"]["error"]["code"], "CONTENT_POLICY_VIOLATION");
        assert_eq!(v["response"]["error"]["retryable"], false);
    }
}
