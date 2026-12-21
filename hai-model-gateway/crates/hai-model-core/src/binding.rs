//! Contract 3a: API Key authorization (`hai:apikey:*`), IP/MAC policy checks,
//! and immutable `ModelAssetBindingV2` (`hai:model_binding:v2:*`) strictly isolated
//! from legacy `hai:asset:*` cache keys.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use chrono::{DateTime, Duration, Utc};
use hai_llm_protocol::{LlmProtocol, ModelCapabilityDescriptor};
use hai_quota_core::{PriorityLane, QuotaLimits};
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};

pub const API_KEY_PREFIX: &str = "hai:apikey:";
pub const MODEL_BINDING_V2_PREFIX: &str = "hai:model_binding:v2:";
pub const MODEL_BINDING_PTR_V2_PREFIX: &str = "hai:model_binding_ptr:v2:";

pub fn api_key_cache_key(api_key: &str, asset_id: &str, version: Option<&str>) -> String {
    match version.filter(|v| !v.trim().is_empty()) {
        Some(v) => format!("{API_KEY_PREFIX}{api_key}:asset:{asset_id}:version:{}", v.trim()),
        None => format!("{API_KEY_PREFIX}{api_key}:asset:{asset_id}"),
    }
}

/// Strictly isolated v2 binding key — NEVER reads or writes legacy `hai:asset:*`.
pub fn model_binding_v2_key(asset_id: &str, resolved_asset_version: &str) -> String {
    format!("{MODEL_BINDING_V2_PREFIX}{asset_id}:version:{resolved_asset_version}")
}

/// Subject default version pointer key (avoids duplicating full binding per subject).
pub fn model_binding_ptr_v2_key(asset_id: &str, subject_key: &str) -> String {
    let subject_hash = format!("{:x}", Sha256::digest(subject_key.as_bytes()));
    format!("{MODEL_BINDING_PTR_V2_PREFIX}{asset_id}:subject:{subject_hash}")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VersionPointer {
    pub resolved_asset_version: String,
}

fn default_api_key_expired_at() -> DateTime<Utc> {
    Utc::now() + Duration::seconds(60)
}

fn deserialize_api_key_expired_at<'de, D>(deserializer: D) -> Result<DateTime<Utc>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<String>::deserialize(deserializer)?;
    let Some(value) = value.map(|v| v.trim().to_string()) else {
        return Ok(default_api_key_expired_at());
    };
    if value.is_empty() {
        return Ok(default_api_key_expired_at());
    }
    value
        .parse::<DateTime<Utc>>()
        .map_err(serde::de::Error::custom)
}

/// Compatible with existing SpaceGate Redis `hai:apikey:*` JSON schema.
/// Note: deliberately does NOT use `deny_unknown_fields` for rolling-upgrade compatibility.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiKeyAuthRecord {
    #[serde(default)]
    pub api_key_id: String,
    #[serde(default)]
    pub subject_type: Option<String>,
    #[serde(default)]
    pub subject_id: Option<String>,
    #[serde(default)]
    pub app_id: Option<String>,
    #[serde(default)]
    pub own_paths: String,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub asset_ids: Vec<String>,
    #[serde(default)]
    pub allow_ips: Vec<String>,
    #[serde(default)]
    pub deny_ips: Vec<String>,
    #[serde(default)]
    pub allow_mac_addrs: Vec<String>,
    #[serde(default)]
    pub deny_mac_addrs: Vec<String>,
    #[serde(
        default = "default_api_key_expired_at",
        deserialize_with = "deserialize_api_key_expired_at"
    )]
    pub expired_at: DateTime<Utc>,
    /// Explicit entitlement list for `X-Hai-Priority-Lane` (e.g. `["P0", "P1", "P2"]`).
    #[serde(default)]
    pub allowed_priority_lanes: Vec<PriorityLane>,
    /// Convenience boolean entitlement matching `priority_lane:p0`.
    #[serde(default)]
    pub allow_priority_p0: bool,
}

impl ApiKeyAuthRecord {
    pub fn subject_key(&self) -> String {
        if let Some(kind) = self.subject_type.as_deref() {
            if let Some(id) = self.subject_id.as_deref().filter(|v| !v.is_empty()) {
                return format!("{kind}:{id}");
            }
        }
        if let Some(owner) = self.owner.as_deref().filter(|v| !v.is_empty()) {
            return format!("user:{owner}");
        }
        if let Some(app) = self.app_id.as_deref().filter(|v| !v.is_empty()) {
            return format!("application:{app}");
        }
        format!("key:{}", self.api_key_id)
    }

