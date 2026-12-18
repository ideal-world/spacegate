//! Contract 3b: Independent credential scope (`hai:cred:v1:...`), long-TTL monotonic
//! version floor (`hai:cred_floor:v1:...`), verbatim `cred_upsert.lua` guard (no `DEL`),
//! and dispatch-time header/query injection.

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use http::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

use crate::binding::{SecretParam, SecretTargetType};

pub const CRED_ENV_PREFIX: &str = "hai:cred:v1:";
pub const CRED_FLOOR_PREFIX: &str = "hai:cred_floor:v1:";

pub const ACTIVE_CRED_TTL_MS: u64 = 60_000;
pub const REVOKED_CRED_TTL_MS: u64 = 120_000;
pub const FLOOR_TTL_MS: u64 = 86_400_000; // >= 24h

/// Verbatim `cred_upsert.lua` from `Hai-Gateway-M1契约冻结规范.md §3.3`.
pub const CRED_UPSERT_LUA: &str = r#"
-- KEYS[1]: hai:cred:v1:{scope_hash}:{secret_id}
-- KEYS[2]: hai:cred_floor:v1:{scope_hash}:{secret_id} (Hash: version, status)
-- ARGV[1..5]: secret_version, status("active"|"revoked"), payload_json, envelope_ttl_ms, floor_ttl_ms
local env_key, floor_key = KEYS[1], KEYS[2]
local new_ver, new_stat, payload = tonumber(ARGV[1]), ARGV[2], ARGV[3]
local env_ttl, floor_ttl = tonumber(ARGV[4]), tonumber(ARGV[5])

if not new_ver or new_ver <= 0 then return 'err_invalid_version' end
if new_stat ~= 'active' and new_stat ~= 'revoked' then return 'err_invalid_status' end
if not env_ttl or env_ttl <= 0 or not floor_ttl or floor_ttl < env_ttl then return 'err_invalid_ttl' end

local floor_ver  = tonumber(redis.call('HGET', floor_key, 'version') or '0')
local floor_stat = redis.call('HGET', floor_key, 'status') or ''

if new_ver < floor_ver then return 'rejected_stale' end
if new_ver == floor_ver and floor_stat == 'revoked' and new_stat == 'active' then return 'rejected_revoked' end

redis.call('HSET', floor_key, 'version', tostring(new_ver), 'status', new_stat)
redis.call('PEXPIRE', floor_key, floor_ttl)
redis.call('SET', env_key, payload, 'PX', env_ttl)
return 'ok'
"#;

pub fn scope_hash(publisher_own_paths: &str) -> String {
    format!("{:x}", Sha256::digest(publisher_own_paths.as_bytes()))
}

pub fn cred_env_key(publisher_own_paths: &str, secret_id: &str) -> String {
    format!(
        "{CRED_ENV_PREFIX}{}:{secret_id}",
        scope_hash(publisher_own_paths)
    )
}

pub fn cred_floor_key(publisher_own_paths: &str, secret_id: &str) -> String {
    format!(
        "{CRED_FLOOR_PREFIX}{}:{secret_id}",
        scope_hash(publisher_own_paths)
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CredentialStatus {
    Active,
    Revoked,
}

impl CredentialStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Revoked => "revoked",
        }
    }
}

/// Credential envelope stored under `hai:cred:v1:{scope_hash}:{secret_id}`.
/// Custom `Debug` implementation redacts secret values so secrets never leak into logs.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialEnvelope {
    pub secret_id: String,
    pub secret_version: u64,
    pub status: CredentialStatus,
    /// Map of `secret_key -> secret_value` (or single key matching `secret_id`).
    #[serde(default)]
    pub values: HashMap<String, String>,
}

impl fmt::Debug for CredentialEnvelope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CredentialEnvelope")
            .field("secret_id", &self.secret_id)
            .field("secret_version", &self.secret_version)
            .field("status", &self.status)
            .field("value_keys", &self.values.keys().collect::<Vec<_>>())
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpsertOutcome {
    Ok,
    RejectedStale,
    RejectedRevoked,
    InvalidInput,
}

