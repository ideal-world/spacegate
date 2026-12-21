//! Complete bidirectional converter for **OpenAI Responses API ↔ OpenAI Chat Completions**.
//!
//! Designed for Codex / AgentE clients speaking `/v1/responses` against enterprise vLLM / Ollama /
//! SGLang / OpenAI-compatible clusters serving `/v1/chat/completions`, including:
//! - `instructions`, `input` (string, messages, `input_image`, `function_call`, `function_call_output`,
//!   Codex freeform `custom_tool_call` / `custom_tool_call_output`)
//! - `tools` (`type: "function"` and Codex freeform `type: "custom"` e.g. `apply_patch`)
//! - `reasoning.effort` / `reasoning_content`
//! - Incremental streaming SSE state machine (`ChatToResponsesSseConverter`) with incremental
//!   JSON `{"input":"..."}` unwrapping for Codex freeform `custom_tool_call_input.delta`
//! - Explicit rejection of stateful/unsupported features (`previous_response_id`, `background`,
//!   `item_reference`, server-hosted tools) with `PROTOCOL_CAPABILITY_UNSUPPORTED`.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use bytes::Bytes;
use serde_json::{json, Map, Value};

use crate::error::{render_responses_failed_sse, GatewayErrorCode};
use crate::protocol::{
    validate_request_capabilities, LlmProtocol, ModelCapabilityDescriptor,
    RequestCapabilityRequirements,
};
use crate::usage::{parse_usage_from_json_value, ResolvedUsage, TokenUsage, UsageEstimator};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtocolConversionError {
    pub code: GatewayErrorCode,
    pub param: Option<String>,
    pub message: String,
}

impl ProtocolConversionError {
    pub fn unsupported(param: Option<&str>, message: impl Into<String>) -> Self {
        Self {
            code: GatewayErrorCode::ProtocolCapabilityUnsupported,
            param: param.map(ToOwned::to_owned),
            message: message.into(),
        }
    }

    pub fn invalid(param: Option<&str>, message: impl Into<String>) -> Self {
        Self {
            code: GatewayErrorCode::InvalidRequest,
            param: param.map(ToOwned::to_owned),
            message: message.into(),
        }
    }
}

impl fmt::Display for ProtocolConversionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ProtocolConversionError {}

/// Result of converting an OpenAI Responses request into an OpenAI Chat Completions request.
#[derive(Debug, Clone)]
pub struct ConvertedChatRequest {
    pub body: Bytes,
    pub client_model: Option<String>,
    pub stream: bool,
    /// Tool names declared as Codex freeform `type: "custom"` (e.g. `apply_patch`).
    pub custom_tools: BTreeSet<String>,
    pub has_multimodal: bool,
    pub requirements: RequestCapabilityRequirements,
    pub estimator: UsageEstimator,
}

