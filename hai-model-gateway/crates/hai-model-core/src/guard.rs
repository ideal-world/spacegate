//! Protocol-aware content guard (URL/IP allowlist FSM ported from `output_guard.rs`
//! plus pluggable input/output keyword guard hook) emitting deterministic
//! `CONTENT_POLICY_VIOLATION` responses and protocol-native SSE terminal frames.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use bytes::Bytes;
use hai_llm_protocol::{
    render_anthropic_error_sse, render_chat_content_filter_sse, render_error_response_json,
    render_responses_failed_sse, GatewayErrorCode, GatewayErrorEnvelope, LlmProtocol,
};
use url::Url;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NetworkTarget {
    Host(String),
    Ip(IpAddr),
}

#[derive(Debug, Clone, Default)]
pub struct ParsedAllowedTargets {
    allow_all: bool,
    allowed_hosts: HashSet<String>,
    allowed_host_suffixes: Vec<String>,
    allowed_ips_exact: HashSet<IpAddr>,
    allowed_ip_nets: Vec<IpNet>,
}

#[derive(Debug, Clone)]
enum IpNet {
    V4 { network: u32, mask: u32 },
    V6 { network: u128, mask: u128 },
}

impl IpNet {
    fn parse(raw: &str) -> Option<Self> {
        let (addr, prefix) = raw.split_once('/')?;
        let prefix_len: u8 = prefix.parse().ok()?;
        match addr.parse::<IpAddr>().ok()? {
            IpAddr::V4(v4) if prefix_len <= 32 => {
                let mask = if prefix_len == 0 {
                    0u32
                } else {
                    !0u32 << (32 - prefix_len)
                };
                Some(Self::V4 {
                    network: u32::from(v4) & mask,
                    mask,
                })
            }
            IpAddr::V6(v6) if prefix_len <= 128 => {
                let mask = if prefix_len == 0 {
                    0u128
                } else {
                    !0u128 << (128 - prefix_len)
                };
                Some(Self::V6 {
                    network: u128::from(v6) & mask,
                    mask,
                })
            }
            _ => None,
        }
    }

    fn contains(&self, ip: &IpAddr) -> bool {
        match (self, ip) {
            (Self::V4 { network, mask }, IpAddr::V4(v4)) => (u32::from(*v4) & *mask) == *network,
            (Self::V6 { network, mask }, IpAddr::V6(v6)) => (u128::from(*v6) & *mask) == *network,
            _ => false,
        }
    }
}

impl ParsedAllowedTargets {
    pub fn from_targets(values: &[String]) -> Self {
        let mut parsed = Self::default();
        for value in values {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed == "*" {
                parsed.allow_all = true;
                continue;
            }
            if let Ok(ip) = trimmed.parse::<IpAddr>() {
                parsed.allowed_ips_exact.insert(ip);
                continue;
            }
            if let Some(net) = IpNet::parse(trimmed) {
                parsed.allowed_ip_nets.push(net);
                continue;
            }
            if let Some(suffix) = trimmed.strip_prefix("*.") {
                let suffix = suffix.trim_matches('.').to_ascii_lowercase();
                if !suffix.is_empty() {
                    parsed.allowed_host_suffixes.push(format!(".{suffix}"));
                }
                continue;
            }
            parsed
                .allowed_hosts
                .insert(trimmed.trim_matches('.').to_ascii_lowercase());
        }
        parsed
    }

    pub fn is_empty(&self) -> bool {
        !self.allow_all
            && self.allowed_hosts.is_empty()
            && self.allowed_host_suffixes.is_empty()
            && self.allowed_ips_exact.is_empty()
            && self.allowed_ip_nets.is_empty()
    }

