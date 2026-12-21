//! Token usage extraction (JSON & SSE), O(1) memory streaming usage estimator,
//! and incremental SSE protocol-completeness tap.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Authoritative provenance of recorded token usage.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageSource {
    /// Reported directly by upstream provider (`usage` object).
    Upstream,
    /// Heuristically estimated at gateway boundary in O(1) memory (never mixed with billing).
    Estimated,
    /// Usage unavailable and unsafe to estimate (e.g., multimodal or truncated stream).
    #[default]
    Unknown,
    /// Operation does not produce token usage (e.g., catalog / 401 rejected).
    NotApplicable,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TokenUsage {
    pub prompt_tokens: Option<u64>,
    pub completion_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
    pub cache_hit_tokens: Option<u64>,
    pub cache_miss_tokens: Option<u64>,
    pub cache_write_tokens: Option<u64>,
    pub reasoning_tokens: Option<u64>,
    pub input_audio_tokens: Option<u64>,
    pub input_text_tokens: Option<u64>,
    pub input_image_tokens: Option<u64>,
    pub output_audio_tokens: Option<u64>,
    pub output_text_tokens: Option<u64>,
    pub accepted_prediction_tokens: Option<u64>,
    pub rejected_prediction_tokens: Option<u64>,
    pub tokens_per_second: Option<f64>,
    pub time_to_first_token_ms: Option<f64>,
    pub time_per_output_token_ms: Option<f64>,
}

impl TokenUsage {
    pub fn has_core_counts(&self) -> bool {
        self.prompt_tokens.is_some()
            || self.completion_tokens.is_some()
            || self.total_tokens.is_some()
    }

