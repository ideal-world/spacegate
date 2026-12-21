//! Canonical LLM protocol enum, unified 11-field `ModelCapabilityDescriptor`,
//! and request-vs-capability validation shared by catalog, routing, and codecs.

use serde::{Deserialize, Deserializer, Serialize};
use std::fmt;

/// Unified wire protocol enum (always serialized as snake_case).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LlmProtocol {
    #[serde(rename = "openai_chat_completions")]
    OpenAiChatCompletions,
    #[serde(rename = "openai_responses")]
    OpenAiResponses,
    #[serde(rename = "anthropic_messages")]
    AnthropicMessages,
}

impl LlmProtocol {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OpenAiChatCompletions => "openai_chat_completions",
            Self::OpenAiResponses => "openai_responses",
            Self::AnthropicMessages => "anthropic_messages",
        }
    }

    pub fn parse_lenient(raw: &str) -> Option<Self> {
        let normalized = raw.trim().to_ascii_lowercase().replace('-', "_");
        match normalized.as_str() {
            "openai_chat_completions" | "openai_chat" | "openai" | "chat_completions" | "chat" => {
                Some(Self::OpenAiChatCompletions)
            }
            "openai_responses" | "responses" => Some(Self::OpenAiResponses),
            "anthropic_messages" | "anthropic" | "claude_messages" => Some(Self::AnthropicMessages),
            _ => None,
        }
    }
}

impl fmt::Display for LlmProtocol {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for LlmProtocol {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        Self::parse_lenient(&raw).ok_or_else(|| {
            serde::de::Error::custom(format!(
                "unsupported llm protocol `{raw}`; expected one of openai_chat_completions, openai_responses, anthropic_messages"
            ))
        })
    }
}

fn default_schema_version() -> u32 {
    1
}

fn default_true() -> bool {
    true
}

/// Unified 11-field capability descriptor aligned across Hub catalog, AgentE, and Gateway.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelCapabilityDescriptor {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub model_id: String,
    #[serde(default)]
    pub native_protocols: Vec<LlmProtocol>,
    #[serde(default)]
    pub context_window_tokens: Option<u64>,
    #[serde(default)]
    pub max_output_tokens: Option<u64>,
    #[serde(default = "default_true")]
    pub supports_streaming: bool,
    #[serde(default)]
    pub supports_tool_calling: bool,
    #[serde(default)]
    pub supports_parallel_tool_calls: bool,
    #[serde(default)]
    pub supports_reasoning_effort: bool,
    #[serde(default)]
    pub supports_vision: bool,
    #[serde(default)]
    pub preferred_tool_format: Option<String>,
}

impl ModelCapabilityDescriptor {
    pub fn default_openai_chat(model_id: impl Into<String>) -> Self {
        Self {
            schema_version: 1,
            model_id: model_id.into(),
            native_protocols: vec![LlmProtocol::OpenAiChatCompletions],
            context_window_tokens: None,
            max_output_tokens: None,
            supports_streaming: true,
            supports_tool_calling: true,
            supports_parallel_tool_calls: true,
            supports_reasoning_effort: false,
            supports_vision: false,
            preferred_tool_format: Some("function".to_string()),
        }
    }

    pub fn supports_native(&self, protocol: LlmProtocol) -> bool {
        self.native_protocols.contains(&protocol)
    }
}

/// Extracted capability requirements of an incoming client request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestCapabilityRequirements {
    pub operation: LlmProtocol,
    pub stream: bool,
    pub uses_tools: bool,
    pub uses_parallel_tool_calls: bool,
    pub uses_vision: bool,
    pub uses_reasoning_effort: bool,
    pub uses_previous_response_id: bool,
    pub lossy_fields: Vec<String>,
}

impl RequestCapabilityRequirements {
    pub fn basic(operation: LlmProtocol, stream: bool) -> Self {
        Self {
            operation,
            stream,
            uses_tools: false,
            uses_parallel_tool_calls: false,
            uses_vision: false,
            uses_reasoning_effort: false,
            uses_previous_response_id: false,
            lossy_fields: Vec::new(),
        }
    }
}

/// Protocol execution mode between client ingress and selected upstream member.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConversionMode {
    SameProtocolPassthrough,
    CrossProtocolResponsesToChat,
    Unsupported,
}