    pub fn allows(&self, target: &NetworkTarget) -> bool {
        if self.allow_all {
            return true;
        }
        match target {
            NetworkTarget::Host(host) => {
                let lower = host.to_ascii_lowercase();
                self.allowed_hosts.contains(&lower)
                    || self
                        .allowed_host_suffixes
                        .iter()
                        .any(|suffix| lower.ends_with(suffix))
            }
            NetworkTarget::Ip(ip) => {
                self.allowed_ips_exact.contains(ip)
                    || self.allowed_ip_nets.iter().any(|net| net.contains(ip))
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContentGuardConfig {
    pub enabled: bool,
    pub check_input: bool,
    pub blocked_keywords: Vec<String>,
}

impl Default for ContentGuardConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            check_input: false,
            blocked_keywords: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardHit {
    pub matched: String,
    pub reason: String,
}

/// Inspect input text before dispatching (reserved input-side hook).
pub fn inspect_input_text(config: &ContentGuardConfig, raw_bytes: &[u8]) -> Option<GuardHit> {
    if !config.enabled || !config.check_input || config.blocked_keywords.is_empty() {
        return None;
    }
    let text = String::from_utf8_lossy(raw_bytes).to_ascii_lowercase();
    for kw in &config.blocked_keywords {
        let kw_lower = kw.trim().to_ascii_lowercase();
        if !kw_lower.is_empty() && text.contains(&kw_lower) {
            return Some(GuardHit {
                matched: kw.clone(),
                reason: "input matched blocked content policy keyword".into(),
            });
        }
    }
    None
}

/// Streaming/non-streaming output content guard checking disallowed external URLs/IPs
/// (against `allowed_output_targets`) and optional blocked policy keywords across chunk boundaries.
#[derive(Debug, Clone)]
pub struct ProtocolOutputGuard {
    enabled: bool,
    check_targets: bool,
    allowed_targets: ParsedAllowedTargets,
    blocked_keywords_lower: Vec<String>,
    window: String,
    max_window_chars: usize,
    blocked: bool,
}

impl ProtocolOutputGuard {
    pub fn new(allowed_output_targets: &[String], config: &ContentGuardConfig) -> Self {
        let allowed_targets = ParsedAllowedTargets::from_targets(allowed_output_targets);
        // Only activate external URL/IP allowlist checking when targets are explicitly configured
        // and not wildcard `*` (matches existing production `output_guard_plugin.rs` semantics).
        let check_targets = config.enabled
            && !allowed_output_targets.is_empty()
            && !allowed_targets.allow_all;
        let blocked_keywords_lower: Vec<String> = config
            .blocked_keywords
            .iter()
            .map(|k| k.trim().to_ascii_lowercase())
            .filter(|k| !k.is_empty())
            .collect();
        let enabled = config.enabled && (check_targets || !blocked_keywords_lower.is_empty());

        Self {
            enabled,
            check_targets,
            allowed_targets,
            blocked_keywords_lower,
            window: String::new(),
            max_window_chars: 1024,
            blocked: false,
        }
    }

    pub fn is_blocked(&self) -> bool {
        self.blocked
    }

    /// Inspect an incremental output chunk (raw SSE bytes or non-streaming text) across chunk boundaries.
    /// Set `end_of_stream = true` at stream EOF / non-streaming full body so incomplete trailing URLs are checked.
    pub fn inspect_chunk(&mut self, chunk: &[u8], end_of_stream: bool) -> Option<GuardHit> {
        if !self.enabled || self.blocked {
            return None;
        }
        let text = String::from_utf8_lossy(chunk);
        self.window.push_str(&text);

        // 1. Check blocked keywords.
        if !self.blocked_keywords_lower.is_empty() {
            let lower = self.window.to_ascii_lowercase();
            for kw in &self.blocked_keywords_lower {
                if lower.contains(kw) {
                    self.blocked = true;
                    return Some(GuardHit {
                        matched: kw.clone(),
                        reason: "output matched content policy violation rule".into(),
                    });
                }
            }
        }

        // 2. Check disallowed external URLs or bare IPv4 targets.
        if self.check_targets {
            if let Some(hit) = self.scan_disallowed_targets(&self.window, end_of_stream) {
                self.blocked = true;
                return Some(hit);
            }
        }

        // Keep bounded tail window for cross-chunk detection (O(1) memory).
        if self.window.len() > self.max_window_chars {
            let cut = self.window.len() - (self.max_window_chars / 2);
            let mut safe_idx = cut;
            while safe_idx < self.window.len() && !self.window.is_char_boundary(safe_idx) {
                safe_idx += 1;
            }
            self.window.drain(..safe_idx);
        }

        None
    }

    fn scan_disallowed_targets(&self, text: &str, end_of_stream: bool) -> Option<GuardHit> {
        let lower = text.to_ascii_lowercase();
        for prefix in ["http://", "https://"] {
            let mut offset = 0;
            while let Some(pos) = lower[offset..].find(prefix) {
                let start = offset + pos;
                let rest = &text[start..];
                let delim_pos = rest.find(|c: char| {
                    c.is_whitespace()
                        || matches!(c, '"' | '\'' | '<' | '>' | ')' | ']' | '}' | '\\' | ',')
                });
                let end = delim_pos.unwrap_or(rest.len());
                let candidate = &rest[..end];
                let after_scheme = &candidate[prefix.len()..];
                // Wait for the host portion to complete (either a path/port/query separator or
                // a terminating delimiter or EOF) so split whitelisted domains never false-positive.
                let host_complete = end_of_stream
                    || delim_pos.is_some()
                    || after_scheme.contains('/')
                    || after_scheme.contains(':')
                    || after_scheme.contains('?');
                if host_complete {
                    if let Ok(url) = Url::parse(candidate) {
                        if let Some(host_str) = url.host_str() {
                            let target = if let Ok(ip) = host_str.parse::<IpAddr>() {
                                NetworkTarget::Ip(ip)
                            } else {
                                NetworkTarget::Host(host_str.to_ascii_lowercase())
                            };
                            if !self.allowed_targets.allows(&target) {
                                return Some(GuardHit {
                                    matched: candidate.to_string(),
                                    reason: format!(
                                        "disallowed external target `{host_str}` blocked by allowed_output_targets"
                                    ),
                                });
                            }
                        }
                    }
                }
                offset = start + prefix.len();
            }
        }

        // Scan bare IPv4 tokens (skip trailing un-terminated token unless end_of_stream).
        let parts: Vec<&str> = text
            .split(|c: char| !c.is_ascii_digit() && c != '.')
            .collect();
        let trailing_unterminated = !end_of_stream
            && text
                .chars()
                .last()
                .map_or(false, |c| c.is_ascii_digit() || c == '.');
        let check_len = if trailing_unterminated {
            parts.len().saturating_sub(1)
        } else {
            parts.len()
        };
        for token in &parts[..check_len] {
            if token.matches('.').count() == 3 {
                if let Ok(ip4) = token.parse::<Ipv4Addr>() {
                    if !self.allowed_targets.allows(&NetworkTarget::Ip(IpAddr::V4(ip4))) {
                        return Some(GuardHit {
                            matched: (*token).to_string(),
                            reason: format!(
                                "disallowed IPv4 target `{token}` blocked by allowed_output_targets"
                            ),
                        });
                    }
                }
            }
        }

        // Suppress unused import warning on Ipv6Addr (used via IpNet::parse).
        let _ = Ipv6Addr::LOCALHOST;
        None
    }
}

/// Render a protocol-native terminal SSE event on streaming content policy block.
pub fn render_streaming_policy_violation_sse(
    inbound_protocol: LlmProtocol,
    response_id: &str,
    model: &str,
    _trace_id: &str,
    reason: &str,
) -> Bytes {
    match inbound_protocol {
        LlmProtocol::OpenAiResponses => render_responses_failed_sse(
            response_id,
            model,
            GatewayErrorCode::ContentPolicyViolation,
            reason,
            None,
        ),
        LlmProtocol::OpenAiChatCompletions => {
            render_chat_content_filter_sse(response_id, model, Some(reason))
        }
        LlmProtocol::AnthropicMessages => {
            render_anthropic_error_sse(GatewayErrorCode::ContentPolicyViolation, reason)
        }
    }
}

/// Render a non-streaming deterministic JSON error (`HTTP 422`, NEVER HTTP 200).
pub fn render_non_streaming_policy_violation_json(
    inbound_protocol: LlmProtocol,
    trace_id: &str,
    reason: &str,
) -> Bytes {
    let env = GatewayErrorEnvelope::new(GatewayErrorCode::ContentPolicyViolation, reason)
        .with_trace_id(trace_id);
    render_error_response_json(inbound_protocol, &env)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_disallowed_url_across_chunks_and_allows_whitelisted_domain() {
        let cfg = ContentGuardConfig::default();
        let mut guard = ProtocolOutputGuard::new(&["*.internal.corp".into()], &cfg);

        // Split whitelisted domain across chunks must NOT false-positive!
        assert!(guard.inspect_chunk(b"Check https://docs.", false).is_none());
        assert!(guard
            .inspect_chunk(b"internal.corp/guide for info. ", false)
            .is_none());

        // Split disallowed domain waits for host completion, then blocks!
        assert!(guard.inspect_chunk(b"Visit https://evil.", false).is_none());
        let hit = guard
            .inspect_chunk(b"example.com/leak now", false)
            .expect("must block disallowed domain split across chunks");
        assert!(hit.matched.contains("evil.example.com"));
    }

    #[test]
    fn streaming_responses_block_emits_response_failed_with_content_policy_violation() {
        let sse = render_streaming_policy_violation_sse(
            LlmProtocol::OpenAiResponses,
            "resp_1",
            "deepseek-v3",
            "trace-1",
            "blocked external link",
        );
        let text = String::from_utf8_lossy(&sse);
        assert!(text.contains("event: response.failed"));
        assert!(text.contains("CONTENT_POLICY_VIOLATION"));
        assert!(text.contains("\"retryable\":false"));
    }
}
