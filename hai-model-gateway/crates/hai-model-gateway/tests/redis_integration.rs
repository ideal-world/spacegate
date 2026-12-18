//! Real Redis Lua integration tests verifying verbatim `cred_upsert.lua` (G7/G8)
//! and legacy-compatible 5-key `asset.lua` + `bootstrap.lua` (G9) against a live Redis instance.
//!
//! Run with:
//! `TEST_REDIS_URL=redis://127.0.0.1:6379/0 cargo test --test redis_integration -- --ignored`

use std::collections::HashMap;
use std::time::Duration;

use hai_model_core::credentials::{
    cred_env_key, cred_floor_key, CredentialCache, CredentialEnvelope, CredentialStatus,
    UpsertOutcome, ACTIVE_CRED_TTL_MS, FLOOR_TTL_MS, REVOKED_CRED_TTL_MS,
};
use hai_model_gateway::clients::redis_cred::RedisCredentialCache;
use hai_quota_core::{
    AdmissionRequest, PriorityLane, QueueConfig, QuotaEngine, QuotaError, QuotaLimits,
    RedisQuotaEngine,
};
use redis::AsyncCommands;
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires TEST_REDIS_URL pointing to a running single-master Redis"]
async fn real_redis_cred_upsert_lua_monotonic_floor_and_asset_lua_mutual_concurrency() {
    let url = std::env::var("TEST_REDIS_URL").expect("TEST_REDIS_URL must be set");
    let client = redis::Client::open(url).unwrap();
    let mut conn = client.get_connection_manager().await.unwrap();

    // 1. Test real `cred_upsert.lua` on Redis (isolated test scope)
    let scope = format!("test-scope-{}", Uuid::new_v4());
    let secret_id = format!("cred-{}", Uuid::new_v4());
    let cache = RedisCredentialCache::new(conn.clone());

    let v2 = CredentialEnvelope {
        secret_id: secret_id.clone(),
        secret_version: 2,
        status: CredentialStatus::Active,
        values: HashMap::from([(secret_id.clone(), "Bearer secret-v2".into())]),
    };
    assert_eq!(
        cache
            .upsert_envelope(&scope, &v2, ACTIVE_CRED_TTL_MS, FLOOR_TTL_MS)
            .await
            .unwrap(),
        UpsertOutcome::Ok
    );

    // Stale v1 write MUST be rejected by Redis Lua!
    let v1 = CredentialEnvelope {
        secret_id: secret_id.clone(),
        secret_version: 1,
        status: CredentialStatus::Active,
        values: HashMap::from([(secret_id.clone(), "Bearer stale-v1".into())]),
    };
    assert_eq!(
        cache
            .upsert_envelope(&scope, &v1, ACTIVE_CRED_TTL_MS, FLOOR_TTL_MS)
            .await
            .unwrap(),
        UpsertOutcome::RejectedStale
    );

    // Revoke at v2 -> same-version active write MUST be rejected even if envelope key expires!
    let rev2 = CredentialEnvelope {
        secret_id: secret_id.clone(),
        secret_version: 2,
        status: CredentialStatus::Revoked,
        values: HashMap::new(),
    };
    assert_eq!(
        cache
            .upsert_envelope(&scope, &rev2, REVOKED_CRED_TTL_MS, FLOOR_TTL_MS)
            .await
            .unwrap(),
        UpsertOutcome::Ok
    );
    assert_eq!(
        cache
            .upsert_envelope(&scope, &v2, ACTIVE_CRED_TTL_MS, FLOOR_TTL_MS)
            .await
            .unwrap(),
        UpsertOutcome::RejectedRevoked
    );

    // Cleanup test credential keys
    let _: () = conn
        .del(&[
            cred_env_key(&scope, &secret_id),
            cred_floor_key(&scope, &secret_id),
        ])
        .await
        .unwrap();

    // 2. Test real 5-key `asset.lua` mutual concurrency between two independent executors (G9)
    let ns = format!("hai-mgw-test-{}", Uuid::new_v4());
    let epoch = Uuid::new_v4();
    let cfg = QueueConfig {
        namespace: ns.clone(),
        epoch,
        adopt_existing_epoch: true,
        wait_timeout_ms: 150,
        poll_interval_ms: 25,
        lease_ttl_ms: 10_000,
        renew_interval_ms: 3_000,
        rpc_timeout_ms: 1_500,
        retry_after_secs: 2,
    };
    let exec_a = RedisQuotaEngine::new(conn.clone(), cfg.clone());
    let exec_b = RedisQuotaEngine::new(conn.clone(), cfg);
    exec_a.bootstrap_or_adopt().await.unwrap();
    exec_b.bootstrap_or_adopt().await.unwrap();

    let asset = format!("test-asset-{}", Uuid::new_v4());
    let make_req = || AdmissionRequest {
        request_id: Uuid::new_v4(),
        asset_id: asset.clone(),
        asset_version: "1.0.0".into(),
        tenant_key: "t1".into(),
        priority_lane: PriorityLane::P1,
        limits: QuotaLimits {
            max_concurrent: Some(1),
            qps_limit: Some(10),
            timeout_sec: Some(15),
            pool_id: None,
            pool_max_concurrent: None,
        },
        wait_timeout_ms: Some(120),
    };

    let guard_a = exec_a.acquire(make_req()).await.unwrap();
    let blocked = exec_b.acquire(make_req()).await.err().unwrap();
    assert!(matches!(blocked, QuotaError::QueueWaitTimeout { .. }));

    guard_a.release().await;
    tokio::time::sleep(Duration::from_millis(30)).await;

    let guard_b = exec_b.acquire(make_req()).await.unwrap();
    guard_b.release().await;
}