impl UpsertOutcome {
    pub fn from_lua_str(raw: &str) -> Self {
        match raw {
            "ok" => Self::Ok,
            "rejected_stale" => Self::RejectedStale,
            "rejected_revoked" => Self::RejectedRevoked,
            _ => Self::InvalidInput,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CredentialError {
    Revoked { secret_id: String, version: u64 },
    MissingRequiredParam { secret_key: String },
    OriginUnavailable(String),
    CacheUnavailable(String),
}

impl fmt::Display for CredentialError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Revoked { secret_id, version } => {
                write!(f, "credential `{secret_id}` version {version} is revoked")
            }
            Self::MissingRequiredParam { secret_key } => {
                write!(f, "missing required credential value for `{secret_key}`")
            }
            Self::OriginUnavailable(m) => write!(f, "credential origin unavailable: {m}"),
            Self::CacheUnavailable(m) => write!(f, "credential cache unavailable: {m}"),
        }
    }
}

impl std::error::Error for CredentialError {}

#[allow(async_fn_in_trait)]
pub trait CredentialCache: Send + Sync {
    fn get_envelope(
        &self,
        publisher_own_paths: &str,
        secret_id: &str,
    ) -> impl Future<Output = Result<Option<CredentialEnvelope>, CredentialError>> + Send;

    fn upsert_envelope(
        &self,
        publisher_own_paths: &str,
        envelope: &CredentialEnvelope,
        env_ttl_ms: u64,
        floor_ttl_ms: u64,
    ) -> impl Future<Output = Result<UpsertOutcome, CredentialError>> + Send;
}

#[allow(async_fn_in_trait)]
pub trait CredentialOrigin: Send + Sync {
    fn fetch_credential(
        &self,
        publisher_own_paths: &str,
        asset_id: &str,
        asset_version: &str,
        secret_id: &str,
    ) -> impl Future<Output = Result<CredentialEnvelope, CredentialError>> + Send;
}

/// In-memory reference implementation enforcing the exact `cred_upsert.lua` monotonic
/// version floor and tombstone rules (used for deterministic G7/G8 tests and local mode).
#[derive(Clone, Default)]
pub struct InMemoryCredentialCache {
    inner: Arc<Mutex<InMemoryState>>,
}

#[derive(Default)]
struct InMemoryState {
    envelopes: HashMap<String, (CredentialEnvelope, Instant)>,
    floors: HashMap<String, (u64, CredentialStatus, Instant)>,
}

impl InMemoryCredentialCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Test helper: force-expire the envelope TTL while preserving the long-TTL floor
    /// (verifies G8: tombstones expired from envelope key are still rejected by `cred_floor`).
    pub fn expire_envelope_keep_floor(&self, publisher_own_paths: &str, secret_id: &str) {
        let key = cred_env_key(publisher_own_paths, secret_id);
        self.inner.lock().unwrap().envelopes.remove(&key);
    }

    pub fn upsert_sync(
        &self,
        publisher_own_paths: &str,
        envelope: &CredentialEnvelope,
        env_ttl_ms: u64,
        floor_ttl_ms: u64,
    ) -> UpsertOutcome {
        if envelope.secret_version == 0 || env_ttl_ms == 0 || floor_ttl_ms < env_ttl_ms {
            return UpsertOutcome::InvalidInput;
        }
        let now = Instant::now();
        let env_k = cred_env_key(publisher_own_paths, &envelope.secret_id);
        let floor_k = cred_floor_key(publisher_own_paths, &envelope.secret_id);

        let mut guard = self.inner.lock().unwrap();
        if let Some((floor_ver, floor_stat, exp)) = guard.floors.get(&floor_k).copied() {
            if exp > now {
                if envelope.secret_version < floor_ver {
                    return UpsertOutcome::RejectedStale;
                }
                if envelope.secret_version == floor_ver
                    && floor_stat == CredentialStatus::Revoked
                    && envelope.status == CredentialStatus::Active
                {
                    return UpsertOutcome::RejectedRevoked;
                }
            }
        }

        guard.floors.insert(
            floor_k,
            (
                envelope.secret_version,
                envelope.status,
                now + Duration::from_millis(floor_ttl_ms),
            ),
        );
        guard.envelopes.insert(
            env_k,
            (envelope.clone(), now + Duration::from_millis(env_ttl_ms)),
        );
        UpsertOutcome::Ok
    }
}

impl CredentialCache for InMemoryCredentialCache {
    async fn get_envelope(
        &self,
        publisher_own_paths: &str,
        secret_id: &str,
    ) -> Result<Option<CredentialEnvelope>, CredentialError> {
        let env_k = cred_env_key(publisher_own_paths, secret_id);
        let now = Instant::now();
        let mut guard = self.inner.lock().unwrap();
        if let Some((env, exp)) = guard.envelopes.get(&env_k) {
            if *exp > now {
                return Ok(Some(env.clone()));
            }
            guard.envelopes.remove(&env_k);
        }
        Ok(None)
    }

