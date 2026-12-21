//! Pure Rust LLM protocol codec with zero HTTP/gateway/Redis dependencies.
//!
//! Shared across SpaceGate native AI core, legacy gateway plugins, and embedded clients.

pub mod body_patch;
pub mod error;
pub mod protocol;
pub mod responses_chat;
pub mod usage;

pub use body_patch::{
    BodyJsonError, BodyPatch, ControlSpan, JsonBodyScanner, PatchCursor, RequestBodyMetadata,
    RewritePlan,
};
pub use error::{
    render_anthropic_error_sse, render_chat_content_filter_sse, render_error_response_json,
    render_responses_failed_sse, GatewayErrorCode, GatewayErrorEnvelope,
};
pub use protocol::{
    determine_conversion_mode, validate_request_capabilities, CapabilityRejectReason,
    ConversionMode, LlmProtocol, ModelCapabilityDescriptor, RequestCapabilityRequirements,
};
pub use responses_chat::{
    convert_chat_response_to_responses, convert_responses_request_to_chat,
    ChatToResponsesSseConverter, ConvertedChatRequest, ConvertedResponsesBody,
    ProtocolConversionError,
};
pub use usage::{
    parse_usage_from_json_bytes, parse_usage_from_json_value, parse_usage_from_sse_chunk,
    parse_usage_value, ResolvedUsage, SseUsageTap, TokenUsage, UsageEstimator, UsageSource,
};
