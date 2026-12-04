//! Public configuration, reload DTOs, error types, and repository state for dynamic plugins.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use spacegate_plugin_abi::SG_ABI_MAJOR;

pub(super) const DEFAULT_MAX_ERROR_BYTES: usize = 64 * 1024;
pub(super) const DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS: u64 = 30_000;
pub(super) const CONFIRM_TOKEN_TTL_SECS: u64 = 60;

/// Options controlling ABI handshake validation and optional runtime guards.
///
/// Aggressive runtime limits (file size, body size, call timeout, concurrency limit, circuit
/// breaker) are **disabled by default** so legitimate large, slow, or high-concurrency plugins
/// are never falsely blocked; operators may opt in via `SPACEGATE_DYLIB_*` environment variables
/// or explicit [`DylibLoadOptions`].
#[derive(Debug, Clone)]
pub struct DylibLoadOptions {
    /// Reject plugins that were not compiled with `panic = "unwind"`.
    pub require_unwind_panic: bool,
    /// Optional maximum `.so`/`.dylib` file size on disk (`None` = unlimited).
    pub max_file_bytes: Option<usize>,
    /// Optional maximum body size (in bytes) materialized or returned across FFI (`None` = unlimited).
    pub max_body_bytes: Option<usize>,
    /// Optional maximum serialized action JSON size (in bytes) returned by a callback (`None` = unlimited).
    pub max_action_json_bytes: Option<usize>,
    /// Maximum error message size (in bytes) copied for log/error display truncation.
    pub max_error_bytes: usize,
    /// Optional maximum header operations / headers accepted per action (`None` = unlimited).
    pub max_headers_per_action: Option<usize>,
    /// Optional maximum telemetry fields accepted per action (`None` = unlimited).
    pub max_telemetry_fields: Option<usize>,
    /// Optional timeout for a single `on_request` / `on_response` FFI call (`None` = unlimited).
    pub call_timeout: Option<Duration>,
    /// Optional maximum concurrent blocking FFI calls per plugin instance (`None` = unlimited).
    pub max_concurrent_calls: Option<usize>,
    /// Consecutive plugin panics/timeouts required to open the circuit breaker (`0` = disabled).
    /// Normal plugin business errors (`SG_STATUS_RUNTIME_ERROR`) never count toward this threshold.
    pub circuit_breaker_threshold: u32,
    /// Duration the circuit breaker stays open before allowing a half-open probe request.
    pub circuit_breaker_cooldown: Duration,
    /// Optional SHA-256 hex allowlist; when `Some`, only libraries whose SHA-256 matches are loaded.
    pub allowed_sha256: Option<HashSet<String>>,
}

impl Default for DylibLoadOptions {
    fn default() -> Self {
        let allowed_sha256 = std::env::var("SPACEGATE_DYLIB_ALLOWLIST").ok().and_then(|raw| {
            let set: HashSet<String> = raw
                .split(',')
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect();
            if set.is_empty() {
                None
            } else {
                Some(set)
            }
        });

        Self {
            require_unwind_panic: true,
            max_file_bytes: env_opt_usize("SPACEGATE_DYLIB_MAX_FILE_BYTES"),
            max_body_bytes: env_opt_usize("SPACEGATE_DYLIB_MAX_BODY_BYTES"),
            max_action_json_bytes: env_opt_usize("SPACEGATE_DYLIB_MAX_ACTION_JSON_BYTES"),
            max_error_bytes: DEFAULT_MAX_ERROR_BYTES,
            max_headers_per_action: env_opt_usize("SPACEGATE_DYLIB_MAX_HEADERS_PER_ACTION"),
            max_telemetry_fields: env_opt_usize("SPACEGATE_DYLIB_MAX_TELEMETRY_FIELDS"),
            call_timeout: env_opt_u64("SPACEGATE_DYLIB_CALL_TIMEOUT_MS").map(Duration::from_millis),
            max_concurrent_calls: env_opt_usize("SPACEGATE_DYLIB_MAX_CONCURRENT_CALLS"),
            circuit_breaker_threshold: env_opt_u32("SPACEGATE_DYLIB_CB_THRESHOLD").unwrap_or(0),
            circuit_breaker_cooldown: Duration::from_millis(env_opt_u64("SPACEGATE_DYLIB_CB_COOLDOWN_MS").unwrap_or(DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS)),
            allowed_sha256,
        }
    }
}