    pub fn is_p0_authorized(&self) -> bool {
        self.allow_priority_p0 || self.allowed_priority_lanes.contains(&PriorityLane::P0)
    }

    pub fn authorizes_asset(&self, asset_id: &str) -> bool {
        self.asset_ids.is_empty() || self.asset_ids.iter().any(|id| id == asset_id)
    }

    pub fn is_expired(&self, now: DateTime<Utc>) -> bool {
        self.expired_at <= now
    }

    pub fn check_client_network(&self, client_ip: &str, client_mac: Option<&str>) -> Result<(), String> {
        if !self.deny_ips.is_empty() || !self.allow_ips.is_empty() {
            let ip: IpAddr = client_ip
                .parse()
                .map_err(|_| format!("invalid client IP `{client_ip}`"))?;
            if self.deny_ips.iter().any(|rule| ip_matches_rule(ip, rule)) {
                return Err(format!("client IP `{client_ip}` is explicitly denied"));
            }
            if !self.allow_ips.is_empty()
                && !self.allow_ips.iter().any(|rule| ip_matches_rule(ip, rule))
            {
                return Err(format!("client IP `{client_ip}` is not in allow_ips"));
            }
        }

        if !self.deny_mac_addrs.is_empty() || !self.allow_mac_addrs.is_empty() {
            let mac = client_mac
                .map(|m| m.trim().to_ascii_lowercase())
                .filter(|m| !m.is_empty());
            if let Some(mac) = &mac {
                if self
                    .deny_mac_addrs
                    .iter()
                    .any(|rule| rule.trim().eq_ignore_ascii_case(mac))
                {
                    return Err("client MAC address is explicitly denied".into());
                }
            }
            if !self.allow_mac_addrs.is_empty() {
                match mac {
                    Some(mac)
                        if self
                            .allow_mac_addrs
                            .iter()
                            .any(|rule| rule.trim().eq_ignore_ascii_case(&mac)) => {}
                    _ => return Err("client MAC address is not in allow_mac_addrs".into()),
                }
            }
        }
        Ok(())
    }
}

fn ip_matches_rule(ip: IpAddr, rule: &str) -> bool {
    let trimmed = rule.trim();
    if trimmed == "*" {
        return true;
    }
    if let Ok(exact) = trimmed.parse::<IpAddr>() {
        return ip == exact;
    }
    let Some((net_str, prefix_str)) = trimmed.split_once('/') else {
        return false;
    };
    let Ok(prefix) = prefix_str.parse::<u8>() else {
        return false;
    };
    match (ip, net_str.parse::<IpAddr>()) {
        (IpAddr::V4(ip4), Ok(IpAddr::V4(net4))) if prefix <= 32 => {
            ipv4_in_cidr(ip4, net4, prefix)
        }
        (IpAddr::V6(ip6), Ok(IpAddr::V6(net6))) if prefix <= 128 => {
            ipv6_in_cidr(ip6, net6, prefix)
        }
        _ => false,
    }
}

fn ipv4_in_cidr(ip: Ipv4Addr, net: Ipv4Addr, prefix: u8) -> bool {
    let mask = if prefix == 0 {
        0u32
    } else {
        !0u32 << (32 - prefix)
    };
    (u32::from(ip) & mask) == (u32::from(net) & mask)
}

fn ipv6_in_cidr(ip: Ipv6Addr, net: Ipv6Addr, prefix: u8) -> bool {
    let mask = if prefix == 0 {
        0u128
    } else {
        !0u128 << (128 - prefix)
    };
    (u128::from(ip) & mask) == (u128::from(net) & mask)
}

/// Asset-level limits inside `ModelAssetBindingV2`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AssetLimits {
    pub max_concurrent: Option<u32>,
    pub qps_limit: Option<u32>,
    pub timeout_sec: Option<u64>,
    #[serde(default)]
    pub pool_id: Option<String>,
    #[serde(default)]
    pub pool_max_concurrent: Option<u32>,
}

