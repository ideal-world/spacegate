//! Real Redis-backed `CredentialCache` executing verbatim `cred_upsert.lua`
//! (`hai:cred:v1:{scope_hash}:{secret_id}` + `hai:cred_floor:v1:{scope_hash}:{secret_id}`).
//! Strictly NEVER issues `DEL` on credential keys.

use hai_model_core::credentials::{
    cred_env_key, cred_floor_key, CredentialCache, CredentialEnvelope, CredentialError,
    InMemoryCredentialCache, UpsertOutcome, CRED_UPSERT_LUA,
};
use redis::aio::ConnectionManager;
use redis::{AsyncCommands, Script};

#[derive(Clone)]
pub struct RedisCredentialCache {
    conn: ConnectionManager,
}

impl RedisCredentialCache {
    pub fn new(conn: ConnectionManager) -> Self {
        Self { conn }
    }
}

impl CredentialCache for RedisCredentialCache {
    async fn get_envelope(
        &self,
        publisher_own_paths: &str,
        secret_id: &str,
    ) -> Result<Option<CredentialEnvelope>, CredentialError> {
        let mut conn = self.conn.clone();
        let key = cred_env_key(publisher_own_paths, secret_id);
        let raw: Option<String> = conn
            .get(&key)
            .await
            .map_err(|e| CredentialError::CacheUnavailable(format!("redis GET failed: {e}")))?;
        match raw {
            Some(s) => serde_json::from_str::<CredentialEnvelope>(&s)
                .map(Some)
                .map_err(|e| {
                    CredentialError::CacheUnavailable(format!("invalid cached credential json: {e}"))
                }),
            None => Ok(None),
        }
    }

    async fn upsert_envelope(
        &self,
        publisher_own_paths: &str,
        envelope: &CredentialEnvelope,
        env_ttl_ms: u64,
        floor_ttl_ms: u64,
    ) -> Result<UpsertOutcome, CredentialError> {
        let mut conn = self.conn.clone();
        let env_k = cred_env_key(publisher_own_paths, &envelope.secret_id);
        let floor_k = cred_floor_key(publisher_own_paths, &envelope.secret_id);
        let payload = serde_json::to_string(envelope)
            .map_err(|e| CredentialError::CacheUnavailable(format!("serialize failed: {e}")))?;

        let script = Script::new(CRED_UPSERT_LUA);
        let res: String = script
            .key(&env_k)
            .key(&floor_k)
            .arg(envelope.secret_version)
            .arg(envelope.status.as_str())
            .arg(&payload)
            .arg(env_ttl_ms)
            .arg(floor_ttl_ms)
            .invoke_async(&mut conn)
            .await
            .map_err(|e| {
                CredentialError::CacheUnavailable(format!("cred_upsert.lua failed: {e}"))
            })?;

        Ok(UpsertOutcome::from_lua_str(&res))
    }
}

#[derive(Clone)]
pub enum AnyCredentialCache {
    InMemory(InMemoryCredentialCache),
    Redis(RedisCredentialCache),
}

impl CredentialCache for AnyCredentialCache {
    async fn get_envelope(
        &self,
        publisher_own_paths: &str,
        secret_id: &str,
    ) -> Result<Option<CredentialEnvelope>, CredentialError> {
        match self {
            Self::InMemory(inner) => inner.get_envelope(publisher_own_paths, secret_id).await,
            Self::Redis(inner) => inner.get_envelope(publisher_own_paths, secret_id).await,
        }
    }

    async fn upsert_envelope(
        &self,
        publisher_own_paths: &str,
        envelope: &CredentialEnvelope,
        env_ttl_ms: u64,
        floor_ttl_ms: u64,
    ) -> Result<UpsertOutcome, CredentialError> {
        match self {
            Self::InMemory(inner) => {
                inner
                    .upsert_envelope(publisher_own_paths, envelope, env_ttl_ms, floor_ttl_ms)
                    .await
            }
            Self::Redis(inner) => {
                inner
                    .upsert_envelope(publisher_own_paths, envelope, env_ttl_ms, floor_ttl_ms)
                    .await
            }
        }
    }
}