fn env_opt_usize(key: &str) -> Option<usize> {
    std::env::var(key).ok().and_then(|v| v.trim().parse::<usize>().ok()).filter(|&n| n > 0)
}

fn env_opt_u64(key: &str) -> Option<u64> {
    std::env::var(key).ok().and_then(|v| v.trim().parse::<u64>().ok()).filter(|&n| n > 0)
}

fn env_opt_u32(key: &str) -> Option<u32> {
    std::env::var(key).ok().and_then(|v| v.trim().parse::<u32>().ok()).filter(|&n| n > 0)
}

/// Per-file outcome included in [`DylibReloadReport`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DylibReloadFileResult {
    pub path: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub codes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Summary of a [`crate::PluginRepository::reload_dylib_dirs`] scan.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct DylibReloadReport {
    /// Plugin codes newly registered or upgraded during this reload.
    pub updated_codes: Vec<String>,
    /// Number of library files skipped because their SHA-256 fingerprint was unchanged.
    pub skipped_unchanged: usize,
    /// Number of library files rejected due to validation/security errors.
    pub rejected_count: usize,
    /// Detailed per-file outcomes.
    pub results: Vec<DylibReloadFileResult>,
}

/// Static preflight status of a candidate `.so`/`.dylib` before confirmation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DylibCandidateStatus {
    New,
    Upgrade,
    Unchanged,
    Rejected,
}

/// Preview record for a single file discovered during pre-confirmation scan.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DylibReloadCandidate {
    pub path: String,
    pub file_size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    pub status: DylibCandidateStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// First-step preview returned before actually loading native dynamic libraries.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DylibReloadPreview {
    pub dirs: Vec<String>,
    pub candidates: Vec<DylibReloadCandidate>,
    pub pending_changes: usize,
    pub confirm_token: String,
    pub expires_in_secs: u64,
    pub warnings: Vec<String>,
}

/// Request payload for the two-step explicit dynamic plugin reload endpoint.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct DylibReloadRequest {
    #[serde(default)]
    pub confirm: bool,
    #[serde(default)]
    pub confirm_token: Option<String>,
}

/// Response payload for the two-step explicit dynamic plugin reload endpoint.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DylibReloadResponse {
    pub executed: bool,
    pub requires_confirmation: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<DylibReloadPreview>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<DylibReloadReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Error returned when a two-step confirmation request cannot proceed.
#[derive(Debug, Clone)]
pub enum DylibConfirmError {
    MissingOrInvalidToken,
    TokenExpired,
    CandidatesChanged,
}

impl fmt::Display for DylibConfirmError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingOrInvalidToken => write!(f, "invalid confirm_token; request a preview first without confirm=true"),
            Self::TokenExpired => write!(f, "confirm_token expired; request a fresh preview before confirming"),
            Self::CandidatesChanged => write!(f, "plugin directory contents changed since preview; request a fresh preview before confirming"),
        }
    }
}

impl std::error::Error for DylibConfirmError {}

#[derive(Debug, Clone)]
pub(super) struct LoadedDylibRecord {
    pub(super) sha256: String,
    pub(super) codes: Vec<String>,
}

#[derive(Debug, Clone)]
pub(super) struct PendingConfirmation {
    pub(super) token: String,
    pub(super) expires_at: Instant,
}

/// Per-repository state tracking configured plugin directories, loaded fingerprints, and confirm token.
#[derive(Debug, Default)]
pub(crate) struct DylibRegistryState {
    pub(super) dirs: Vec<PathBuf>,
    pub(super) loaded_by_path: HashMap<PathBuf, LoadedDylibRecord>,
    pub(super) dylib_owned_codes: HashSet<String>,
    pub(super) staging_files: Vec<PathBuf>,
    pub(super) pending_confirm: Option<PendingConfirmation>,
}