/// Converts an OpenAI Responses API JSON request into an OpenAI Chat Completions JSON request.
pub fn convert_responses_request_to_chat(
    raw: &[u8],
    upstream_model: Option<&str>,
    capability: Option<&ModelCapabilityDescriptor>,
    strict_mode: bool,
) -> Result<ConvertedChatRequest, ProtocolConversionError> {
    let root: Value = serde_json::from_slice(raw)
        .map_err(|e| ProtocolConversionError::invalid(None, format!("invalid JSON body: {e}")))?;
    let obj = root.as_object().ok_or_else(|| {
        ProtocolConversionError::invalid(None, "request body must be a JSON object")
    })?;

    let stream = obj.get("stream").and_then(Value::as_bool).unwrap_or(false);
    let mut req_caps = RequestCapabilityRequirements::basic(LlmProtocol::OpenAiResponses, stream);
    let mut estimator = UsageEstimator::new();

    // 1. Explicit stateful / unsupported feature rejections
    if let Some(prev) = obj.get("previous_response_id") {
        if !prev.is_null() && prev.as_str().map_or(true, |s| !s.trim().is_empty()) {
            req_caps.uses_previous_response_id = true;
            return Err(ProtocolConversionError::unsupported(
                Some("previous_response_id"),
                "previous_response_id requires stateful OpenAI Responses backend and is unsupported on pure Chat Completions upstreams",
            ));
        }
    }
    if obj
        .get("background")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        req_caps.lossy_fields.push("background".to_string());
        return Err(ProtocolConversionError::unsupported(
            Some("background"),
            "background execution mode is unsupported on synchronous Chat Completions upstreams",
        ));
    }

    let client_model = obj
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let effective_model = upstream_model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(client_model.as_deref())
        .ok_or_else(|| {
            ProtocolConversionError::invalid(Some("model"), "missing required field `model`")
        })?;

    let mut messages: Vec<Value> = Vec::new();
    let mut has_multimodal = false;
    let mut custom_tools: BTreeSet<String> = BTreeSet::new();

    // 2. Instructions -> leading system message
    if let Some(instructions) = obj.get("instructions").and_then(Value::as_str) {
        if !instructions.is_empty() {
            estimator.observe_input_text(instructions);
            messages.push(json!({
                "role": "system",
                "content": instructions,
            }));
        }
    }

    // 3. Tools conversion (standard function + Codex freeform custom e.g. apply_patch)
    let mut chat_tools: Vec<Value> = Vec::new();
    if let Some(tools_val) = obj.get("tools") {
        if let Some(tools_arr) = tools_val.as_array() {
            if !tools_arr.is_empty() {
                req_caps.uses_tools = true;
            }
            for tool in tools_arr {
                let tool_obj = tool.as_object().ok_or_else(|| {
                    ProtocolConversionError::invalid(Some("tools"), "each tool must be an object")
                })?;
                let tool_type = tool_obj
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("function");
                match tool_type {
                    "function" => {
                        let name = tool_obj
                            .get("name")
                            .and_then(Value::as_str)
                            .or_else(|| {
                                tool_obj
                                    .get("function")
                                    .and_then(|f| f.get("name"))
                                    .and_then(Value::as_str)
                            })
                            .ok_or_else(|| {
                                ProtocolConversionError::invalid(
                                    Some("tools"),
                                    "function tool missing `name`",
                                )
                            })?;
                        let mut fn_def = Map::new();
                        fn_def.insert("name".to_string(), Value::String(name.to_string()));
                        let desc = tool_obj
                            .get("description")
                            .or_else(|| tool_obj.get("function").and_then(|f| f.get("description")));
                        if let Some(d) = desc.filter(|v| !v.is_null()) {
                            fn_def.insert("description".to_string(), d.clone());
                        }
                        let params = tool_obj
                            .get("parameters")
                            .or_else(|| tool_obj.get("function").and_then(|f| f.get("parameters")));
                        if let Some(p) = params.filter(|v| !v.is_null()) {
                            fn_def.insert("parameters".to_string(), p.clone());
                        } else {
                            fn_def.insert(
                                "parameters".to_string(),
                                json!({"type": "object", "properties": {}}),
                            );
                        }
                        if let Some(strict) = tool_obj
                            .get("strict")
                            .or_else(|| tool_obj.get("function").and_then(|f| f.get("strict")))
                            .and_then(Value::as_bool)
                        {
                            fn_def.insert("strict".to_string(), Value::Bool(strict));
                        }
                        chat_tools.push(json!({
                            "type": "function",
                            "function": Value::Object(fn_def),
                        }));
                    }
                    "custom" => {
                        let name = tool_obj
                            .get("name")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                ProtocolConversionError::invalid(
                                    Some("tools"),
                                    "custom tool missing `name`",
                                )
                            })?;
                        custom_tools.insert(name.to_string());
                        let mut description = tool_obj
                            .get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        if let Some(format_def) = tool_obj.get("format") {
                            if let Some(syntax) = format_def.get("syntax").and_then(Value::as_str) {
                                if !description.is_empty() {
                                    description.push('\n');
                                }
                                description.push_str(&format!("Input syntax: {syntax}."));
                            }
                        }
                        chat_tools.push(json!({
                            "type": "function",
                            "function": {
                                "name": name,
                                "description": description,
                                "parameters": {
                                    "type": "object",
                                    "properties": {
                                        "input": {
                                            "type": "string",
                                            "description": "The raw freeform text payload for this custom tool."
                                        }
                                    },
                                    "required": ["input"],
                                    "additionalProperties": false
                                }
                            }
                        }));
                    }
                    other => {
                        return Err(ProtocolConversionError::unsupported(
                            Some("tools"),
                            format!(
                                "Responses built-in/unsupported tool type `{other}` cannot be converted to OpenAI Chat Completions"
                            ),
                        ));
                    }
                }
            }
        }
    }

    // 4. Input conversion (string or array of Responses input items)
    if let Some(input_val) = obj.get("input") {
        convert_responses_input(
            input_val,
            &mut messages,
            &mut custom_tools,
            &mut has_multimodal,
            &mut estimator,
        )?;
    }

    if has_multimodal {
        req_caps.uses_vision = true;
        estimator.mark_multimodal();
    }

    if let Some(parallel) = obj.get("parallel_tool_calls").and_then(Value::as_bool) {
        if parallel {
            req_caps.uses_parallel_tool_calls = true;
        }
    }

    let reasoning_effort = obj
        .get("reasoning")
        .and_then(|r| r.get("effort"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    if reasoning_effort.is_some() {
        req_caps.uses_reasoning_effort = true;
    }

    // 5. Validate against capability descriptor (if provided)
    validate_request_capabilities(
        &req_caps,
        capability,
        LlmProtocol::OpenAiChatCompletions,
        strict_mode,
    )
    .map_err(|reason| ProtocolConversionError {
        code: GatewayErrorCode::ProtocolCapabilityUnsupported,
        param: reason.param,
        message: reason.message,
    })?;

    // 6. Assemble OpenAI Chat Completions payload
    let mut chat_obj = Map::new();
    chat_obj.insert("model".to_string(), Value::String(effective_model.to_string()));
    chat_obj.insert("messages".to_string(), Value::Array(messages));
    chat_obj.insert("stream".to_string(), Value::Bool(stream));
    if stream {
        chat_obj.insert(
            "stream_options".to_string(),
            json!({ "include_usage": true }),
        );
    }

    if !chat_tools.is_empty() {
        chat_obj.insert("tools".to_string(), Value::Array(chat_tools));
    }
    if let Some(tc) = obj.get("tool_choice") {
        if let Some(mapped_tc) = convert_tool_choice(tc)? {
            chat_obj.insert("tool_choice".to_string(), mapped_tc);
        }
    }
    if let Some(parallel) = obj.get("parallel_tool_calls").and_then(Value::as_bool) {
        if !chat_obj.get("tools").is_none() {
            chat_obj.insert("parallel_tool_calls".to_string(), Value::Bool(parallel));
        }
    }
    if let Some(max_out) = obj.get("max_output_tokens").filter(|v| !v.is_null()) {
        chat_obj.insert("max_tokens".to_string(), max_out.clone());
    }
    for passthrough_key in ["temperature", "top_p", "stop", "seed", "user", "metadata"] {
        if let Some(v) = obj.get(passthrough_key).filter(|v| !v.is_null()) {
            chat_obj.insert(passthrough_key.to_string(), v.clone());
        }
    }
    if let Some(effort) = reasoning_effort {
        chat_obj.insert("reasoning_effort".to_string(), Value::String(effort));
    }
    if let Some(text_format) = root.pointer("/text/format").filter(|v| v.is_object()) {
        if let Some(rf) = convert_text_format(text_format)? {
            chat_obj.insert("response_format".to_string(), rf);
        }
    }

    let body = serde_json::to_vec(&Value::Object(chat_obj)).map_err(|e| {
        ProtocolConversionError::invalid(None, format!("failed to encode chat request: {e}"))
    })?;

    Ok(ConvertedChatRequest {
        body: Bytes::from(body),
        client_model,
        stream,
        custom_tools,
        has_multimodal,
        requirements: req_caps,
        estimator,
    })
}

fn convert_responses_input(
    input_val: &Value,
    messages: &mut Vec<Value>,
    custom_tools: &mut BTreeSet<String>,
    has_multimodal: &mut bool,
    estimator: &mut UsageEstimator,
) -> Result<(), ProtocolConversionError> {
    if let Some(text) = input_val.as_str() {
        estimator.observe_input_text(text);
        messages.push(json!({
            "role": "user",
            "content": text,
        }));
        return Ok(());
    }

    let items = input_val.as_array().ok_or_else(|| {
        ProtocolConversionError::invalid(
            Some("input"),
            "`input` must be a string or an array of input items",
        )
    })?;

    // Accumulate consecutive assistant tool calls into a single assistant message so Chat
    // Completions upstreams receive valid turn structure.
    let mut pending_tool_calls: Vec<Value> = Vec::new();
    let flush_pending_tool_calls = |messages: &mut Vec<Value>, pending: &mut Vec<Value>| {
        if pending.is_empty() {
            return;
        }
        let calls = std::mem::take(pending);
        if let Some(last) = messages.last_mut() {
            if last.get("role").and_then(Value::as_str) == Some("assistant")
                && last.get("tool_calls").is_none()
            {
                if let Some(obj) = last.as_object_mut() {
                    obj.insert("tool_calls".to_string(), Value::Array(calls));
                    return;
                }
            }
        }
        messages.push(json!({
            "role": "assistant",
            "content": Value::Null,
            "tool_calls": calls,
        }));
    };

    for item in items {
        let obj = item.as_object().ok_or_else(|| {
            ProtocolConversionError::invalid(Some("input"), "each input item must be an object")
        })?;
        let item_type = obj.get("type").and_then(Value::as_str).unwrap_or("message");
        match item_type {
            "message" => {
                flush_pending_tool_calls(messages, &mut pending_tool_calls);
                let raw_role = obj.get("role").and_then(Value::as_str).unwrap_or("user");
                let role = match raw_role {
                    "developer" => "system",
                    other => other,
                };
                let content = convert_message_content(
                    obj.get("content"),
                    has_multimodal,
                    estimator,
                )?;
                messages.push(json!({
                    "role": role,
                    "content": content,
                }));
            }
            "function_call" => {
                let call_id = obj
                    .get("call_id")
                    .or_else(|| obj.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("call_0");
                let name = obj
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        ProtocolConversionError::invalid(
                            Some("input"),
                            "function_call item missing `name`",
                        )
                    })?;
                let arguments = obj
                    .get("arguments")
                    .and_then(Value::as_str)
                    .unwrap_or("{}");
                estimator.observe_input_text(name);
                estimator.observe_input_text(arguments);
                pending_tool_calls.push(json!({
                    "id": call_id,
                    "type": "function",
                    "function": {
                        "name": name,
                        "arguments": arguments,
                    }
                }));
            }
            "custom_tool_call" => {
                let call_id = obj
                    .get("call_id")
                    .or_else(|| obj.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("call_0");
                let name = obj
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        ProtocolConversionError::invalid(
                            Some("input"),
                            "custom_tool_call item missing `name`",
                        )
                    })?;
                custom_tools.insert(name.to_string());
                let raw_input = obj.get("input").and_then(Value::as_str).unwrap_or("");
                estimator.observe_input_text(name);
                estimator.observe_input_text(raw_input);
                let wrapped_args = json!({ "input": raw_input }).to_string();
                pending_tool_calls.push(json!({
                    "id": call_id,
                    "type": "function",
                    "function": {
                        "name": name,
                        "arguments": wrapped_args,
                    }
                }));
            }
            "function_call_output" | "custom_tool_call_output" => {
                flush_pending_tool_calls(messages, &mut pending_tool_calls);
                let call_id = obj
                    .get("call_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        ProtocolConversionError::invalid(
                            Some("input"),
                            "tool output item missing `call_id`",
                        )
                    })?;
                let output_str = match obj.get("output") {
                    Some(Value::String(s)) => s.clone(),
                    Some(Value::Null) | None => String::new(),
                    Some(other) => other.to_string(),
                };
                estimator.observe_input_text(&output_str);
                messages.push(json!({
                    "role": "tool",
                    "tool_call_id": call_id,
                    "content": output_str,
                }));
            }
            "reasoning" => {
                // Historical reasoning summaries / encrypted reasoning blobs are safe to omit
                // when targeting stateless Chat Completions upstreams.
            }
            "item_reference" => {
                return Err(ProtocolConversionError::unsupported(
                    Some("input"),
                    "item_reference requires stateful OpenAI Responses store and is unsupported on Chat Completions upstreams",
                ));
            }
            other => {
                return Err(ProtocolConversionError::unsupported(
                    Some("input"),
                    format!("unsupported Responses input item type `{other}`"),
                ));
            }
        }
    }

    flush_pending_tool_calls(messages, &mut pending_tool_calls);
    Ok(())
}

