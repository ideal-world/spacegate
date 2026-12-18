//! Capability pre-check (before queueing), `Asia/Shanghai` weekly hour slot (`0..=167`)
//! filtering, and M1a/M1.5 `first_available` (`config_order` ascending) candidate ordering.

use chrono::{DateTime, Datelike, FixedOffset, Timelike, Utc};
use hai_llm_protocol::{
    determine_conversion_mode, validate_request_capabilities, ConversionMode, GatewayErrorCode,
    GatewayErrorEnvelope, LlmProtocol, RequestCapabilityRequirements,
};
use http::Method;
use serde_json::Value;

use crate::binding::{BindingMember, CrossProtocolMode, ModelAssetBindingV2};

/// Fixed UTC+8 offset for `Asia/Shanghai` (no DST).
pub fn shanghai_hour_of_week(now_utc: DateTime<Utc>) -> u16 {
    let shanghai = FixedOffset::east_opt(8 * 3600).expect("valid UTC+8 offset");
    let local = now_utc.with_timezone(&shanghai);
    let weekday_idx = local.weekday().num_days_from_monday() as u16; // Mon=0 .. Sun=6
    let hour = local.hour() as u16; // 0..23
    weekday_idx * 24 + hour // 0..=167
}

/// Inspect a parsed JSON request body and extract `RequestCapabilityRequirements`.
pub fn extract_request_capabilities(
    inbound_protocol: LlmProtocol,
    body_json: &Value,
) -> RequestCapabilityRequirements {
    let stream = body_json
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let uses_tools = body_json
        .get("tools")
        .and_then(Value::as_array)
        .map_or(false, |a| !a.is_empty())
        || body_json
            .get("tool_choice")
            .map_or(false, |v| !v.is_null() && v.as_str() != Some("none"));

    let uses_parallel_tool_calls = body_json
        .get("parallel_tool_calls")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let uses_reasoning_effort = body_json
        .get("reasoning")
        .and_then(|r| r.get("effort"))
        .and_then(Value::as_str)
        .map_or(false, |s| !s.trim().is_empty())
        || body_json
            .get("reasoning_effort")
            .and_then(Value::as_str)
            .map_or(false, |s| !s.trim().is_empty());

    let uses_previous_response_id = body_json
        .get("previous_response_id")
        .and_then(Value::as_str)
        .map_or(false, |s| !s.trim().is_empty());

    let uses_vision = detect_vision_content(body_json);

    let mut req = RequestCapabilityRequirements::basic(inbound_protocol, stream);
    req.uses_tools = uses_tools;
    req.uses_parallel_tool_calls = uses_parallel_tool_calls;
    req.uses_reasoning_effort = uses_reasoning_effort;
    req.uses_previous_response_id = uses_previous_response_id;
    req.uses_vision = uses_vision;
    req
}

fn detect_vision_content(body: &Value) -> bool {
    // OpenAI Chat `messages[].content[]`
    if let Some(messages) = body.get("messages").and_then(Value::as_array) {
        for msg in messages {
            if let Some(parts) = msg.get("content").and_then(Value::as_array) {
                for part in parts {
                    if let Some(kind) = part.get("type").and_then(Value::as_str) {
                        if kind == "image_url" || kind == "input_image" || kind == "image" {
                            return true;
                        }
                    }
                }
            }
        }
    }
    // OpenAI Responses `input[]`
    if let Some(input) = body.get("input").and_then(Value::as_array) {
        for item in input {
            if let Some(kind) = item.get("type").and_then(Value::as_str) {
                if kind == "input_image" || kind == "image_url" {
                    return true;
                }
            }
            if let Some(parts) = item.get("content").and_then(Value::as_array) {
                for part in parts {
                    if let Some(kind) = part.get("type").and_then(Value::as_str) {
                        if kind == "input_image" || kind == "image_url" || kind == "image" {
                            return true;
                        }
                    }
                }
            }
        }
    }
    false
}

