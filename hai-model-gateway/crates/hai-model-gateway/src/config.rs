//! Configuration model for `hai-model-gateway` (TOML + environment variable overrides).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use hai_model_core::guard::ContentGuardConfig;
use hai_model_core::pipeline::PipelineConfig;
use hai_model_core::spool::SpoolConfig;
use hai_model_core::trust::{InternalTrustConfig, TimestampCheckMode};
use hai_quota_core::QueueConfig;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GatewayConfig {
    #[serde(default = "default_listen_addr")]
    pub listen_addr: String,
    #[serde(default = "default_instance_id")]
    pub gateway_instance_id: String,
    /// Transport isolation mode (`mtls` or `network_policy`).
    #[serde(default = "default_transport_mode")]
    pub internal_transport_mode: String,
    /// Toggle M1.5 OpenAI Responses API support (`false` = strict M1a Chat-only mode).
    #[serde(default = "default_true")]
    pub enable_responses_api: bool,

    #[serde(default)]
    pub trust: InternalTrustConfig,
    #[serde(default)]
    pub redis: RedisSection,
    #[serde(default)]
    pub queue: QueueConfig,
    #[serde(default)]
    pub hub: HubSection,
    #[serde(default)]
    pub spool: SpoolSection,
    #[serde(default)]
    pub s3: S3Section,
    #[serde(default)]
    pub guard: GuardSection,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RedisSection {
    /// Redis URL (e.g. `redis://127.0.0.1:6379/0`). When empty, falls back to in-memory engines
    /// for standalone unit/local dev testing.
    #[serde(default)]
    pub url: String,
    #[serde(default = "default_binding_ttl_secs")]
    pub binding_cache_ttl_secs: u64,
}

impl Default for RedisSection {
    fn default() -> Self {
        Self {
            url: String::new(),
            binding_cache_ttl_secs: default_binding_ttl_secs(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HubSection {
    #[serde(default = "default_hub_base_url")]
    pub base_url: String,
    #[serde(default)]
    pub service_token: String,
    #[serde(default = "default_observe_ingest_url")]
    pub observe_ingest_url: String,
    #[serde(default = "default_hub_timeout_ms")]
    pub timeout_ms: u64,
    /// When true, allows local compatibility testing against an unmodified legacy Hub
    /// (`/cc/gateway/hai/assets/:id`) while still caching strictly under `hai:model_binding:v2:*`.
    #[serde(default)]
    pub legacy_asset_fallback: bool,
}

impl Default for HubSection {
    fn default() -> Self {
        Self {
            base_url: default_hub_base_url(),
            service_token: String::new(),
            observe_ingest_url: default_observe_ingest_url(),
            timeout_ms: default_hub_timeout_ms(),
            legacy_asset_fallback: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpoolSection {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_spool_dir")]
    pub root_dir: PathBuf,
    #[serde(default = "default_spool_max_bytes")]
    pub max_bytes: u64,
    #[serde(default = "default_spool_max_files")]
    pub max_files: u64,
    #[serde(default = "default_metadata_reserve_ratio")]
    pub metadata_reserve_ratio: f64,
    #[serde(default = "default_audit_retention_days")]
    pub audit_retention_days: i64,
    #[serde(default = "default_body_retention_days")]
    pub body_retention_days: i64,
    #[serde(default = "default_drain_interval_secs")]
    pub drain_interval_secs: u64,
}

impl Default for SpoolSection {
    fn default() -> Self {
        Self {
            enabled: true,
            root_dir: default_spool_dir(),
            max_bytes: default_spool_max_bytes(),
            max_files: default_spool_max_files(),
            metadata_reserve_ratio: default_metadata_reserve_ratio(),
            audit_retention_days: default_audit_retention_days(),
            body_retention_days: default_body_retention_days(),
            drain_interval_secs: default_drain_interval_secs(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct S3Section {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub bucket: String,
    #[serde(default = "default_s3_region")]
    pub region: String,
    #[serde(default)]
    pub access_key_id: String,
    #[serde(default)]
    pub secret_access_key: String,
    #[serde(default = "default_true")]
    pub path_style: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GuardSection {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub check_input: bool,
    #[serde(default)]
    pub blocked_keywords: Vec<String>,
}

impl Default for GuardSection {
    fn default() -> Self {
        Self {
            enabled: true,
            check_input: false,
            blocked_keywords: Vec::new(),
        }
    }
}

fn default_listen_addr() -> String {
    "0.0.0.0:18080".to_string()
}
fn default_instance_id() -> String {
    std::env::var("HOSTNAME").unwrap_or_else(|_| "hai-model-gateway-0".to_string())
}
fn default_transport_mode() -> String {
    "network_policy".to_string()
}
fn default_true() -> bool {
    true
}
fn default_binding_ttl_secs() -> u64 {
    60
}
fn default_hub_base_url() -> String {
    "http://127.0.0.1:8080".to_string()
}
fn default_observe_ingest_url() -> String {
    "http://127.0.0.1:8080/internal/observability/llm-audits".to_string()
}
fn default_hub_timeout_ms() -> u64 {
    5_000
}
fn default_spool_dir() -> PathBuf {
    PathBuf::from("./spool")
}
fn default_spool_max_bytes() -> u64 {
    1024 * 1024 * 1024
}
fn default_spool_max_files() -> u64 {
    100_000
}
fn default_metadata_reserve_ratio() -> f64 {
    0.10
}
fn default_audit_retention_days() -> i64 {
    90
}
fn default_body_retention_days() -> i64 {
    30
}
fn default_drain_interval_secs() -> u64 {
    10
}
fn default_s3_region() -> String {
    "us-east-1".to_string()
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            listen_addr: default_listen_addr(),
            gateway_instance_id: default_instance_id(),
            internal_transport_mode: default_transport_mode(),
            enable_responses_api: true,
            trust: InternalTrustConfig::default(),
            redis: RedisSection::default(),
            queue: QueueConfig::default(),
            hub: HubSection::default(),
            spool: SpoolSection::default(),
            s3: S3Section::default(),
            guard: GuardSection::default(),
        }
    }
}

impl GatewayConfig {
    pub fn load_from_file_and_env(path: Option<&Path>) -> Result<Self, String> {
        let mut cfg = if let Some(p) = path {
            let text = std::fs::read_to_string(p)
                .map_err(|e| format!("failed to read config `{}`: {e}", p.display()))?;
            toml::from_str::<Self>(&text)
                .map_err(|e| format!("failed to parse TOML config `{}`: {e}", p.display()))?
        } else {
            Self::default()
        };

        // Environment variable overrides for Kubernetes Deployment/StatefulSet injection.
        if let Ok(v) = std::env::var("HAI_MGW_LISTEN_ADDR") {
            if !v.trim().is_empty() {
                cfg.listen_addr = v;
            }
        }
        if let Ok(v) = std::env::var("HAI_MGW_INSTANCE_ID") {
            if !v.trim().is_empty() {
                cfg.gateway_instance_id = v;
            }
        }
        if let Ok(v) = std::env::var("HAI_MGW_ENABLE_RESPONSES") {
            cfg.enable_responses_api = v == "1" || v.eq_ignore_ascii_case("true");
        }
        if let Ok(v) = std::env::var("HAI_MGW_TRUST_ENABLED") {
            cfg.trust.enabled = v == "1" || v.eq_ignore_ascii_case("true");
        }
        if let Ok(v) = std::env::var("HAI_MGW_TRUST_TIMESTAMP_MODE") {
            if let Some(mode) = TimestampCheckMode::parse_str(&v) {
                cfg.trust.timestamp_mode = mode;
            }
        }
        if let Ok(v) = std::env::var("HAI_MGW_TRUST_MAX_SKEW_MS") {
            if let Ok(ms) = v.parse::<i64>() {
                cfg.trust.max_skew_ms = ms;
            }
        }
        if let Ok(v) = std::env::var("HAI_MGW_TRUST_KEYS_JSON") {
            if let Ok(parsed) = serde_json::from_str::<HashMap<String, String>>(&v) {
                cfg.trust.keys = parsed;
            }
        }
        if let Ok(v) = std::env::var("HAI_MGW_REDIS_URL") {
            cfg.redis.url = v;
        }
        if let Ok(v) = std::env::var("HAI_MGW_QUEUE_NAMESPACE") {
            if !v.trim().is_empty() {
                cfg.queue.namespace = v;
            }
        }
        if let Ok(v) = std::env::var("HAI_MGW_QUEUE_EPOCH") {
            if let Ok(u) = uuid::Uuid::parse_str(v.trim()) {
                cfg.queue.epoch = u;
            }
        }
        if let Ok(v) = std::env::var("HAI_MGW_HUB_BASE_URL") {
            if !v.trim().is_empty() {
                cfg.hub.base_url = v;
            }
        }
        if let Ok(v) = std::env::var("HAI_MGW_SERVICE_TOKEN") {
            cfg.hub.service_token = v;
        }
        if let Ok(v) = std::env::var("HAI_MGW_OBSERVE_INGEST_URL") {
            if !v.trim().is_empty() {
                cfg.hub.observe_ingest_url = v;
            }
        }
        if let Ok(v) = std::env::var("HAI_MGW_SPOOL_DIR") {
            if !v.trim().is_empty() {
                cfg.spool.root_dir = PathBuf::from(v);
            }
        }
        if let Ok(v) = std::env::var("HAI_MGW_SPOOL_DRAIN_SECS") {
            if let Ok(secs) = v.parse::<u64>() {
                cfg.spool.drain_interval_secs = secs.max(1);
            }
        }
        if let Ok(v) = std::env::var("HAI_MGW_S3_ENDPOINT") {
            if !v.trim().is_empty() {
                cfg.s3.endpoint = v;
                cfg.s3.enabled = true;
            }
        }
        if let Ok(v) = std::env::var("HAI_MGW_S3_BUCKET") {
            if !v.trim().is_empty() {
                cfg.s3.bucket = v;
            }
        }
        if let Ok(v) = std::env::var("HAI_MGW_S3_ACCESS_KEY_ID") {
            cfg.s3.access_key_id = v;
        }
        if let Ok(v) = std::env::var("HAI_MGW_S3_SECRET_ACCESS_KEY") {
            cfg.s3.secret_access_key = v;
        }

        Ok(cfg)
    }

    pub fn to_pipeline_config(&self) -> PipelineConfig {
        PipelineConfig {
            gateway_instance_id: self.gateway_instance_id.clone(),
            enable_responses_api: self.enable_responses_api,
            trust: self.trust.clone(),
            content_guard: ContentGuardConfig {
                enabled: self.guard.enabled,
                check_input: self.guard.check_input,
                blocked_keywords: self.guard.blocked_keywords.clone(),
            },
            audit_retention_days: self.spool.audit_retention_days,
            body_retention_days: self.spool.body_retention_days,
            max_captured_body_bytes: hai_model_core::audit::DEFAULT_MAX_CAPTURED_BODY_BYTES,
            always_revalidate_after_dequeue: true,
        }
    }

    pub fn to_spool_config(&self) -> SpoolConfig {
        SpoolConfig {
            root_dir: self.spool.root_dir.clone(),
            gateway_instance_id: self.gateway_instance_id.clone(),
            max_bytes: self.spool.max_bytes,
            max_files: self.spool.max_files,
            metadata_reserve_ratio: self.spool.metadata_reserve_ratio,
        }
    }
}