    pub fn merge_from(&mut self, other: TokenUsage) {
        if other.prompt_tokens.is_some() {
            self.prompt_tokens = other.prompt_tokens;
        }
        if other.completion_tokens.is_some() {
            self.completion_tokens = other.completion_tokens;
        }
        if other.total_tokens.is_some() {
            self.total_tokens = other.total_tokens;
        }
        if other.cache_hit_tokens.is_some() {
            self.cache_hit_tokens = other.cache_hit_tokens;
        }
        if other.cache_miss_tokens.is_some() {
            self.cache_miss_tokens = other.cache_miss_tokens;
        }
        if other.cache_write_tokens.is_some() {
            self.cache_write_tokens = other.cache_write_tokens;
        }
        if other.reasoning_tokens.is_some() {
            self.reasoning_tokens = other.reasoning_tokens;
        }
        if other.input_audio_tokens.is_some() {
            self.input_audio_tokens = other.input_audio_tokens;
        }
        if other.input_text_tokens.is_some() {
            self.input_text_tokens = other.input_text_tokens;
        }
        if other.input_image_tokens.is_some() {
            self.input_image_tokens = other.input_image_tokens;
        }
        if other.output_audio_tokens.is_some() {
            self.output_audio_tokens = other.output_audio_tokens;
        }
        if other.output_text_tokens.is_some() {
            self.output_text_tokens = other.output_text_tokens;
        }
        if other.accepted_prediction_tokens.is_some() {
            self.accepted_prediction_tokens = other.accepted_prediction_tokens;
        }
        if other.rejected_prediction_tokens.is_some() {
            self.rejected_prediction_tokens = other.rejected_prediction_tokens;
        }
        if other.tokens_per_second.is_some() {
            self.tokens_per_second = other.tokens_per_second;
        }
        if other.time_to_first_token_ms.is_some() {
            self.time_to_first_token_ms = other.time_to_first_token_ms;
        }
        if other.time_per_output_token_ms.is_some() {
            self.time_per_output_token_ms = other.time_per_output_token_ms;
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ResolvedUsage {
    pub usage: TokenUsage,
    pub source: UsageSource,
}

/// O(1) memory streaming text token estimator used ONLY as fallback when upstream omits usage.
#[derive(Debug, Clone, Default)]
pub struct UsageEstimator {
    input_ascii_chars: u64,
    input_non_ascii_chars: u64,
    output_ascii_chars: u64,
    output_non_ascii_chars: u64,
    has_input_text: bool,
    has_output_text: bool,
    has_multimodal: bool,
    truncated: bool,
}

impl UsageEstimator {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn observe_input_text(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.has_input_text = true;
        for ch in text.chars() {
            if ch.is_ascii() {
                self.input_ascii_chars = self.input_ascii_chars.saturating_add(1);
            } else {
                self.input_non_ascii_chars = self.input_non_ascii_chars.saturating_add(1);
            }
        }
    }

    pub fn observe_output_text(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.has_output_text = true;
        for ch in text.chars() {
            if ch.is_ascii() {
                self.output_ascii_chars = self.output_ascii_chars.saturating_add(1);
            } else {
                self.output_non_ascii_chars = self.output_non_ascii_chars.saturating_add(1);
            }
        }
    }

    pub fn mark_multimodal(&mut self) {
        self.has_multimodal = true;
    }

    pub fn mark_truncated(&mut self) {
        self.truncated = true;
    }

    pub fn estimated_input_tokens(&self) -> Option<u64> {
        if !self.has_input_text || self.has_multimodal {
            return None;
        }
        Some(estimate_tokens(
            self.input_ascii_chars,
            self.input_non_ascii_chars,
        ))
    }

    pub fn estimated_output_tokens(&self) -> Option<u64> {
        if !self.has_output_text || self.has_multimodal {
            return None;
        }
        Some(estimate_tokens(
            self.output_ascii_chars,
            self.output_non_ascii_chars,
        ))
    }

    /// Resolves final usage: upstream always wins; multimodal or incomplete streams fall back to `Unknown`.
    pub fn resolve(
        &self,
        upstream: Option<TokenUsage>,
        protocol_complete: bool,
    ) -> ResolvedUsage {
        if let Some(mut u) = upstream {
            if u.has_core_counts() {
                if u.total_tokens.is_none() {
                    if let (Some(p), Some(c)) = (u.prompt_tokens, u.completion_tokens) {
                        u.total_tokens = Some(p.saturating_add(c));
                    }
                }
                return ResolvedUsage {
                    usage: u,
                    source: UsageSource::Upstream,
                };
            }
        }
        if self.has_multimodal || self.truncated || !protocol_complete {
            return ResolvedUsage {
                usage: TokenUsage::default(),
                source: UsageSource::Unknown,
            };
        }
        if !self.has_input_text && !self.has_output_text {
            return ResolvedUsage {
                usage: TokenUsage::default(),
                source: UsageSource::Unknown,
            };
        }
        let prompt = self.estimated_input_tokens().unwrap_or(0);
        let completion = self.estimated_output_tokens().unwrap_or(0);
        ResolvedUsage {
            usage: TokenUsage {
                prompt_tokens: Some(prompt),
                completion_tokens: Some(completion),
                total_tokens: Some(prompt.saturating_add(completion)),
                ..TokenUsage::default()
            },
            source: UsageSource::Estimated,
        }
    }
}

fn estimate_tokens(ascii_chars: u64, non_ascii_chars: u64) -> u64 {
    // Deterministic heuristic: ~4 ASCII chars/token, ~1.5 CJK/non-ASCII chars/token.
    let ascii_toks = ascii_chars.div_ceil(4);
    let non_ascii_toks = non_ascii_chars.saturating_mul(2).div_ceil(3);
    ascii_toks.saturating_add(non_ascii_toks).max(1)
}

pub fn parse_usage_from_json_bytes(raw: &[u8]) -> Option<TokenUsage> {
    let value: Value = serde_json::from_slice(raw).ok()?;
    parse_usage_from_json_value(&value)
}

pub fn parse_usage_from_json_value(value: &Value) -> Option<TokenUsage> {
    value.get("usage").and_then(parse_usage_value).or_else(|| {
        value
            .get("response")
            .and_then(|response| response.get("usage"))
            .and_then(parse_usage_value)
    })
}

pub fn parse_usage_from_sse_chunk(raw: &[u8]) -> Option<TokenUsage> {
    let text = String::from_utf8_lossy(raw);
    let mut merged = TokenUsage::default();
    let mut found = false;
    let mut event_data = String::new();

    for line in text.lines() {
        let line = line.trim_start();
        let Some(data) = line.strip_prefix("data:") else {
            if line.is_empty() && !event_data.is_empty() {
                if merge_usage_from_sse_data(&event_data, &mut merged) {
                    found = true;
                }
                event_data.clear();
            } else if !event_data.is_empty() {
                event_data.push('\n');
                event_data.push_str(line);
            }
            continue;
        };
        let data = data.trim();
        if data.is_empty() {
            continue;
        }
        if !event_data.is_empty() {
            event_data.push('\n');
        }
        event_data.push_str(data);
    }

    if !event_data.is_empty() && merge_usage_from_sse_data(&event_data, &mut merged) {
        found = true;
    }

    found.then_some(merged)
}

fn merge_usage_from_sse_data(data: &str, merged: &mut TokenUsage) -> bool {
    let data = data.trim();
    if data.is_empty() || data == "[DONE]" {
        return false;
    }
    if let Some(usage) = parse_usage_from_json_bytes(data.as_bytes()) {
        merged.merge_from(usage);
        return true;
    }
    false
}

fn value_as_u64(value: &Value) -> Option<u64> {
    match value {
        Value::Number(number) => number
            .as_u64()
            .or_else(|| number.as_i64().and_then(|value| u64::try_from(value).ok()))
            .or_else(|| number.as_f64().and_then(f64_as_u64)),
        Value::String(value) => {
            let value = value.trim();
            value
                .parse::<u64>()
                .ok()
                .or_else(|| {
                    value
                        .parse::<i64>()
                        .ok()
                        .and_then(|value| u64::try_from(value).ok())
                })
                .or_else(|| value.parse::<f64>().ok().and_then(f64_as_u64))
        }
        _ => None,
    }
}

fn value_as_f64(value: &Value) -> Option<f64> {
    let value = match value {
        Value::Number(number) => number.as_f64(),
        Value::String(value) => value.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    value.is_finite().then_some(value)
}

fn f64_as_u64(value: f64) -> Option<u64> {
    (value.is_finite() && value.fract() == 0.0 && (0.0..(u64::MAX as f64)).contains(&value))
        .then_some(value as u64)
}

pub fn parse_usage_value(usage: &Value) -> Option<TokenUsage> {
    let prompt_tokens = usage
        .get("prompt_tokens")
        .and_then(value_as_u64)
        .or_else(|| usage.get("input_tokens").and_then(value_as_u64));
    let completion_tokens = usage
        .get("completion_tokens")
        .and_then(value_as_u64)
        .or_else(|| usage.get("output_tokens").and_then(value_as_u64));
    let total_tokens = usage.get("total_tokens").and_then(value_as_u64);
    let input_detail = |key| {
        usage
            .get("prompt_tokens_details")
            .and_then(|details| details.get(key))
            .and_then(value_as_u64)
            .or_else(|| {
                usage
                    .get("input_tokens_details")
                    .and_then(|details| details.get(key))
                    .and_then(value_as_u64)
            })
    };
    let output_detail = |key| {
        usage
            .get("completion_tokens_details")
            .and_then(|details| details.get(key))
            .and_then(value_as_u64)
            .or_else(|| {
                usage
                    .get("output_tokens_details")
                    .and_then(|details| details.get(key))
                    .and_then(value_as_u64)
            })
    };
    let cache_hit_tokens = usage
        .get("prompt_cache_hit_tokens")
        .and_then(value_as_u64)
        .or_else(|| input_detail("cached_tokens"));
    let cache_miss_tokens = usage
        .get("prompt_cache_miss_tokens")
        .and_then(value_as_u64)
        .or_else(|| match (prompt_tokens, cache_hit_tokens) {
            (Some(prompt), Some(hit)) => prompt.checked_sub(hit),
            _ => None,
        });
    let tokens_per_second = usage.get("tokens_per_second").and_then(value_as_f64);
    let time_to_first_token_ms = usage.get("time_to_first_token_ms").and_then(value_as_f64);
    let time_per_output_token_ms = usage.get("time_per_output_token_ms").and_then(value_as_f64);

    let parsed = TokenUsage {
        prompt_tokens,
        completion_tokens,
        total_tokens,
        cache_hit_tokens,
        cache_miss_tokens,
        cache_write_tokens: input_detail("cache_write_tokens"),
        reasoning_tokens: output_detail("reasoning_tokens"),
        input_audio_tokens: input_detail("audio_tokens"),
        input_text_tokens: input_detail("text_tokens"),
        input_image_tokens: input_detail("image_tokens"),
        output_audio_tokens: output_detail("audio_tokens"),
        output_text_tokens: output_detail("text_tokens"),
        accepted_prediction_tokens: output_detail("accepted_prediction_tokens"),
        rejected_prediction_tokens: output_detail("rejected_prediction_tokens"),
        tokens_per_second,
        time_to_first_token_ms,
        time_per_output_token_ms,
    };

    (parsed != TokenUsage::default()).then_some(parsed)
}

/// Incremental O(1) memory SSE tap for same-protocol passthrough streams.
///
/// Tracks:
/// - `upstream_usage`: merged usage from SSE events
/// - `protocol_complete`: true ONLY when a protocol-valid terminal (`[DONE]`, `finish_reason`,
///   `response.completed`, `response.failed`, `message_stop`) was observed (never bare TCP EOF)
/// - `terminal_failed`: true if upstream emitted an explicit failure terminal (`response.failed`, `event: error`)
/// - `estimator`: O(1) char counter for fallback usage estimation
#[derive(Debug, Default)]
pub struct SseUsageTap {
    line_buf: Vec<u8>,
    current_event_name: Option<String>,
    current_data: String,
    upstream_usage: Option<TokenUsage>,
    estimator: UsageEstimator,
    saw_done: bool,
    saw_finish_reason: bool,
    saw_terminal_event: bool,
    terminal_failed: bool,
    terminal_error_code: Option<String>,
}

impl SseUsageTap {
    pub fn with_estimator(estimator: UsageEstimator) -> Self {
        Self {
            estimator,
            ..Self::default()
        }
    }

    pub fn push_bytes(&mut self, chunk: &[u8]) {
        for &b in chunk {
            if b == b'\n' {
                let line = std::mem::take(&mut self.line_buf);
                self.handle_line(&line);
            } else if b != b'\r' {
                // Cap single line buffer to 4 MiB to protect memory against malformed streams.
                if self.line_buf.len() < 4 * 1024 * 1024 {
                    self.line_buf.push(b);
                }
            }
        }
    }

    pub fn finish(&mut self) {
        if !self.line_buf.is_empty() {
            let line = std::mem::take(&mut self.line_buf);
            self.handle_line(&line);
        }
        self.flush_event();
    }

    pub fn protocol_complete(&self) -> bool {
        self.saw_done || self.saw_finish_reason || self.saw_terminal_event
    }

    pub fn terminal_failed(&self) -> bool {
        self.terminal_failed
    }

    pub fn terminal_error_code(&self) -> Option<&str> {
        self.terminal_error_code.as_deref()
    }

    pub fn resolved_usage(&self) -> ResolvedUsage {
        self.estimator
            .resolve(self.upstream_usage.clone(), self.protocol_complete())
    }

    fn handle_line(&mut self, raw_line: &[u8]) {
        let line = String::from_utf8_lossy(raw_line);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            self.flush_event();
            return;
        }
        if let Some(ev) = trimmed.strip_prefix("event:") {
            self.current_event_name = Some(ev.trim().to_string());
        } else if let Some(data) = trimmed.strip_prefix("data:") {
            let d = data.trim();
            if !self.current_data.is_empty() {
                self.current_data.push('\n');
            }
            self.current_data.push_str(d);
        }
    }

    fn flush_event(&mut self) {
        let event_name = self.current_event_name.take();
        let data = std::mem::take(&mut self.current_data);
        let trimmed = data.trim();
        if trimmed.is_empty() {
            return;
        }
        if trimmed == "[DONE]" {
            self.saw_done = true;
            return;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            return;
        };

        if let Some(usage) = parse_usage_from_json_value(&val) {
            self.upstream_usage
                .get_or_insert_with(TokenUsage::default)
                .merge_from(usage);
        }

        // Check Responses / Anthropic event types
        let ev_type = val
            .get("type")
            .and_then(Value::as_str)
            .or(event_name.as_deref());
        match ev_type {
            Some("response.completed") | Some("response.incomplete") | Some("message_stop") => {
                self.saw_terminal_event = true;
            }
            Some("response.failed") | Some("error") => {
                self.saw_terminal_event = true;
                self.terminal_failed = true;
                self.terminal_error_code = val
                    .pointer("/response/error/code")
                    .or_else(|| val.pointer("/error/code"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
            }
            Some("response.output_text.delta")
            | Some("response.reasoning_summary_text.delta")
            | Some("response.function_call_arguments.delta")
            | Some("response.custom_tool_call_input.delta") => {
                if let Some(delta) = val.get("delta").and_then(Value::as_str) {
                    self.estimator.observe_output_text(delta);
                }
            }
            _ => {}
        }

        // Check OpenAI Chat Completions chunk fields
        if let Some(choices) = val.get("choices").and_then(Value::as_array) {
            for choice in choices {
                if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                    if !reason.is_empty() {
                        self.saw_finish_reason = true;
                    }
                }
                if let Some(delta) = choice.get("delta") {
                    for field in ["content", "reasoning_content", "reasoning"] {
                        if let Some(text) = delta.get(field).and_then(Value::as_str) {
                            self.estimator.observe_output_text(text);
                        }
                    }
                    if let Some(tcs) = delta.get("tool_calls").and_then(Value::as_array) {
                        for tc in tcs {
                            if let Some(args) =
                                tc.pointer("/function/arguments").and_then(Value::as_str)
                            {
                                self.estimator.observe_output_text(args);
                            }
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sse_usage_chunk_and_responses_completed() {
        let usage = parse_usage_from_sse_chunk(
            br#"event: response.completed
data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":22,"input_tokens_details":{"cached_tokens":2},"output_tokens":436,"output_tokens_details":{"reasoning_tokens":50},"total_tokens":458}}}

"#,
        )
        .expect("usage parsed");
        assert_eq!(usage.prompt_tokens, Some(22));
        assert_eq!(usage.completion_tokens, Some(436));
        assert_eq!(usage.total_tokens, Some(458));
        assert_eq!(usage.cache_hit_tokens, Some(2));
        assert_eq!(usage.cache_miss_tokens, Some(20));
        assert_eq!(usage.reasoning_tokens, Some(50));
    }

    #[test]
    fn usage_estimator_falls_back_to_estimated_only_when_complete_and_text_only() {
        let mut est = UsageEstimator::new();
        est.observe_input_text("hello world from codex");
        est.observe_output_text("你好世界");

        let complete = est.resolve(None, true);
        assert_eq!(complete.source, UsageSource::Estimated);
        assert!(complete.usage.prompt_tokens.unwrap() > 0);
        assert!(complete.usage.completion_tokens.unwrap() > 0);

        let incomplete = est.resolve(None, false);
        assert_eq!(incomplete.source, UsageSource::Unknown);

        est.mark_multimodal();
        let mm = est.resolve(None, true);
        assert_eq!(mm.source, UsageSource::Unknown);
    }

    #[test]
    fn sse_tap_distinguishes_eof_truncation_from_protocol_complete_and_failed() {
        // Case 1: bare EOF after delta without finish_reason or [DONE] => incomplete!
        let mut tap1 = SseUsageTap::default();
        tap1.push_bytes(b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}\n\n");
        tap1.finish();
        assert!(!tap1.protocol_complete());
        assert!(!tap1.terminal_failed());
        assert_eq!(tap1.resolved_usage().source, UsageSource::Unknown);

        // Case 2: response.failed => protocol_complete = true, terminal_failed = true!
        let mut tap2 = SseUsageTap::default();
        tap2.push_bytes(
            b"event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"error\":{\"code\":\"CONTENT_POLICY_VIOLATION\"}}}\n\n",
        );
        tap2.finish();
        assert!(tap2.protocol_complete());
        assert!(tap2.terminal_failed());
        assert_eq!(tap2.terminal_error_code(), Some("CONTENT_POLICY_VIOLATION"));
    }
}