#[derive(Debug, Clone)]
pub struct CandidateMember {
    pub member: BindingMember,
    pub conversion_mode: ConversionMode,
}

/// Pre-check capability compatibility BEFORE entering the quota queue.
/// If NO member in the immutable release binding can legally satisfy the request
/// (ignoring time-of-week schedule), immediately reject with `400 PROTOCOL_CAPABILITY_UNSUPPORTED`.
pub fn precheck_binding_capabilities(
    binding: &ModelAssetBindingV2,
    method: &Method,
    requirements: &RequestCapabilityRequirements,
) -> Result<(), GatewayErrorEnvelope> {
    if binding.members.is_empty() {
        return Err(GatewayErrorEnvelope::new(
            GatewayErrorCode::ModelBackendUnavailable,
            format!("model asset `{}` has no configured members", binding.asset_id),
        ));
    }

    let strict = binding.routing_policy.cross_protocol_mode == CrossProtocolMode::Strict;
    let mut last_reject_msg = None;

    for member in &binding.members {
        if !member.allows_method(method) {
            continue;
        }
        let cap = member.effective_capability();
        let mode = determine_conversion_mode(requirements.operation, member.protocol);
        if mode == ConversionMode::Unsupported {
            last_reject_msg = Some(format!(
                "no supported protocol conversion from {} to {}",
                requirements.operation, member.protocol
            ));
            continue;
        }
        match validate_request_capabilities(requirements, Some(&cap), member.protocol, strict) {
            Ok(_) => return Ok(()),
            Err(reason) => {
                last_reject_msg = Some(reason.message);
            }
        }
    }

    Err(GatewayErrorEnvelope::new(
        GatewayErrorCode::ProtocolCapabilityUnsupported,
        last_reject_msg.unwrap_or_else(|| {
            format!(
                "no member in release `{}@{}` supports requested capabilities",
                binding.asset_id, binding.resolved_asset_version
            )
        }),
    ))
}