    async fn upsert_envelope(
        &self,
        publisher_own_paths: &str,
        envelope: &CredentialEnvelope,
        env_ttl_ms: u64,
        floor_ttl_ms: u64,
    ) -> Result<UpsertOutcome, CredentialError> {
        Ok(self.upsert_sync(publisher_own_paths, envelope, env_ttl_ms, floor_ttl_ms))
    }
}

/// Dispatch-time credential resolver implementing the exact closed loop in §3.3:
/// cache read -> miss origin fetch (<=5s) -> `cred_upsert.lua` -> on stale/revoked,
/// NEVER use slow-origin stale value; re-read cache at most once.
#[derive(Clone)]
pub struct CredentialResolver<C, O> {
    cache: C,
    origin: O,
    origin_timeout: Duration,
}

impl<C: CredentialCache, O: CredentialOrigin> CredentialResolver<C, O> {
    pub fn new(cache: C, origin: O) -> Self {
        Self {
            cache,
            origin,
            origin_timeout: Duration::from_secs(5),
        }
    }

    pub fn cache(&self) -> &C {
        &self.cache
    }

    pub fn origin(&self) -> &O {
        &self.origin
    }

    pub async fn resolve_active(
        &self,
        publisher_own_paths: &str,
        asset_id: &str,
        asset_version: &str,
        secret_id: &str,
    ) -> Result<CredentialEnvelope, CredentialError> {
        // 1. Check cache first.
        if let Some(env) = self.cache.get_envelope(publisher_own_paths, secret_id).await? {
            return match env.status {
                CredentialStatus::Active => Ok(env),
                CredentialStatus::Revoked => Err(CredentialError::Revoked {
                    secret_id: env.secret_id,
                    version: env.secret_version,
                }),
            };
        }

        // 2. Cache miss -> fetch from Hub internal origin with hard <= 5s timeout.
        let fetched = tokio::time::timeout(
            self.origin_timeout,
            self.origin
                .fetch_credential(publisher_own_paths, asset_id, asset_version, secret_id),
        )
        .await
        .map_err(|_| {
            CredentialError::OriginUnavailable(format!(
                "timed out fetching credential `{secret_id}` from Hub"
            ))
        })??;

        let env_ttl = match fetched.status {
            CredentialStatus::Active => ACTIVE_CRED_TTL_MS,
            CredentialStatus::Revoked => REVOKED_CRED_TTL_MS,
        };

        // 3. Monotonic upsert through `cred_upsert.lua`.
        let outcome = self
            .cache
            .upsert_envelope(publisher_own_paths, &fetched, env_ttl, FLOOR_TTL_MS)
            .await?;

        match outcome {
            UpsertOutcome::Ok => match fetched.status {
                CredentialStatus::Active => Ok(fetched),
                CredentialStatus::Revoked => Err(CredentialError::Revoked {
                    secret_id: fetched.secret_id,
                    version: fetched.secret_version,
                }),
            },
            // 4. Slow origin raced with a newer rotation or revocation:
            // NEVER use `fetched`; re-read cache at most once!
            UpsertOutcome::RejectedStale | UpsertOutcome::RejectedRevoked => {
                if let Some(latest) = self
                    .cache
                    .get_envelope(publisher_own_paths, secret_id)
                    .await?
                {
                    match latest.status {
                        CredentialStatus::Active => Ok(latest),
                        CredentialStatus::Revoked => Err(CredentialError::Revoked {
                            secret_id: latest.secret_id,
                            version: latest.secret_version,
                        }),
                    }
                } else {
                    Err(CredentialError::Revoked {
                        secret_id: secret_id.to_string(),
                        version: fetched.secret_version,
                    })
                }
            }
            UpsertOutcome::InvalidInput => Err(CredentialError::CacheUnavailable(
                "cred_upsert rejected invalid credential version or ttl".into(),
            )),
        }
    }
}