fn convert_message_content(
    content: Option<&Value>,
    has_multimodal: &mut bool,
    estimator: &mut UsageEstimator,
) -> Result<Value, ProtocolConversionError> {
    let Some(content) = content else {
        return Ok(Value::String(String::new()));
    };
    if let Some(s) = content.as_str() {
        estimator.observe_input_text(s);
        return Ok(Value::String(s.to_string()));
    }
    let Some(parts) = content.as_array() else {
        return Ok(content.clone());
    };

    let mut out_parts: Vec<Value> = Vec::with_capacity(parts.len());
    let mut all_plain_text = true;
    let mut joined_text = String::new();

    for part in parts {
        let Some(pobj) = part.as_object() else {
            continue;
        };
        let ptype = pobj.get("type").and_then(Value::as_str).unwrap_or("text");
        match ptype {
            "input_text" | "output_text" | "text" => {
                let text = pobj.get("text").and_then(Value::as_str).unwrap_or("");
                estimator.observe_input_text(text);
                if !joined_text.is_empty() && !text.is_empty() {
                    joined_text.push('\n');
                }
                joined_text.push_str(text);
                out_parts.push(json!({
                    "type": "text",
                    "text": text,
                }));
            }
            "input_image" | "image_url" => {
                all_plain_text = false;
                *has_multimodal = true;
                let url = pobj
                    .get("image_url")
                    .and_then(|v| v.as_str().or_else(|| v.get("url").and_then(Value::as_str)))
                    .ok_or_else(|| {
                        ProtocolConversionError::invalid(
                            Some("input"),
                            "input_image part missing `image_url`",
                        )
                    })?;
                let mut img_obj = Map::new();
                img_obj.insert("url".to_string(), Value::String(url.to_string()));
                if let Some(detail) = pobj.get("detail").and_then(Value::as_str) {
                    img_obj.insert("detail".to_string(), Value::String(detail.to_string()));
                }
                out_parts.push(json!({
                    "type": "image_url",
                    "image_url": Value::Object(img_obj),
                }));
            }
            "input_audio" | "input_file" => {
                *has_multimodal = true;
                return Err(ProtocolConversionError::unsupported(
                    Some("input"),
                    format!("content part type `{ptype}` is unsupported on OpenAI Chat Completions conversion"),
                ));
            }
            _ => {
                all_plain_text = false;
                out_parts.push(part.clone());
            }
        }
    }

    if all_plain_text {
        Ok(Value::String(joined_text))
    } else {
        Ok(Value::Array(out_parts))
    }
}

fn convert_tool_choice(tc: &Value) -> Result<Option<Value>, ProtocolConversionError> {
    if tc.is_null() {
        return Ok(None);
    }
    if let Some(s) = tc.as_str() {
        return Ok(Some(Value::String(s.to_string())));
    }
    let Some(obj) = tc.as_object() else {
        return Ok(Some(tc.clone()));
    };
    let tc_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
    match tc_type {
        "function" | "custom" => {
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .or_else(|| {
                    obj.get("function")
                        .and_then(|f| f.get("name"))
                        .and_then(Value::as_str)
                })
                .ok_or_else(|| {
                    ProtocolConversionError::invalid(
                        Some("tool_choice"),
                        "tool_choice object missing `name`",
                    )
                })?;
            Ok(Some(json!({
                "type": "function",
                "function": { "name": name },
            })))
        }
        other => Err(ProtocolConversionError::unsupported(
            Some("tool_choice"),
            format!("unsupported tool_choice type `{other}`"),
        )),
    }
}

fn convert_text_format(fmt_obj: &Value) -> Result<Option<Value>, ProtocolConversionError> {
    let ftype = fmt_obj
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("text");
    match ftype {
        "text" => Ok(None),
        "json_object" => Ok(Some(json!({ "type": "json_object" }))),
        "json_schema" => {
            let mut js = Map::new();
            if let Some(name) = fmt_obj.get("name") {
                js.insert("name".to_string(), name.clone());
            }
            if let Some(schema) = fmt_obj.get("schema") {
                js.insert("schema".to_string(), schema.clone());
            }
            if let Some(strict) = fmt_obj.get("strict") {
                js.insert("strict".to_string(), strict.clone());
            }
            Ok(Some(json!({
                "type": "json_schema",
                "json_schema": Value::Object(js),
            })))
        }
        other => Err(ProtocolConversionError::unsupported(
            Some("text.format"),
            format!("unsupported text.format type `{other}`"),
        )),
    }
}

/// Non-streaming Chat Completions JSON -> Responses API JSON result.
#[derive(Debug, Clone)]
pub struct ConvertedResponsesBody {
    pub body: Bytes,
    pub usage: Option<TokenUsage>,
    pub output_text_for_estimation: String,
    pub status: String,
}

/// Unwraps a Codex freeform custom tool JSON argument `{"input": "..."}` back into raw text.
fn unwrap_custom_tool_input(raw_args: &str) -> String {
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw_args) {
        if let Some(Value::String(s)) = map.get("input") {
            return s.clone();
        }
    }
    raw_args.to_string()
}

fn format_responses_usage(usage: Option<&TokenUsage>) -> Value {
    let Some(u) = usage else {
        return Value::Null;
    };
    let input = u.prompt_tokens.unwrap_or(0);
    let output = u.completion_tokens.unwrap_or(0);
    let total = u.total_tokens.unwrap_or_else(|| input.saturating_add(output));
    json!({
        "input_tokens": input,
        "input_tokens_details": {
            "cached_tokens": u.cache_hit_tokens.unwrap_or(0),
        },
        "output_tokens": output,
        "output_tokens_details": {
            "reasoning_tokens": u.reasoning_tokens.unwrap_or(0),
        },
        "total_tokens": total,
    })
}

