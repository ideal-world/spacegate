use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub const QUOTA_QPS_PREFIX: &str = "hai:quota:qps:";
pub const QUOTA_LEASE_PREFIX: &str = "hai:quota:lease:";

/// Compute the exact namespace key prefix matching SpaceGate `hai-quota` (`hq:{sha256(namespace)}`).
pub fn namespace_prefix(namespace: &str) -> String {
    let digest = format!("{:x}", Sha256::digest(namespace.as_bytes()));
    format!("hq:{{{digest}}}")
}

pub fn quota_qps_key(asset_id: &str) -> String {
    format!("{QUOTA_QPS_PREFIX}{asset_id}")
}

pub fn quota_lease_key(asset_id: &str) -> String {
    format!("{QUOTA_LEASE_PREFIX}{asset_id}")
}

pub fn pool_lease_key(namespace: &str, pool_id: &str) -> String {
    format!("{}:pool:{pool_id}:lease", namespace_prefix(namespace))
}

pub fn asset_ticket_key(namespace: &str, request_id: Uuid) -> String {
    format!("{}:asset:ticket:{request_id}", namespace_prefix(namespace))
}

pub fn control_key(namespace: &str) -> String {
    format!("{}:control", namespace_prefix(namespace))
}

pub fn management_request_key(namespace: &str, request_id: Uuid) -> String {
    format!(
        "{}:management:request:{request_id}",
        namespace_prefix(namespace)
    )
}

/// Priority lane aligned with `X-Hai-Priority-Lane`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
pub enum PriorityLane {
    P0,
    #[default]
    P1,
    P2,
}

impl PriorityLane {
    pub fn parse_strict(raw: &str) -> Option<Self> {
        match raw.trim() {
            "P0" => Some(Self::P0),
            "P1" => Some(Self::P1),
            "P2" => Some(Self::P2),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::P0 => "P0",
            Self::P1 => "P1",
            Self::P2 => "P2",
        }
    }

    /// Smaller value means higher scheduling priority.
    pub const fn rank(self) -> u8 {
        match self {
            Self::P0 => 0,
            Self::P1 => 1,
            Self::P2 => 2,
        }
    }
}

/// Pure admission limits decoupled from legacy `AssetRecord` and JSON rewrites.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuotaLimits {
    pub max_concurrent: Option<u32>,
    pub qps_limit: Option<u32>,
    pub timeout_sec: Option<u64>,
    /// Optional shared resource pool ID (for cross-asset shared concurrency limits).
    pub pool_id: Option<String>,
    pub pool_max_concurrent: Option<u32>,
}

/// Shared configuration mounted from the same K8s ConfigMap as SpaceGate `hai-quota`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueueConfig {
    pub namespace: String,
    pub epoch: Uuid,
    /// When true, adopt an existing healthy epoch in `{ns}:control` during bootstrap.
    #[serde(default = "default_true")]
    pub adopt_existing_epoch: bool,
    /// Maximum synchronous wait time while queued before returning 429 `MODEL_GROUP_OVERLOADED`.
    #[serde(default = "default_wait_timeout_ms")]
    pub wait_timeout_ms: u64,
    #[serde(default = "default_poll_interval_ms")]
    pub poll_interval_ms: u64,
    #[serde(default = "default_lease_ttl_ms")]
    pub lease_ttl_ms: u64,
    #[serde(default = "default_renew_interval_ms")]
    pub renew_interval_ms: u64,
    #[serde(default = "default_rpc_timeout_ms")]
    pub rpc_timeout_ms: u64,
    #[serde(default = "default_retry_after_secs")]
    pub retry_after_secs: u64,
}

fn default_true() -> bool {
    true
}
fn default_wait_timeout_ms() -> u64 {
    15_000
}
fn default_poll_interval_ms() -> u64 {
    50
}
fn default_lease_ttl_ms() -> u64 {
    30_000
}
fn default_renew_interval_ms() -> u64 {
    8_000
}
fn default_rpc_timeout_ms() -> u64 {
    1_500
}
fn default_retry_after_secs() -> u64 {
    5
}

impl Default for QueueConfig {
    fn default() -> Self {
        Self {
            namespace: "hai-default".to_string(),
            epoch: Uuid::nil(),
            adopt_existing_epoch: true,
            wait_timeout_ms: default_wait_timeout_ms(),
            poll_interval_ms: default_poll_interval_ms(),
            lease_ttl_ms: default_lease_ttl_ms(),
            renew_interval_ms: default_renew_interval_ms(),
            rpc_timeout_ms: default_rpc_timeout_ms(),
            retry_after_secs: default_retry_after_secs(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct AdmissionRequest {
    pub request_id: Uuid,
    pub asset_id: String,
    pub asset_version: String,
    pub tenant_key: String,
    pub priority_lane: PriorityLane,
    pub limits: QuotaLimits,
    /// Optional per-request override of wait timeout (in milliseconds).
    pub wait_timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueueStatusSnapshot {
    pub asset_id: String,
    pub active_leases: usize,
    pub queued_requests: usize,
    pub max_concurrent: Option<u32>,
    pub pool_id: Option<String>,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuotaError {
    RateLimited { retry_after_secs: u64 },
    ConcurrentRejected { retry_after_secs: u64 },
    QueueWaitTimeout { retry_after_secs: u64 },
    Cancelled,
    RecoveryRequired,
    StateConflict,
    BackendUnavailable(String),
}

impl QuotaError {
    pub fn retry_after_secs(&self) -> Option<u64> {
        match self {
            Self::RateLimited { retry_after_secs }
            | Self::ConcurrentRejected { retry_after_secs }
            | Self::QueueWaitTimeout { retry_after_secs } => Some(*retry_after_secs),
            _ => None,
        }
    }
}

impl std::fmt::Display for QuotaError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::RateLimited { retry_after_secs } => {
                write!(f, "rate limited (retry after {retry_after_secs}s)")
            }
            Self::ConcurrentRejected { retry_after_secs } => {
                write!(f, "concurrent capacity full (retry after {retry_after_secs}s)")
            }
            Self::QueueWaitTimeout { retry_after_secs } => {
                write!(f, "queue wait budget exhausted (retry after {retry_after_secs}s)")
            }
            Self::Cancelled => write!(f, "request cancelled while queued or active"),
            Self::RecoveryRequired => write!(f, "queue recovery required (epoch/run_id mismatch)"),
            Self::StateConflict => write!(f, "queue state conflict"),
            Self::BackendUnavailable(msg) => write!(f, "quota backend unavailable: {msg}"),
        }
    }
}

impl std::error::Error for QuotaError {}