/// Inject resolved credential parameters into upstream HTTP headers and/or URL query params.
pub fn inject_member_credentials(
    secret_params: &[SecretParam],
    envelope: Option<&CredentialEnvelope>,
    headers: &mut HeaderMap,
    endpoint_url: &mut Url,
) -> Result<(), CredentialError> {
    if secret_params.is_empty() {
        return Ok(());
    }
    for param in secret_params {
        let Some(target_name) = param.effective_name() else {
            continue;
        };
        let value = envelope.and_then(|env| env.values.get(&param.secret_key));
        match value {
            Some(secret_val) if !secret_val.is_empty() => match param.effective_target_type() {
                SecretTargetType::Header => {
                    let hname = HeaderName::from_bytes(target_name.as_bytes()).map_err(|_| {
                        CredentialError::MissingRequiredParam {
                            secret_key: param.secret_key.clone(),
                        }
                    })?;
                    let hval = HeaderValue::from_str(secret_val).map_err(|_| {
                        CredentialError::MissingRequiredParam {
                            secret_key: param.secret_key.clone(),
                        }
                    })?;
                    headers.insert(hname, hval);
                }
                SecretTargetType::Query => {
                    endpoint_url
                        .query_pairs_mut()
                        .append_pair(target_name, secret_val);
                }
            },
            _ => {
                if param.required {
                    return Err(CredentialError::MissingRequiredParam {
                        secret_key: param.secret_key.clone(),
                    });
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::Notify;

    #[derive(Clone)]
    struct SlowOrigin {
        started: Arc<Notify>,
        release: Arc<Notify>,
        response: CredentialEnvelope,
    }

    impl CredentialOrigin for SlowOrigin {
        async fn fetch_credential(
            &self,
            _publisher_own_paths: &str,
            _asset_id: &str,
            _asset_version: &str,
            _secret_id: &str,
        ) -> Result<CredentialEnvelope, CredentialError> {
            self.started.notify_one();
            self.release.notified().await;
            Ok(self.response.clone())
        }
    }

    #[tokio::test]
    async fn g7_slow_origin_v1_cannot_overwrite_v2_rotation_and_dispatches_v2() {
        let cache = InMemoryCredentialCache::new();
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let v1 = CredentialEnvelope {
            secret_id: "cred-1".into(),
            secret_version: 1,
            status: CredentialStatus::Active,
            values: HashMap::from([("cred-1".into(), "Bearer old-v1".into())]),
        };
        let origin = SlowOrigin {
            started: started.clone(),
            release: release.clone(),
            response: v1,
        };
        let resolver = CredentialResolver::new(cache.clone(), origin);

        let r = resolver.clone();
        let task = tokio::spawn(async move {
            r.resolve_active("tenant-a/pub", "asset-1", "1.0.0", "cred-1")
                .await
        });

        // Wait until slow origin has read v1 and is in flight.
        started.notified().await;

        // Meanwhile Hub rotates secret to v2 and pushes via cred_upsert.lua.
        let v2 = CredentialEnvelope {
            secret_id: "cred-1".into(),
            secret_version: 2,
            status: CredentialStatus::Active,
            values: HashMap::from([("cred-1".into(), "Bearer new-v2".into())]),
        };
        assert_eq!(
            cache.upsert_sync("tenant-a/pub", &v2, ACTIVE_CRED_TTL_MS, FLOOR_TTL_MS),
            UpsertOutcome::Ok
        );

        // Now slow origin finishes writing v1 -> rejected_stale -> re-reads v2!
        release.notify_one();
        let resolved = task.await.unwrap().unwrap();
        assert_eq!(resolved.secret_version, 2);
        assert_eq!(
            resolved.values.get("cred-1").map(String::as_str),
            Some("Bearer new-v2")
        );
    }

    #[tokio::test]
    async fn g8_revoked_floor_blocks_resurrection_even_after_envelope_expires() {
        let cache = InMemoryCredentialCache::new();
        let revoked_v2 = CredentialEnvelope {
            secret_id: "cred-rev".into(),
            secret_version: 2,
            status: CredentialStatus::Revoked,
            values: HashMap::new(),
        };
        assert_eq!(
            cache.upsert_sync("tenant-a/pub", &revoked_v2, REVOKED_CRED_TTL_MS, FLOOR_TTL_MS),
            UpsertOutcome::Ok
        );

        // Simulate envelope key TTL expiry while long-TTL floor key remains!
        cache.expire_envelope_keep_floor("tenant-a/pub", "cred-rev");

        // Same-version active refill is rejected by cred_floor!
        let active_v2 = CredentialEnvelope {
            secret_id: "cred-rev".into(),
            secret_version: 2,
            status: CredentialStatus::Active,
            values: HashMap::from([("cred-rev".into(), "Bearer zombie".into())]),
        };
        assert_eq!(
            cache.upsert_sync("tenant-a/pub", &active_v2, ACTIVE_CRED_TTL_MS, FLOOR_TTL_MS),
            UpsertOutcome::RejectedRevoked
        );
    }
}