/// Select ordered compatible candidate members active at `now_utc` (`Asia/Shanghai` hour slot).
/// Per M1a/M1.5 freeze contract (§3.2 / G5): strictly sorts by `config_order` ascending
/// (`first_available`), ignoring `weight` and `priority` to preserve 100% legacy equivalence.
pub fn select_candidates(
    binding: &ModelAssetBindingV2,
    method: &Method,
    requirements: &RequestCapabilityRequirements,
    now_utc: DateTime<Utc>,
) -> Result<Vec<CandidateMember>, GatewayErrorEnvelope> {
    let hour_of_week = shanghai_hour_of_week(now_utc);
    let strict = binding.routing_policy.cross_protocol_mode == CrossProtocolMode::Strict;

    let mut active_any_method = false;
    let mut candidates = Vec::new();
    let mut last_cap_reject = None;

    for member in &binding.members {
        if !member.active_at_shanghai_hour(hour_of_week) {
            continue;
        }
        active_any_method = true;
        if !member.allows_method(method) {
            continue;
        }
        let mode = determine_conversion_mode(requirements.operation, member.protocol);
        if mode == ConversionMode::Unsupported {
            last_cap_reject = Some(format!(
                "unsupported conversion {} -> {}",
                requirements.operation, member.protocol
            ));
            continue;
        }
        let cap = member.effective_capability();
        match validate_request_capabilities(requirements, Some(&cap), member.protocol, strict) {
            Ok(mode) => candidates.push(CandidateMember {
                member: member.clone(),
                conversion_mode: mode,
            }),
            Err(reason) => {
                last_cap_reject = Some(reason.message);
            }
        }
    }

    if candidates.is_empty() {
        if !active_any_method {
            return Err(GatewayErrorEnvelope::new(
                GatewayErrorCode::ModelBackendUnavailable,
                format!(
                    "no member active in current Asia/Shanghai hour slot ({hour_of_week}) for `{}`",
                    binding.asset_id
                ),
            ));
        }
        return Err(GatewayErrorEnvelope::new(
            GatewayErrorCode::ProtocolCapabilityUnsupported,
            last_cap_reject.unwrap_or_else(|| {
                "no active member satisfies requested capabilities".to_string()
            }),
        ));
    }

    // M1a/M1.5: strict `config_order` ascending (`first_available`), ignoring `weight` & `priority`.
    candidates.sort_by_key(|c| c.member.config_order);
    Ok(candidates)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::binding::{AssetLimits, AuditPolicy, MemberLimits, RoutingPolicy};
    use chrono::TimeZone;
    use hai_llm_protocol::ModelCapabilityDescriptor;

    fn make_member(id: &str, config_order: u32, weight: u32, priority: u32, hours: Vec<u16>) -> BindingMember {
        BindingMember {
            member_id: id.into(),
            config_order,
            compute_target_id: None,
            provider: "gpustack".into(),
            protocol: LlmProtocol::OpenAiChatCompletions,
            upstream_model_id: format!("model-{id}"),
            runtime_endpoint: "http://127.0.0.1:8080/v1".into(),
            runtime_endpoint_method: vec!["POST".into()],
            runtime_hours: hours,
            secret_id: None,
            secret_params: vec![],
            capability: Some(ModelCapabilityDescriptor::default_openai_chat(format!("model-{id}"))),
            weight,
            priority,
            limits: MemberLimits::default(),
        }
    }

    #[test]
    fn g5_first_available_selects_config_order_0_ignoring_opposite_weights() {
        // Two overlapping members where weight & priority favor m1, but config_order favors m0.
        let m1 = make_member("m-high-weight", 1, 999, 1, vec![0, 1, 2]);
        let m0 = make_member("m-first-order", 0, 1, 99, vec![0, 1, 2]);
        let binding = ModelAssetBindingV2 {
            schema_version: 2,
            asset_id: "group-1".into(),
            resolved_asset_version: "1.0.0".into(),
            own_paths: "t1".into(),
            asset_type: "model".into(),
            asset_status: "published".into(),
            asset_mode: "runtime".into(),
            asset_limits: AssetLimits::default(),
            routing_policy: RoutingPolicy::default(),
            allowed_output_targets: vec![],
            audit_policy: AuditPolicy::default(),
            members: vec![m1, m0],
        };

        // Monday 01:30 Asia/Shanghai = Sunday 17:30 UTC -> hour_of_week = 1
        let now = Utc.with_ymd_and_hms(2026, 12, 13, 17, 30, 0).unwrap();
        assert_eq!(shanghai_hour_of_week(now), 1);

        let req = RequestCapabilityRequirements::basic(LlmProtocol::OpenAiChatCompletions, false);
        for _ in 0..20 {
            let selected = select_candidates(&binding, &Method::POST, &req, now).unwrap();
            assert_eq!(selected[0].member.member_id, "m-first-order");
        }
    }

    #[test]
    fn precheck_rejects_previous_response_id_for_chat_only_group_before_queue() {
        let m0 = make_member("m0", 0, 100, 1, vec![]);
        let binding = ModelAssetBindingV2 {
            schema_version: 2,
            asset_id: "chat-only".into(),
            resolved_asset_version: "1.0.0".into(),
            own_paths: "t1".into(),
            asset_type: "model".into(),
            asset_status: "published".into(),
            asset_mode: "runtime".into(),
            asset_limits: AssetLimits::default(),
            routing_policy: RoutingPolicy::default(),
            allowed_output_targets: vec![],
            audit_policy: AuditPolicy::default(),
            members: vec![m0],
        };

        let body = serde_json::json!({
            "model": "chat-only",
            "input": "hello",
            "previous_response_id": "resp_123"
        });
        let req = extract_request_capabilities(LlmProtocol::OpenAiResponses, &body);
        let err = precheck_binding_capabilities(&binding, &Method::POST, &req).unwrap_err();
        assert_eq!(err.code, GatewayErrorCode::ProtocolCapabilityUnsupported);
    }
}