impl From<&AssetLimits> for QuotaLimits {
    fn from(v: &AssetLimits) -> Self {
        Self {
            max_concurrent: v.max_concurrent,
            qps_limit: v.qps_limit,
            timeout_sec: v.timeout_sec,
            pool_id: v.pool_id.clone(),
            pool_max_concurrent: v.pool_max_concurrent,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RoutingStrategy {
    #[default]
    FirstAvailable,
    Weighted,
    LoadAwareP2c,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CrossProtocolMode {
    #[default]
    Strict,
    BestEffort,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoutingPolicy {
    #[serde(default)]
    pub strategy: RoutingStrategy,
    #[serde(default = "default_max_attempts")]
    pub max_attempts: usize,
    #[serde(default)]
    pub retry_on_unknown_outcome: bool,
    #[serde(default)]
    pub cross_protocol_mode: CrossProtocolMode,
}

fn default_max_attempts() -> usize {
    3
}

impl Default for RoutingPolicy {
    fn default() -> Self {
        Self {
            strategy: RoutingStrategy::FirstAvailable,
            max_attempts: default_max_attempts(),
            retry_on_unknown_outcome: false,
            cross_protocol_mode: CrossProtocolMode::Strict,
        }
    }
}

/// Both capture flags default strictly to `false` per compliance redline.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditPolicy {
    #[serde(default)]
    pub capture_client_bodies: bool,
    #[serde(default)]
    pub capture_provider_bodies: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SecretTargetType {
    Header,
    Query,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretParam {
    pub secret_key: String,
    #[serde(rename = "type", default)]
    pub target_type: Option<SecretTargetType>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub header_name: String,
    #[serde(default)]
    pub required: bool,
}

impl SecretParam {
    pub fn effective_target_type(&self) -> SecretTargetType {
        self.target_type.unwrap_or(SecretTargetType::Header)
    }

    pub fn effective_name(&self) -> Option<&str> {
        self.name
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .or_else(|| Some(self.header_name.trim()))
            .filter(|v| !v.is_empty())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemberLimits {
    pub max_concurrent: Option<u32>,
    pub qps_limit: Option<u32>,
    pub timeout_sec: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BindingMember {
    pub member_id: String,
    #[serde(default)]
    pub config_order: u32,
    #[serde(default)]
    pub compute_target_id: Option<String>,
    #[serde(default)]
    pub provider: String,
    pub protocol: LlmProtocol,
    pub upstream_model_id: String,
    pub runtime_endpoint: String,
    #[serde(default)]
    pub runtime_endpoint_method: Vec<String>,
    /// Weekly hour slots in `Asia/Shanghai` (`0..=167`; empty means all 168 hours).
    #[serde(default)]
    pub runtime_hours: Vec<u16>,
    #[serde(default)]
    pub secret_id: Option<String>,
    #[serde(default)]
    pub secret_params: Vec<SecretParam>,
    #[serde(default)]
    pub capability: Option<ModelCapabilityDescriptor>,
    #[serde(default)]
    pub weight: u32,
    #[serde(default)]
    pub priority: u32,
    #[serde(default)]
    pub limits: MemberLimits,
}

impl BindingMember {
    pub fn effective_capability(&self) -> ModelCapabilityDescriptor {
        if let Some(cap) = &self.capability {
            cap.clone()
        } else {
            let mut cap = ModelCapabilityDescriptor::default_openai_chat(&self.upstream_model_id);
            cap.native_protocols = vec![self.protocol];
            cap
        }
    }

    pub fn allows_method(&self, method: &http::Method) -> bool {
        if self.runtime_endpoint_method.is_empty() {
            return true;
        }
        let m = method.as_str();
        self.runtime_endpoint_method
            .iter()
            .any(|allowed| allowed.trim().eq_ignore_ascii_case(m))
    }

    pub fn active_at_shanghai_hour(&self, hour_of_week: u16) -> bool {
        self.runtime_hours.is_empty() || self.runtime_hours.contains(&hour_of_week)
    }
}

/// Object A: Immutable logical release binding (contains NO plaintext upstream credentials).
/// Forward-compatible: unknown JSON fields are ignored while `schema_version` and required
/// fields are strictly validated.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelAssetBindingV2 {
    pub schema_version: u32,
    pub asset_id: String,
    pub resolved_asset_version: String,
    #[serde(default)]
    pub own_paths: String,
    pub asset_type: String,
    pub asset_status: String,
    #[serde(default = "default_runtime")]
    pub asset_mode: String,
    #[serde(default)]
    pub asset_limits: AssetLimits,
    #[serde(default)]
    pub routing_policy: RoutingPolicy,
    #[serde(default)]
    pub allowed_output_targets: Vec<String>,
    #[serde(default)]
    pub audit_policy: AuditPolicy,
    #[serde(default)]
    pub members: Vec<BindingMember>,
}

fn default_runtime() -> String {
    "runtime".to_string()
}

impl ModelAssetBindingV2 {
    pub fn validate(&self) -> Result<(), String> {
        if self.schema_version != 2 {
            return Err(format!(
                "unsupported ModelAssetBindingV2 schema_version `{}` (expected 2)",
                self.schema_version
            ));
        }
        if self.asset_id.trim().is_empty() {
            return Err("binding asset_id must not be empty".into());
        }
        if self.resolved_asset_version.trim().is_empty() {
            return Err("binding resolved_asset_version must not be empty".into());
        }
        if self.asset_type != "model" {
            return Err(format!(
                "binding asset_type `{}` is not `model`",
                self.asset_type
            ));
        }
        if self.asset_status != "published" {
            return Err(format!(
                "asset `{}` status `{}` is not published",
                self.asset_id, self.asset_status
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthBindingError {
    Unauthorized(String),
    Forbidden(String),
    NotFound(String),
    BackendUnavailable(String),
}

impl std::fmt::Display for AuthBindingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unauthorized(m) => write!(f, "unauthorized: {m}"),
            Self::Forbidden(m) => write!(f, "forbidden: {m}"),
            Self::NotFound(m) => write!(f, "not found: {m}"),
            Self::BackendUnavailable(m) => write!(f, "backend unavailable: {m}"),
        }
    }
}

impl std::error::Error for AuthBindingError {}

/// Trait abstracting API Key verification, immutable binding resolution, post-dequeue
/// revalidation, and model catalog queries.
#[allow(async_fn_in_trait)]
pub trait AuthAndBindingProvider: Send + Sync {
    fn verify_api_key(
        &self,
        api_key: &str,
        asset_id: &str,
        requested_version: Option<&str>,
    ) -> impl Future<Output = Result<ApiKeyAuthRecord, AuthBindingError>> + Send;

    fn resolve_binding_v2(
        &self,
        api_key: &str,
        auth: &ApiKeyAuthRecord,
        asset_id: &str,
        requested_version: Option<&str>,
    ) -> impl Future<Output = Result<ModelAssetBindingV2, AuthBindingError>> + Send;

    /// Dequeue revalidation: ensures API Key is still active and the exact originally-bound
    /// `resolved_asset_version` is still published (never drifts to v2).
    fn revalidate_after_dequeue(
        &self,
        api_key: &str,
        asset_id: &str,
        resolved_asset_version: &str,
    ) -> impl Future<Output = Result<ApiKeyAuthRecord, AuthBindingError>> + Send;

    /// Catalog query (`GET /api/v1/model/models`), no body read and no lease acquired.
    fn list_models(
        &self,
        api_key: &str,
        client_ip: &str,
        client_mac: Option<&str>,
    ) -> impl Future<Output = Result<serde_json::Value, AuthBindingError>> + Send;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_binding_v2_with_legacy_protocol_and_ignores_unknown_fields() {
        let raw = r#"{
            "schema_version": 2,
            "asset_id": "hub-asset-deepseek-group",
            "resolved_asset_version": "1.2.0",
            "own_paths": "tenant-a/pub",
            "asset_type": "model",
            "asset_status": "published",
            "future_extra_field": {"nested": true},
            "members": [
                {
                    "member_id": "m1",
                    "config_order": 0,
                    "provider": "gpustack",
                    "protocol": "openai-chat-completions",
                    "upstream_model_id": "DeepSeek-R1",
                    "runtime_endpoint": "http://127.0.0.1:8080/v1",
                    "unknown_member_field": 123
                }
            ]
        }"#;
        let binding: ModelAssetBindingV2 = serde_json::from_str(raw).unwrap();
        binding.validate().unwrap();
        assert_eq!(binding.members[0].protocol, LlmProtocol::OpenAiChatCompletions);
        // Compliance redline: defaults are strictly false
        assert!(!binding.audit_policy.capture_client_bodies);
        assert!(!binding.audit_policy.capture_provider_bodies);
    }

    #[test]
    fn ip_and_mac_policy_enforces_deny_before_allow() {
        let rec = ApiKeyAuthRecord {
            api_key_id: "k1".into(),
            subject_type: None,
            subject_id: None,
            app_id: None,
            own_paths: "t1".into(),
            owner: Some("u1".into()),
            asset_ids: vec!["a1".into()],
            allow_ips: vec!["10.0.0.0/24".into()],
            deny_ips: vec!["10.0.0.9".into()],
            allow_mac_addrs: vec!["aa:bb:cc:dd:ee:ff".into()],
            deny_mac_addrs: vec![],
            expired_at: Utc::now() + Duration::seconds(60),
            allowed_priority_lanes: vec![],
            allow_priority_p0: false,
        };
        assert!(rec.check_client_network("10.0.0.5", Some("AA:BB:CC:DD:EE:FF")).is_ok());
        assert!(rec.check_client_network("10.0.0.9", Some("aa:bb:cc:dd:ee:ff")).is_err());
        assert!(rec.check_client_network("192.168.1.1", Some("aa:bb:cc:dd:ee:ff")).is_err());
    }
}