pub fn determine_conversion_mode(
    ingress: LlmProtocol,
    target_upstream: LlmProtocol,
) -> ConversionMode {
    if ingress == target_upstream {
        return ConversionMode::SameProtocolPassthrough;
    }
    match (ingress, target_upstream) {
        (LlmProtocol::OpenAiResponses, LlmProtocol::OpenAiChatCompletions) => {
            ConversionMode::CrossProtocolResponsesToChat
        }
        _ => ConversionMode::Unsupported,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapabilityRejectReason {
    pub param: Option<String>,
    pub message: String,
}

impl CapabilityRejectReason {
    pub fn new(param: Option<&str>, message: impl Into<String>) -> Self {
        Self {
            param: param.map(ToOwned::to_owned),
            message: message.into(),
        }
    }
}

impl fmt::Display for CapabilityRejectReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CapabilityRejectReason {}

/// Validates whether a target upstream member (with `target_protocol` and optional capability
/// descriptor) can faithfully execute `req`.
pub fn validate_request_capabilities(
    req: &RequestCapabilityRequirements,
    cap: Option<&ModelCapabilityDescriptor>,
    target_protocol: LlmProtocol,
    strict_mode: bool,
) -> Result<ConversionMode, CapabilityRejectReason> {
    let mode = determine_conversion_mode(req.operation, target_protocol);
    if mode == ConversionMode::Unsupported {
        return Err(CapabilityRejectReason::new(
            None,
            format!(
                "protocol conversion from {} to {} is not supported",
                req.operation, target_protocol
            ),
        ));
    }

    if mode == ConversionMode::CrossProtocolResponsesToChat && req.uses_previous_response_id {
        return Err(CapabilityRejectReason::new(
            Some("previous_response_id"),
            "previous_response_id is not supported when bridging OpenAI Responses to a stateless OpenAI Chat Completions upstream",
        ));
    }

    if strict_mode && !req.lossy_fields.is_empty() {
        let joined = req.lossy_fields.join(", ");
        return Err(CapabilityRejectReason::new(
            req.lossy_fields.first().map(String::as_str),
            format!(
                "request contains fields unsupported by target protocol {}: {}",
                target_protocol, joined
            ),
        ));
    }

    if let Some(cap) = cap {
        if !cap.native_protocols.is_empty() && !cap.supports_native(target_protocol) {
            return Err(CapabilityRejectReason::new(
                None,
                format!(
                    "model `{}` does not declare native support for {}",
                    cap.model_id, target_protocol
                ),
            ));
        }
        if req.stream && !cap.supports_streaming {
            return Err(CapabilityRejectReason::new(
                Some("stream"),
                format!("model `{}` does not support streaming", cap.model_id),
            ));
        }
        if req.uses_tools && !cap.supports_tool_calling {
            return Err(CapabilityRejectReason::new(
                Some("tools"),
                format!("model `{}` does not support tool calling", cap.model_id),
            ));
        }
        if req.uses_vision && !cap.supports_vision {
            return Err(CapabilityRejectReason::new(
                Some("input"),
                format!("model `{}` does not support vision/image inputs", cap.model_id),
            ));
        }
        if strict_mode && req.uses_parallel_tool_calls && !cap.supports_parallel_tool_calls {
            return Err(CapabilityRejectReason::new(
                Some("parallel_tool_calls"),
                format!(
                    "model `{}` does not support parallel_tool_calls",
                    cap.model_id
                ),
            ));
        }
        if strict_mode && req.uses_reasoning_effort && !cap.supports_reasoning_effort {
            return Err(CapabilityRejectReason::new(
                Some("reasoning.effort"),
                format!(
                    "model `{}` does not support reasoning.effort",
                    cap.model_id
                ),
            ));
        }
    }

    Ok(mode)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_lenient_deserialization_and_canonical_serialization() {
        let cases = [
            ("\"openai\"", LlmProtocol::OpenAiChatCompletions, "\"openai_chat_completions\""),
            (
                "\"openai-chat-completions\"",
                LlmProtocol::OpenAiChatCompletions,
                "\"openai_chat_completions\"",
            ),
            (
                "\"openai_chat_completions\"",
                LlmProtocol::OpenAiChatCompletions,
                "\"openai_chat_completions\"",
            ),
            ("\"openai-responses\"", LlmProtocol::OpenAiResponses, "\"openai_responses\""),
            ("\"anthropic\"", LlmProtocol::AnthropicMessages, "\"anthropic_messages\""),
            ("\"anthropic-messages\"", LlmProtocol::AnthropicMessages, "\"anthropic_messages\""),
        ];
        for (input, expected, canonical) in cases {
            let parsed: LlmProtocol = serde_json::from_str(input).expect("parse protocol");
            assert_eq!(parsed, expected);
            assert_eq!(serde_json::to_string(&parsed).unwrap(), canonical);
        }
    }

    #[test]
    fn capability_validation_rejects_previous_response_id_on_chat_upstream() {
        let mut req = RequestCapabilityRequirements::basic(LlmProtocol::OpenAiResponses, true);
        req.uses_previous_response_id = true;
        let cap = ModelCapabilityDescriptor::default_openai_chat("qwen3-coder");
        let err = validate_request_capabilities(
            &req,
            Some(&cap),
            LlmProtocol::OpenAiChatCompletions,
            true,
        )
        .expect_err("must reject previous_response_id on chat upstream");
        assert_eq!(err.param.as_deref(), Some("previous_response_id"));
    }

    #[test]
    fn capability_validation_allows_previous_response_id_on_native_responses_upstream() {
        let mut req = RequestCapabilityRequirements::basic(LlmProtocol::OpenAiResponses, true);
        req.uses_previous_response_id = true;
        let mut cap = ModelCapabilityDescriptor::default_openai_chat("gpt-5");
        cap.native_protocols = vec![LlmProtocol::OpenAiResponses];
        let mode = validate_request_capabilities(
            &req,
            Some(&cap),
            LlmProtocol::OpenAiResponses,
            true,
        )
        .expect("native responses upstream allows previous_response_id");
        assert_eq!(mode, ConversionMode::SameProtocolPassthrough);
    }
}