impl Drop for DylibRegistryState {
    fn drop(&mut self) {
        for path in self.staging_files.drain(..) {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Structured error returned when loading or validating a native dynamic plugin library.
#[derive(Debug)]
pub enum DylibLoadError {
    PreflightFailed { path: PathBuf, reason: String },
    UntrustedLibraryHash { path: PathBuf, sha256: String },
    StagingFailed { path: PathBuf, reason: String },
    LibraryOpen { path: PathBuf, reason: String },
    LegacyRustAbiRejected { path: PathBuf },
    MissingEntrySymbol { path: PathBuf, symbol: String, reason: String },
    NullManifest { path: PathBuf },
    InvalidMagic { actual: [u8; 8] },
    InvalidManifestSize { actual: u32, minimum: usize },
    UnsupportedAbiMajor { plugin_major: u32, host_major: u32 },
    UnsupportedHostCapabilities { unsupported_mask: u64 },
    AbortPanicStrategyRejected,
    EmptyPluginList,
    InvalidPluginDescriptor { index: usize, reason: String },
    ProtectedPluginCodeConflict { path: PathBuf, code: String },
    InvalidMetadata { code: String, reason: String },
    SchemaLoadFailed { code: String, reason: String },
}

impl fmt::Display for DylibLoadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PreflightFailed { path, reason } => write!(f, "pre-dlopen binary check failed for {}: {reason}", path.display()),
            Self::UntrustedLibraryHash { path, sha256 } => {
                write!(f, "rejected untrusted dynamic library {} (sha256={sha256} not in SPACEGATE_DYLIB_ALLOWLIST)", path.display())
            }
            Self::StagingFailed { path, reason } => write!(f, "failed to stage updated dynamic library {}: {reason}", path.display()),
            Self::LibraryOpen { path, reason } => write!(f, "failed to open dynamic library {}: {reason}", path.display()),
            Self::LegacyRustAbiRejected { path } => write!(
                f,
                "rejected legacy unsafe extern \"Rust\" plugin {} (exports 'register' without versioned C ABI symbol 'spacegate_plugin_abi_v1'); rebuild with spacegate-plugin-abi v{}",
                path.display(),
                SG_ABI_MAJOR
            ),
            Self::MissingEntrySymbol { path, symbol, reason } => {
                write!(f, "dynamic library {} does not export required ABI symbol '{symbol}': {reason}", path.display())
            }
            Self::NullManifest { path } => write!(f, "dynamic library {} returned a null ABI manifest pointer", path.display()),
            Self::InvalidMagic { actual } => write!(f, "invalid ABI manifest magic: {actual:?}"),
            Self::InvalidManifestSize { actual, minimum } => {
                write!(f, "ABI manifest struct_size {actual} is smaller than required minimum {minimum}")
            }
            Self::UnsupportedAbiMajor { plugin_major, host_major } => {
                write!(f, "incompatible plugin ABI major version {plugin_major} (host supports {host_major})")
            }
            Self::UnsupportedHostCapabilities { unsupported_mask } => {
                write!(f, "plugin requires unsupported host capabilities bitmask 0x{unsupported_mask:x}")
            }
            Self::AbortPanicStrategyRejected => {
                write!(f, "plugin was compiled without panic=\"unwind\"; rejected to prevent unrecoverable process abort on panic")
            }
            Self::EmptyPluginList => write!(f, "plugin ABI manifest contains zero plugins"),
            Self::InvalidPluginDescriptor { index, reason } => write!(f, "invalid plugin descriptor at index {index}: {reason}"),
            Self::ProtectedPluginCodeConflict { path, code } => write!(
                f,
                "rejected dynamic library {}: plugin code '{code}' conflicts with a protected built-in plugin",
                path.display()
            ),
            Self::InvalidMetadata { code, reason } => write!(f, "invalid metadata JSON for plugin '{code}': {reason}"),
            Self::SchemaLoadFailed { code, reason } => write!(f, "failed to load schema JSON for plugin '{code}': {reason}"),
        }
    }
}

impl std::error::Error for DylibLoadError {}