/// Converts a non-streaming OpenAI Chat Completions response into an OpenAI Responses JSON payload.
pub fn convert_chat_response_to_responses(
    raw: &[u8],
    response_id: &str,
    client_model: &str,
    custom_tools: &BTreeSet<String>,
) -> Result<ConvertedResponsesBody, ProtocolConversionError> {
    let val: Value = serde_json::from_slice(raw).map_err(|e| {
        ProtocolConversionError::invalid(None, format!("invalid upstream chat response JSON: {e}"))
    })?;

    let created = val.get("created").and_then(Value::as_u64).unwrap_or(0);
    let upstream_usage = parse_usage_from_json_value(&val);
    let choice = val
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first());

    let finish_reason = choice
        .and_then(|c| c.get("finish_reason"))
        .and_then(Value::as_str)
        .unwrap_or("stop");
    let status = match finish_reason {
        "length" | "content_filter" => "incomplete",
        _ => "completed",
    };

    let mut output_items: Vec<Value> = Vec::new();
    let mut output_text_for_estimation = String::new();

    if let Some(msg) = choice.and_then(|c| c.get("message")) {
        if let Some(reasoning) = msg
            .get("reasoning_content")
            .or_else(|| msg.get("reasoning"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            let out_idx = output_items.len();
            output_text_for_estimation.push_str(reasoning);
            output_items.push(json!({
                "id": format!("rs_{response_id}_{out_idx}"),
                "type": "reasoning",
                "status": "completed",
                "summary": [{
                    "type": "summary_text",
                    "text": reasoning,
                }],
            }));
        }

        if let Some(content) = msg
            .get("content")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            let out_idx = output_items.len();
            output_text_for_estimation.push_str(content);
            output_items.push(json!({
                "id": format!("msg_{response_id}_{out_idx}"),
                "type": "message",
                "status": "completed",
                "role": "assistant",
                "content": [{
                    "type": "output_text",
                    "text": content,
                    "annotations": [],
                }],
            }));
        }

        if let Some(tool_calls) = msg.get("tool_calls").and_then(Value::as_array) {
            for (idx, tc) in tool_calls.iter().enumerate() {
                let out_idx = output_items.len();
                let call_id = tc
                    .get("id")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| format!("call_{response_id}_{idx}"));
                let name = tc
                    .pointer("/function/name")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let raw_args = tc
                    .pointer("/function/arguments")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                output_text_for_estimation.push_str(raw_args);
                if custom_tools.contains(name) {
                    let unwrapped = unwrap_custom_tool_input(raw_args);
                    output_items.push(json!({
                        "id": format!("ct_{response_id}_{out_idx}"),
                        "type": "custom_tool_call",
                        "status": "completed",
                        "call_id": call_id,
                        "name": name,
                        "input": unwrapped,
                    }));
                } else {
                    output_items.push(json!({
                        "id": format!("fc_{response_id}_{out_idx}"),
                        "type": "function_call",
                        "status": "completed",
                        "call_id": call_id,
                        "name": name,
                        "arguments": raw_args,
                    }));
                }
            }
        }
    }

    let response_json = json!({
        "id": response_id,
        "object": "response",
        "created_at": created,
        "status": status,
        "model": client_model,
        "output": output_items,
        "usage": format_responses_usage(upstream_usage.as_ref()),
    });

    let body = serde_json::to_vec(&response_json).map_err(|e| {
        ProtocolConversionError::invalid(None, format!("failed to serialize response: {e}"))
    })?;

    Ok(ConvertedResponsesBody {
        body: Bytes::from(body),
        usage: upstream_usage,
        output_text_for_estimation,
        status: status.to_string(),
    })
}

/// Incremental JSON string extractor for `{"input":"..."}` used to stream Codex freeform custom
/// tool arguments as `response.custom_tool_call_input.delta` without waiting for stream end.
#[derive(Debug, Default)]
struct CustomInputJsonExtractor {
    raw_buf: String,
    state: CustomExtractState,
    emitted_any: bool,
    fallback_raw: bool,
    emitted_len: usize,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum CustomExtractState {
    #[default]
    SeekingValueStart,
    InString,
    InEscape,
    InUnicode(u16, u8),
    Done,
}

impl CustomInputJsonExtractor {
    fn push(&mut self, fragment: &str) -> String {
        self.raw_buf.push_str(fragment);
        if self.fallback_raw {
            let delta = self.raw_buf[self.emitted_len..].to_string();
            self.emitted_len = self.raw_buf.len();
            return delta;
        }
        let mut out = String::new();
        if self.state == CustomExtractState::SeekingValueStart {
            // Wait until we see `"input"` followed by `:` and opening `"`.
            let trimmed = self.raw_buf.trim_start();
            if !trimmed.is_empty() && !trimmed.starts_with('{') {
                // Upstream did not wrap in JSON object — stream raw text directly.
                self.fallback_raw = true;
                let delta = self.raw_buf[self.emitted_len..].to_string();
                self.emitted_len = self.raw_buf.len();
                return delta;
            }
            if let Some(key_pos) = self.raw_buf.find("\"input\"") {
                let after_key = &self.raw_buf[key_pos + 7..];
                if let Some(colon_pos) = after_key.find(':') {
                    let after_colon = &after_key[colon_pos + 1..];
                    if let Some(quote_pos) = after_colon.find('"') {
                        let start_idx = key_pos + 7 + colon_pos + 1 + quote_pos + 1;
                        self.emitted_len = start_idx;
                        self.state = CustomExtractState::InString;
                    }
                }
            }
        }
        if matches!(
            self.state,
            CustomExtractState::InString
                | CustomExtractState::InEscape
                | CustomExtractState::InUnicode(_, _)
        ) {
            let slice = &self.raw_buf[self.emitted_len..];
            let mut consumed = 0usize;
            for (idx, ch) in slice.char_indices() {
                consumed = idx + ch.len_utf8();
                match self.state {
                    CustomExtractState::InString => match ch {
                        '"' => {
                            self.state = CustomExtractState::Done;
                            break;
                        }
                        '\\' => {
                            self.state = CustomExtractState::InEscape;
                        }
                        other => {
                            out.push(other);
                            self.emitted_any = true;
                        }
                    },
                    CustomExtractState::InEscape => {
                        match ch {
                            '"' => out.push('"'),
                            '\\' => out.push('\\'),
                            '/' => out.push('/'),
                            'b' => out.push('\u{0008}'),
                            'f' => out.push('\u{000C}'),
                            'n' => out.push('\n'),
                            'r' => out.push('\r'),
                            't' => out.push('\t'),
                            'u' => {
                                self.state = CustomExtractState::InUnicode(0, 0);
                                continue;
                            }
                            other => out.push(other),
                        }
                        self.emitted_any = true;
                        self.state = CustomExtractState::InString;
                    }
                    CustomExtractState::InUnicode(acc, digits) => {
                        if let Some(d) = ch.to_digit(16) {
                            let next = (acc << 4) | (d as u16);
                            if digits == 3 {
                                if let Some(decoded) = char::from_u32(u32::from(next)) {
                                    out.push(decoded);
                                    self.emitted_any = true;
                                }
                                self.state = CustomExtractState::InString;
                            } else {
                                self.state = CustomExtractState::InUnicode(next, digits + 1);
                            }
                        } else {
                            self.state = CustomExtractState::InString;
                        }
                    }
                    _ => break,
                }
            }
            self.emitted_len += consumed;
        }
        out
    }

    fn final_input(&self) -> String {
        unwrap_custom_tool_input(&self.raw_buf)
    }
}

#[derive(Debug)]
struct ActiveToolCall {
    output_index: usize,
    item_id: String,
    call_id: String,
    name: String,
    is_custom: bool,
    args_buf: String,
    custom_extractor: CustomInputJsonExtractor,
    added_emitted: bool,
    closed: bool,
}

/// Incremental SSE state machine: consumes OpenAI Chat Completions SSE byte chunks and yields
/// OpenAI Responses API SSE frames.
#[derive(Debug)]
pub struct ChatToResponsesSseConverter {
    response_id: String,
    model: String,
    custom_tools: BTreeSet<String>,
    line_buf: Vec<u8>,
    event_data: String,
    sequence_number: u64,
    started: bool,
    terminated: bool,
    saw_done: bool,
    finish_reason: Option<String>,
    protocol_complete: bool,
    terminal_failed: bool,
    created_at: u64,
    next_output_index: usize,

    // Reasoning item state
    reasoning_index: Option<usize>,
    reasoning_item_id: Option<String>,
    reasoning_text: String,
    reasoning_closed: bool,

    // Assistant text message item state
    message_index: Option<usize>,
    message_item_id: Option<String>,
    message_text: String,
    message_closed: bool,

    // Tool calls indexed by Chat `delta.tool_calls[i].index`
    tool_calls: BTreeMap<usize, ActiveToolCall>,

    // Completed output items for final `response.completed` summary
    completed_items: Vec<Value>,

    // Usage tracking
    upstream_usage: Option<TokenUsage>,
    estimator: UsageEstimator,
}

impl ChatToResponsesSseConverter {
    pub fn new(
        response_id: impl Into<String>,
        model: impl Into<String>,
        custom_tools: BTreeSet<String>,
        estimator: UsageEstimator,
    ) -> Self {
        Self {
            response_id: response_id.into(),
            model: model.into(),
            custom_tools,
            line_buf: Vec::new(),
            event_data: String::new(),
            sequence_number: 0,
            started: false,
            terminated: false,
            saw_done: false,
            finish_reason: None,
            protocol_complete: false,
            terminal_failed: false,
            created_at: 0,
            next_output_index: 0,
            reasoning_index: None,
            reasoning_item_id: None,
            reasoning_text: String::new(),
            reasoning_closed: false,
            message_index: None,
            message_item_id: None,
            message_text: String::new(),
            message_closed: false,
            tool_calls: BTreeMap::new(),
            completed_items: Vec::new(),
            upstream_usage: None,
            estimator,
        }
    }

    pub fn push_chunk(&mut self, chunk: &[u8]) -> Vec<Bytes> {
        let mut out = Vec::new();
        if self.terminated {
            return out;
        }
        for &b in chunk {
            if b == b'\n' {
                let line = std::mem::take(&mut self.line_buf);
                self.handle_line(&line, &mut out);
            } else if b != b'\r' {
                if self.line_buf.len() < 4 * 1024 * 1024 {
                    self.line_buf.push(b);
                }
            }
        }
        out
    }

    /// Finalizes the stream upon upstream EOF.
    ///
    /// IMPORTANT invariant: if upstream closed cleanly without `finish_reason` and without `[DONE]`,
    /// this does NOT emit `response.completed` and keeps `protocol_complete() == false`, emitting
    /// `response.incomplete` instead so callers never mistake truncation for a full answer.
    pub fn finish(&mut self) -> Vec<Bytes> {
        let mut out = Vec::new();
        if self.terminated {
            return out;
        }
        if !self.line_buf.is_empty() {
            let line = std::mem::take(&mut self.line_buf);
            self.handle_line(&line, &mut out);
        }
        if !self.event_data.is_empty() {
            self.flush_sse_event(&mut out);
        }
        if !self.terminated {
            self.emit_terminal(&mut out);
        }
        out
    }

    /// Immediately aborts the stream with a non-retryable `event: response.failed` SSE frame
    /// (used by output content guard).
    pub fn emit_policy_violation(&mut self, message: &str) -> Bytes {
        self.terminated = true;
        self.protocol_complete = true;
        self.terminal_failed = true;
        render_responses_failed_sse(
            &self.response_id,
            &self.model,
            GatewayErrorCode::ContentPolicyViolation,
            message,
            self.upstream_usage.as_ref(),
        )
    }

    pub fn protocol_complete(&self) -> bool {
        self.protocol_complete
    }

    pub fn terminal_failed(&self) -> bool {
        self.terminal_failed
    }

    pub fn resolved_usage(&self) -> ResolvedUsage {
        self.estimator
            .resolve(self.upstream_usage.clone(), self.protocol_complete)
    }

    fn next_seq(&mut self) -> u64 {
        let s = self.sequence_number;
        self.sequence_number += 1;
        s
    }

    fn emit_event(&mut self, event_name: &str, mut payload: Value, out: &mut Vec<Bytes>) {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("type".to_string(), Value::String(event_name.to_string()));
            obj.insert("sequence_number".to_string(), json!(self.next_seq()));
        }
        let mut s = String::with_capacity(64 + event_name.len());
        s.push_str("event: ");
        s.push_str(event_name);
        s.push_str("\ndata: ");
        s.push_str(&payload.to_string());
        s.push_str("\n\n");
        out.push(Bytes::from(s));
    }

    fn ensure_started(&mut self, out: &mut Vec<Bytes>) {
        if self.started {
            return;
        }
        self.started = true;
        let base_resp = json!({
            "id": self.response_id,
            "object": "response",
            "created_at": self.created_at,
            "status": "in_progress",
            "model": self.model,
            "output": [],
            "usage": Value::Null,
        });
        self.emit_event(
            "response.created",
            json!({ "response": base_resp }),
            out,
        );
        self.emit_event(
            "response.in_progress",
            json!({ "response": {
                "id": self.response_id,
                "object": "response",
                "created_at": self.created_at,
                "status": "in_progress",
                "model": self.model,
                "output": [],
                "usage": Value::Null,
            }}),
            out,
        );
    }

    fn handle_line(&mut self, raw_line: &[u8], out: &mut Vec<Bytes>) {
        let line = String::from_utf8_lossy(raw_line);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            self.flush_sse_event(out);
            return;
        }
        if let Some(data) = trimmed.strip_prefix("data:") {
            let d = data.trim();
            if !self.event_data.is_empty() {
                self.event_data.push('\n');
            }
            self.event_data.push_str(d);
        }
    }

    fn flush_sse_event(&mut self, out: &mut Vec<Bytes>) {
        if self.terminated {
            self.event_data.clear();
            return;
        }
        let data = std::mem::take(&mut self.event_data);
        let trimmed = data.trim();
        if trimmed.is_empty() {
            return;
        }
        if trimmed == "[DONE]" {
            self.saw_done = true;
            if self.started {
                self.emit_terminal(out);
            }
            return;
        }

        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            return;
        };

        if self.created_at == 0 {
            if let Some(c) = val.get("created").and_then(Value::as_u64) {
                self.created_at = c;
            }
        }

        if let Some(u) = parse_usage_from_json_value(&val) {
            self.upstream_usage
                .get_or_insert_with(TokenUsage::default)
                .merge_from(u);
        }

        self.ensure_started(out);

        let Some(choices) = val.get("choices").and_then(Value::as_array) else {
            return;
        };
        let Some(choice) = choices.first() else {
            return;
        };

        if let Some(delta) = choice.get("delta") {
            // 1. Reasoning delta
            if let Some(reasoning) = delta
                .get("reasoning_content")
                .or_else(|| delta.get("reasoning"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                self.estimator.observe_output_text(reasoning);
                self.push_reasoning_delta(reasoning, out);
            }

            // 2. Content text delta
            if let Some(content) = delta
                .get("content")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                self.close_reasoning_if_open(out);
                self.estimator.observe_output_text(content);
                self.push_text_delta(content, out);
            }

            // 3. Tool call deltas
            if let Some(tcs) = delta.get("tool_calls").and_then(Value::as_array) {
                self.close_reasoning_if_open(out);
                self.close_message_if_open(out);
                for tc in tcs {
                    self.push_tool_call_delta(tc, out);
                }
            }
        }

        if let Some(reason) = choice
            .get("finish_reason")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            self.finish_reason = Some(reason.to_string());
        }
    }

    fn push_reasoning_delta(&mut self, delta: &str, out: &mut Vec<Bytes>) {
        let (out_idx, item_id) = match (self.reasoning_index, self.reasoning_item_id.clone()) {
            (Some(idx), Some(id)) => (idx, id),
            _ => {
                let idx = self.next_output_index;
                self.next_output_index += 1;
                let id = format!("rs_{}_{}", self.response_id, idx);
                self.reasoning_index = Some(idx);
                self.reasoning_item_id = Some(id.clone());
                self.emit_event(
                    "response.output_item.added",
                    json!({
                        "output_index": idx,
                        "item": {
                            "id": id,
                            "type": "reasoning",
                            "status": "in_progress",
                            "summary": [],
                        }
                    }),
                    out,
                );
                self.emit_event(
                    "response.reasoning_summary_part.added",
                    json!({
                        "item_id": id,
                        "output_index": idx,
                        "summary_index": 0,
                        "part": {
                            "type": "summary_text",
                            "text": "",
                        }
                    }),
                    out,
                );
                (idx, id)
            }
        };
        self.reasoning_text.push_str(delta);
        self.emit_event(
            "response.reasoning_summary_text.delta",
            json!({
                "item_id": item_id,
                "output_index": out_idx,
                "summary_index": 0,
                "delta": delta,
            }),
            out,
        );
    }

    fn close_reasoning_if_open(&mut self, out: &mut Vec<Bytes>) {
        if self.reasoning_closed {
            return;
        }
        let (Some(idx), Some(id)) = (self.reasoning_index, self.reasoning_item_id.clone()) else {
            return;
        };
        self.reasoning_closed = true;
        let full = self.reasoning_text.clone();
        self.emit_event(
            "response.reasoning_summary_text.done",
            json!({
                "item_id": id,
                "output_index": idx,
                "summary_index": 0,
                "text": full,
            }),
            out,
        );
        self.emit_event(
            "response.reasoning_summary_part.done",
            json!({
                "item_id": id,
                "output_index": idx,
                "summary_index": 0,
                "part": {
                    "type": "summary_text",
                    "text": full,
                }
            }),
            out,
        );
        let item = json!({
            "id": id,
            "type": "reasoning",
            "status": "completed",
            "summary": [{
                "type": "summary_text",
                "text": full,
            }],
        });
        self.completed_items.push(item.clone());
        self.emit_event(
            "response.output_item.done",
            json!({
                "output_index": idx,
                "item": item,
            }),
            out,
        );
    }

    fn push_text_delta(&mut self, delta: &str, out: &mut Vec<Bytes>) {
        let (out_idx, item_id) = match (self.message_index, self.message_item_id.clone()) {
            (Some(idx), Some(id)) => (idx, id),
            _ => {
                let idx = self.next_output_index;
                self.next_output_index += 1;
                let id = format!("msg_{}_{}", self.response_id, idx);
                self.message_index = Some(idx);
                self.message_item_id = Some(id.clone());
                self.emit_event(
                    "response.output_item.added",
                    json!({
                        "output_index": idx,
                        "item": {
                            "id": id,
                            "type": "message",
                            "status": "in_progress",
                            "role": "assistant",
                            "content": [],
                        }
                    }),
                    out,
                );
                self.emit_event(
                    "response.content_part.added",
                    json!({
                        "item_id": id,
                        "output_index": idx,
                        "content_index": 0,
                        "part": {
                            "type": "output_text",
                            "text": "",
                            "annotations": [],
                        }
                    }),
                    out,
                );
                (idx, id)
            }
        };
        self.message_text.push_str(delta);
        self.emit_event(
            "response.output_text.delta",
            json!({
                "item_id": item_id,
                "output_index": out_idx,
                "content_index": 0,
                "delta": delta,
            }),
            out,
        );
    }

    fn close_message_if_open(&mut self, out: &mut Vec<Bytes>) {
        if self.message_closed {
            return;
        }
        let (Some(idx), Some(id)) = (self.message_index, self.message_item_id.clone()) else {
            return;
        };
        self.message_closed = true;
        let full = self.message_text.clone();
        self.emit_event(
            "response.output_text.done",
            json!({
                "item_id": id,
                "output_index": idx,
                "content_index": 0,
                "text": full,
            }),
            out,
        );
        self.emit_event(
            "response.content_part.done",
            json!({
                "item_id": id,
                "output_index": idx,
                "content_index": 0,
                "part": {
                    "type": "output_text",
                    "text": full,
                    "annotations": [],
                }
            }),
            out,
        );
        let item = json!({
            "id": id,
            "type": "message",
            "status": "completed",
            "role": "assistant",
            "content": [{
                "type": "output_text",
                "text": full,
                "annotations": [],
            }],
        });
        self.completed_items.push(item.clone());
        self.emit_event(
            "response.output_item.done",
            json!({
                "output_index": idx,
                "item": item,
            }),
            out,
        );
    }

    fn push_tool_call_delta(&mut self, tc: &Value, out: &mut Vec<Bytes>) {
        let tc_index = tc.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
        let id_opt = tc.get("id").and_then(Value::as_str);
        let name_opt = tc.pointer("/function/name").and_then(Value::as_str);
        let args_opt = tc.pointer("/function/arguments").and_then(Value::as_str);

        if let Some(args) = args_opt {
            self.estimator.observe_output_text(args);
        }

        if !self.tool_calls.contains_key(&tc_index) {
            let output_index = self.next_output_index;
            self.next_output_index += 1;
            let call_id = id_opt
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("call_{}_{}", self.response_id, tc_index));
            let item_id = format!("fc_{}_{}", self.response_id, output_index);
            self.tool_calls.insert(
                tc_index,
                ActiveToolCall {
                    output_index,
                    item_id,
                    call_id,
                    name: String::new(),
                    is_custom: false,
                    args_buf: String::new(),
                    custom_extractor: CustomInputJsonExtractor::default(),
                    added_emitted: false,
                    closed: false,
                },
            );
        }

        let mut pending_added: Option<(usize, Value)> = None;
        let mut pending_delta: Option<(&'static str, Value)> = None;

        if let Some(entry) = self.tool_calls.get_mut(&tc_index) {
            if let Some(id) = id_opt {
                if !id.is_empty() {
                    entry.call_id = id.to_string();
                }
            }
            if let Some(name) = name_opt {
                if !name.is_empty() {
                    entry.name.push_str(name);
                    entry.is_custom = self.custom_tools.contains(&entry.name);
                    if entry.is_custom && !entry.added_emitted {
                        entry.item_id = format!("ct_{}_{}", self.response_id, entry.output_index);
                    }
                }
            }
            if !entry.added_emitted && !entry.name.is_empty() {
                entry.added_emitted = true;
                let item = if entry.is_custom {
                    json!({
                        "id": entry.item_id,
                        "type": "custom_tool_call",
                        "status": "in_progress",
                        "call_id": entry.call_id,
                        "name": entry.name,
                        "input": "",
                    })
                } else {
                    json!({
                        "id": entry.item_id,
                        "type": "function_call",
                        "status": "in_progress",
                        "call_id": entry.call_id,
                        "name": entry.name,
                        "arguments": "",
                    })
                };
                pending_added = Some((entry.output_index, item));
            }
            if let Some(args) = args_opt {
                if !args.is_empty() {
                    entry.args_buf.push_str(args);
                    if entry.is_custom {
                        let extracted = entry.custom_extractor.push(args);
                        if !extracted.is_empty() {
                            pending_delta = Some((
                                "response.custom_tool_call_input.delta",
                                json!({
                                    "item_id": entry.item_id,
                                    "output_index": entry.output_index,
                                    "delta": extracted,
                                }),
                            ));
                        }
                    } else {
                        pending_delta = Some((
                            "response.function_call_arguments.delta",
                            json!({
                                "item_id": entry.item_id,
                                "output_index": entry.output_index,
                                "delta": args,
                            }),
                        ));
                    }
                }
            }
        }

        if let Some((output_index, item)) = pending_added {
            self.emit_event(
                "response.output_item.added",
                json!({ "output_index": output_index, "item": item }),
                out,
            );
        }
        if let Some((ev, payload)) = pending_delta {
            self.emit_event(ev, payload, out);
        }
    }

    fn close_all_tool_calls(&mut self, out: &mut Vec<Bytes>) {
        let keys: Vec<usize> = self.tool_calls.keys().copied().collect();
        for key in keys {
            let events = {
                let Some(entry) = self.tool_calls.get_mut(&key) else {
                    continue;
                };
                if entry.closed {
                    continue;
                }
                entry.closed = true;
                let mut evs: Vec<(&'static str, Value)> = Vec::new();
                if !entry.added_emitted {
                    entry.added_emitted = true;
                    let init_item = if entry.is_custom {
                        json!({
                            "id": entry.item_id,
                            "type": "custom_tool_call",
                            "status": "in_progress",
                            "call_id": entry.call_id,
                            "name": entry.name,
                            "input": "",
                        })
                    } else {
                        json!({
                            "id": entry.item_id,
                            "type": "function_call",
                            "status": "in_progress",
                            "call_id": entry.call_id,
                            "name": entry.name,
                            "arguments": "",
                        })
                    };
                    evs.push((
                        "response.output_item.added",
                        json!({ "output_index": entry.output_index, "item": init_item }),
                    ));
                }

                let final_item = if entry.is_custom {
                    let final_input = entry.custom_extractor.final_input();
                    evs.push((
                        "response.custom_tool_call_input.done",
                        json!({
                            "item_id": entry.item_id,
                            "output_index": entry.output_index,
                            "input": final_input,
                        }),
                    ));
                    json!({
                        "id": entry.item_id,
                        "type": "custom_tool_call",
                        "status": "completed",
                        "call_id": entry.call_id,
                        "name": entry.name,
                        "input": final_input,
                    })
                } else {
                    evs.push((
                        "response.function_call_arguments.done",
                        json!({
                            "item_id": entry.item_id,
                            "output_index": entry.output_index,
                            "arguments": entry.args_buf,
                        }),
                    ));
                    json!({
                        "id": entry.item_id,
                        "type": "function_call",
                        "status": "completed",
                        "call_id": entry.call_id,
                        "name": entry.name,
                        "arguments": entry.args_buf,
                    })
                };
                evs.push((
                    "response.output_item.done",
                    json!({
                        "output_index": entry.output_index,
                        "item": final_item.clone(),
                    }),
                ));
                (evs, final_item)
            };
            for (ev_name, payload) in events.0 {
                self.emit_event(ev_name, payload, out);
            }
            self.completed_items.push(events.1);
        }
    }

    fn emit_terminal(&mut self, out: &mut Vec<Bytes>) {
        if self.terminated {
            return;
        }
        self.terminated = true;

        self.close_reasoning_if_open(out);
        self.close_message_if_open(out);
        self.close_all_tool_calls(out);

        let has_valid_terminal = self.saw_done || self.finish_reason.is_some();
        if !has_valid_terminal {
            // Bare TCP EOF without finish_reason or [DONE]: truncated stream!
            self.protocol_complete = false;
            self.estimator.mark_truncated();
            if self.started {
                let items = self.completed_items.clone();
                let usage = format_responses_usage(self.upstream_usage.as_ref());
                self.emit_event(
                    "response.incomplete",
                    json!({
                        "response": {
                            "id": self.response_id,
                            "object": "response",
                            "created_at": self.created_at,
                            "status": "incomplete",
                            "incomplete_details": { "reason": "upstream_stream_truncated" },
                            "model": self.model,
                            "output": items,
                            "usage": usage,
                        }
                    }),
                    out,
                );
            }
            return;
        }

        self.protocol_complete = true;

        if self.finish_reason.as_deref() == Some("content_filter") {
            self.terminal_failed = true;
            out.push(render_responses_failed_sse(
                &self.response_id,
                &self.model,
                GatewayErrorCode::ContentPolicyViolation,
                "upstream stopped generation due to content_filter",
                self.upstream_usage.as_ref(),
            ));
            return;
        }

        let is_incomplete = self.finish_reason.as_deref() == Some("length");
        let (event_name, status) = if is_incomplete {
            ("response.incomplete", "incomplete")
        } else {
            ("response.completed", "completed")
        };
        let items = self.completed_items.clone();
        let usage = format_responses_usage(self.upstream_usage.as_ref());
        let mut resp = json!({
            "id": self.response_id,
            "object": "response",
            "created_at": self.created_at,
            "status": status,
            "model": self.model,
            "output": items,
            "usage": usage,
        });
        if is_incomplete {
            resp["incomplete_details"] = json!({ "reason": "max_output_tokens" });
        }
        self.emit_event(event_name, json!({ "response": resp }), out);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage::UsageSource;

    fn parse_sse_frames(chunks: &[Bytes]) -> Vec<(String, Value)> {
        let mut joined = String::new();
        for c in chunks {
            joined.push_str(std::str::from_utf8(c).unwrap());
        }
        let mut frames = Vec::new();
        for block in joined.split("\n\n") {
            let block = block.trim();
            if block.is_empty() {
                continue;
            }
            let mut ev = String::new();
            let mut data = String::new();
            for line in block.lines() {
                if let Some(e) = line.strip_prefix("event:") {
                    ev = e.trim().to_string();
                } else if let Some(d) = line.strip_prefix("data:") {
                    data.push_str(d.trim());
                }
            }
            if !data.is_empty() {
                frames.push((ev, serde_json::from_str(&data).expect("valid SSE JSON")));
            }
        }
        frames
    }

    #[test]
    fn golden_rejects_previous_response_id_with_protocol_capability_unsupported() {
        let req = json!({
            "model": "asset-qwen3",
            "previous_response_id": "resp_prev_001",
            "input": "continue"
        });
        let err = convert_responses_request_to_chat(
            &serde_json::to_vec(&req).unwrap(),
            Some("qwen3-coder"),
            None,
            true,
        )
        .expect_err("must reject previous_response_id");
        assert_eq!(err.code, GatewayErrorCode::ProtocolCapabilityUnsupported);
        assert_eq!(err.param.as_deref(), Some("previous_response_id"));
    }

    #[test]
    fn golden_codex_request_with_instructions_function_and_freeform_apply_patch() {
        let req = json!({
            "model": "codex-asset",
            "instructions": "You are Codex.",
            "stream": true,
            "reasoning": { "effort": "high" },
            "max_output_tokens": 2048,
            "tools": [
                {
                    "type": "function",
                    "name": "shell",
                    "description": "Run shell command",
                    "parameters": {
                        "type": "object",
                        "properties": { "cmd": { "type": "string" } },
                        "required": ["cmd"]
                    }
                },
                {
                    "type": "custom",
                    "name": "apply_patch",
                    "description": "Apply a unified patch",
                    "format": { "type": "grammar", "syntax": "lark", "definition": "..." }
                }
            ],
            "input": [
                { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "Fix bug" }] },
                { "type": "custom_tool_call", "call_id": "call_p1", "name": "apply_patch", "input": "*** Begin Patch\n*** End Patch" },
                { "type": "custom_tool_call_output", "call_id": "call_p1", "output": "ok" }
            ]
        });

        let mut cap = ModelCapabilityDescriptor::default_openai_chat("qwen3-coder");
        cap.supports_reasoning_effort = true;

        let converted = convert_responses_request_to_chat(
            &serde_json::to_vec(&req).unwrap(),
            Some("qwen3-coder"),
            Some(&cap),
            true,
        )
        .expect("conversion succeeds");

        assert!(converted.stream);
        assert!(converted.custom_tools.contains("apply_patch"));
        let chat: Value = serde_json::from_slice(&converted.body).unwrap();
        assert_eq!(chat["model"], "qwen3-coder");
        assert_eq!(chat["stream"], true);
        assert_eq!(chat["stream_options"]["include_usage"], true);
        assert_eq!(chat["max_tokens"], 2048);
        assert_eq!(chat["reasoning_effort"], "high");
        assert_eq!(chat["messages"][0]["role"], "system");
        assert_eq!(chat["messages"][1]["role"], "user");
        assert_eq!(chat["messages"][2]["role"], "assistant");
        assert_eq!(
            chat["messages"][2]["tool_calls"][0]["function"]["name"],
            "apply_patch"
        );
        assert_eq!(chat["messages"][3]["role"], "tool");
        assert_eq!(chat["messages"][3]["tool_call_id"], "call_p1");
        assert_eq!(chat["tools"].as_array().unwrap().len(), 2);
        assert_eq!(
            chat["tools"][1]["function"]["parameters"]["required"][0],
            "input"
        );
    }

    #[test]
    fn golden_streaming_chat_to_responses_reasoning_text_and_apply_patch_split_chunks() {
        let mut custom = BTreeSet::new();
        custom.insert("apply_patch".to_string());
        let mut est = UsageEstimator::new();
        est.observe_input_text("Fix main.rs");

        let mut conv = ChatToResponsesSseConverter::new("resp_001", "codex-asset", custom, est);
        let upstream_sse = concat!(
            "data: {\"id\":\"cmpl_1\",\"created\":1700000000,\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"Thinking...\"},\"finish_reason\":null}]}\n\n",
            "data: {\"id\":\"cmpl_1\",\"created\":1700000000,\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Patching file.\"},\"finish_reason\":null}]}\n\n",
            "data: {\"id\":\"cmpl_1\",\"created\":1700000000,\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_ap_1\",\"type\":\"function\",\"function\":{\"name\":\"apply_patch\",\"arguments\":\"{\\\"input\\\":\\\"*** Begin\"}}]},\"finish_reason\":null}]}\n\n",
            "data: {\"id\":\"cmpl_1\",\"created\":1700000000,\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\" Patch\\\\n*** End Patch\\\"}\"}}]},\"finish_reason\":null}]}\n\n",
            "data: {\"id\":\"cmpl_1\",\"created\":1700000000,\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":45,\"total_tokens\":145}}\n\n",
            "data: [DONE]\n\n"
        );

        // Feed in adversarial 13-byte slices to prove line-buffering & incremental JSON unwrapping.
        let mut emitted = Vec::new();
        for slice in upstream_sse.as_bytes().chunks(13) {
            emitted.extend(conv.push_chunk(slice));
        }
        emitted.extend(conv.finish());

        assert!(conv.protocol_complete());
        assert!(!conv.terminal_failed());
        let usage = conv.resolved_usage();
        assert_eq!(usage.source, UsageSource::Upstream);
        assert_eq!(usage.usage.total_tokens, Some(145));

        let frames = parse_sse_frames(&emitted);
        let event_names: Vec<&str> = frames.iter().map(|(e, _)| e.as_str()).collect();
        assert_eq!(event_names[0], "response.created");
        assert_eq!(event_names[1], "response.in_progress");
        assert!(event_names.contains(&"response.reasoning_summary_text.delta"));
        assert!(event_names.contains(&"response.output_text.delta"));
        assert!(event_names.contains(&"response.custom_tool_call_input.delta"));
        assert!(event_names.contains(&"response.custom_tool_call_input.done"));
        assert_eq!(event_names.last().copied(), Some("response.completed"));

        let custom_deltas: String = frames
            .iter()
            .filter(|(e, _)| e == "response.custom_tool_call_input.delta")
            .map(|(_, v)| v["delta"].as_str().unwrap())
            .collect();
        assert_eq!(custom_deltas, "*** Begin Patch\n*** End Patch");

        let (_, completed) = frames.last().unwrap();
        let outputs = completed["response"]["output"].as_array().unwrap();
        assert_eq!(outputs.len(), 3);
        assert_eq!(outputs[0]["type"], "reasoning");
        assert_eq!(outputs[1]["type"], "message");
        assert_eq!(outputs[2]["type"], "custom_tool_call");
        assert_eq!(outputs[2]["name"], "apply_patch");
        assert_eq!(outputs[2]["input"], "*** Begin Patch\n*** End Patch");
    }

    #[test]
    fn golden_bare_eof_without_terminal_marks_incomplete_and_never_completed() {
        let mut conv = ChatToResponsesSseConverter::new(
            "resp_trunc",
            "qwen3",
            BTreeSet::new(),
            UsageEstimator::new(),
        );
        let mut emitted = conv.push_chunk(
            b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"},\"finish_reason\":null}]}\n\n",
        );
        emitted.extend(conv.finish());

        assert!(!conv.protocol_complete());
        assert_eq!(conv.resolved_usage().source, UsageSource::Unknown);
        let frames = parse_sse_frames(&emitted);
        assert_eq!(
            frames.last().map(|(e, _)| e.as_str()),
            Some("response.incomplete")
        );
    }

    #[test]
    fn golden_missing_upstream_usage_falls_back_to_estimated_on_clean_completion() {
        let mut est = UsageEstimator::new();
        est.observe_input_text("Hello Codex world!");
        let mut conv =
            ChatToResponsesSseConverter::new("resp_est", "qwen3", BTreeSet::new(), est);
        let mut emitted = conv.push_chunk(
            b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hi there\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
        );
        emitted.extend(conv.finish());
        assert!(conv.protocol_complete());
        let resolved = conv.resolved_usage();
        assert_eq!(resolved.source, UsageSource::Estimated);
        assert!(resolved.usage.prompt_tokens.unwrap() > 0);
        assert!(resolved.usage.completion_tokens.unwrap() > 0);
    }

    #[test]
    fn golden_non_streaming_chat_to_responses_restores_custom_tool_and_reasoning() {
        let mut custom = BTreeSet::new();
        custom.insert("apply_patch".to_string());
        let chat_resp = json!({
            "id": "cmpl_99",
            "created": 1700000100,
            "choices": [{
                "index": 0,
                "finish_reason": "tool_calls",
                "message": {
                    "role": "assistant",
                    "reasoning_content": "Let me patch it.",
                    "content": "Applying now.",
                    "tool_calls": [{
                        "id": "call_1",
                        "type": "function",
                        "function": {
                            "name": "apply_patch",
                            "arguments": "{\"input\":\"*** Begin Patch\\n+ok\\n*** End Patch\"}"
                        }
                    }]
                }
            }],
            "usage": { "prompt_tokens": 12, "completion_tokens": 34, "total_tokens": 46 }
        });

        let converted = convert_chat_response_to_responses(
            &serde_json::to_vec(&chat_resp).unwrap(),
            "resp_99",
            "codex-asset",
            &custom,
        )
        .expect("convert non-streaming");
        let v: Value = serde_json::from_slice(&converted.body).unwrap();
        assert_eq!(v["status"], "completed");
        assert_eq!(v["output"][0]["type"], "reasoning");
        assert_eq!(v["output"][1]["type"], "message");
        assert_eq!(v["output"][2]["type"], "custom_tool_call");
        assert_eq!(v["output"][2]["input"], "*** Begin Patch\n+ok\n*** End Patch");
        assert_eq!(v["usage"]["total_tokens"], 46);
    }
}
