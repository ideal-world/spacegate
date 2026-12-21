use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use redis::aio::ConnectionManager;
use redis::Script;
use serde::Serialize;
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};
use uuid::Uuid;

use crate::lease::LeaseGuard;
use crate::types::{
    asset_ticket_key, control_key, management_request_key, namespace_prefix, pool_lease_key,
    quota_lease_key, quota_qps_key, AdmissionRequest, QueueConfig, QueueStatusSnapshot, QuotaError,
};
use crate::QuotaEngine;

const ASSET_LUA: &str = include_str!("asset.lua");
const BOOTSTRAP_LUA: &str = include_str!("bootstrap.lua");

/// Pool-level atomic concurrency Lua (shares `pool_lease_key` across assets in the same pool).
const POOL_LUA: &str = r#"
local key = KEYS[1]
local op = ARGV[1]
local id = ARGV[2]
local max_c = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)

if op == 'release' then
  redis.call('ZREM', key, id)
  return 'ok'
end

redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
if op == 'renew' then
  local exp = tonumber(redis.call('ZSCORE', key, id) or '0')
  if exp <= now then
    redis.call('ZREM', key, id)
    return 'lost'
  end
  redis.call('ZADD', key, now + ttl, id)
  redis.call('PEXPIRE', key, ttl * 2)
  return 'ok'
end

if op == 'acquire' then
  if redis.call('ZCARD', key) >= max_c then
    return 'concurrent_rejected'
  end
  redis.call('ZADD', key, now + ttl, id)
  redis.call('PEXPIRE', key, ttl * 2)
  return 'granted'
end

return 'err'
"#;

#[derive(Debug, Clone)]
struct RedisRuntimeEpoch {
    epoch: String,
    run_id: String,
}

/// Redis-backed quota engine speaking the exact 5-key `asset.lua` + `bootstrap.lua`
/// protocol as SpaceGate `hai-quota` for gray-release mutual concurrency awareness (G9).
#[derive(Clone)]
pub struct RedisQuotaEngine {
    conn: ConnectionManager,
    config: QueueConfig,
    owner_id: Uuid,
    runtime: Arc<Mutex<Option<RedisRuntimeEpoch>>>,
}

impl RedisQuotaEngine {
    pub fn new(conn: ConnectionManager, config: QueueConfig) -> Self {
        Self {
            conn,
            config,
            owner_id: Uuid::new_v4(),
            runtime: Arc::new(Mutex::new(None)),
        }
    }

    pub fn owner_id(&self) -> Uuid {
        self.owner_id
    }

    fn rpc_timeout(&self) -> Duration {
        Duration::from_millis(self.config.rpc_timeout_ms.max(200))
    }

    async fn read_server_run_id(&self) -> Result<String, QuotaError> {
        let mut conn = self.conn.clone();
        let info: String = tokio::time::timeout(
            self.rpc_timeout(),
            redis::cmd("INFO").arg("server").query_async(&mut conn),
        )
        .await
        .map_err(|_| QuotaError::BackendUnavailable("redis INFO timeout".into()))?
        .map_err(|e| QuotaError::BackendUnavailable(format!("redis INFO failed: {e}")))?;

        for line in info.lines() {
            if let Some(rest) = line.strip_prefix("run_id:") {
                let run_id = rest.trim();
                if !run_id.is_empty() {
                    return Ok(run_id.to_string());
                }
            }
        }
        Err(QuotaError::BackendUnavailable(
            "redis INFO missing run_id".into(),
        ))
    }

    /// Bootstrap `{ns}:control` or adopt existing healthy epoch written by SpaceGate `hai-quota`.
    pub async fn bootstrap_or_adopt(&self) -> Result<String, QuotaError> {
        let run_id = self.read_server_run_id().await?;
        let ns_prefix = namespace_prefix(&self.config.namespace);
        let ctrl_key = control_key(&self.config.namespace);
        let proposed = if self.config.epoch.is_nil() {
            Uuid::new_v4().to_string()
        } else {
            self.config.epoch.to_string()
        };
        let adopt_flag = if self.config.adopt_existing_epoch {
            "1"
        } else {
            "0"
        };

        let mut conn = self.conn.clone();
        let script = Script::new(BOOTSTRAP_LUA);
        let res: String = tokio::time::timeout(
            self.rpc_timeout(),
            script
                .key(&ctrl_key)
                .arg(&proposed)
                .arg(&run_id)
                .arg(&ns_prefix)
                .arg(adopt_flag)
                .invoke_async(&mut conn),
        )
        .await
        .map_err(|_| QuotaError::BackendUnavailable("bootstrap.lua timeout".into()))?
        .map_err(|e| QuotaError::BackendUnavailable(format!("bootstrap.lua failed: {e}")))?;

        if res == "recovery_required" || res == "scan_limit" {
            // Fallback: check if SpaceGate already initialized `{ns}:control` with a healthy state
            // even on a Redis instance whose maxmemory_policy is not `noeviction` (dev/local test).
            let existing: Vec<Option<String>> = redis::cmd("HMGET")
                .arg(&ctrl_key)
                .arg("epoch")
                .arg("state")
                .arg("run_id")
                .query_async(&mut conn)
                .await
                .map_err(|e| QuotaError::BackendUnavailable(e.to_string()))?;
            if let [Some(epoch), Some(state), Some(stored_run_id)] = existing.as_slice() {
                if state == "healthy" && stored_run_id == &run_id {
                    let rt = RedisRuntimeEpoch {
                        epoch: epoch.clone(),
                        run_id,
                    };
                    *self.runtime.lock().unwrap() = Some(rt);
                    return Ok(epoch.clone());
                }
            }
            return Err(QuotaError::RecoveryRequired);
        }

        let rt = RedisRuntimeEpoch {
            epoch: res.clone(),
            run_id,
        };
        *self.runtime.lock().unwrap() = Some(rt);
        Ok(res)
    }

    async fn ensure_runtime(&self) -> Result<RedisRuntimeEpoch, QuotaError> {
        if let Some(rt) = self.runtime.lock().unwrap().clone() {
            return Ok(rt);
        }
        self.bootstrap_or_adopt().await?;
        self.runtime
            .lock()
            .unwrap()
            .clone()
            .ok_or(QuotaError::RecoveryRequired)
    }

    async fn invoke_asset_lua(
        &self,
        rt: &RedisRuntimeEpoch,
        op: &str,
        id: Uuid,
        deadline_ms: Option<u64>,
        req: &AdmissionRequest,
    ) -> Result<String, QuotaError> {
        #[derive(Serialize)]
        struct Input<'a> {
            op: &'a str,
            id: String,
            owner: String,
            epoch: &'a str,
            run_id: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            deadline: Option<u64>,
            concurrent: i64,
            qps: i64,
            ttl: u64,
        }

        let ttl = req
            .limits
            .timeout_sec
            .map(|s| (s.saturating_mul(1000)).clamp(5_000, 60_000))
            .unwrap_or(self.config.lease_ttl_ms);

        let payload = serde_json::to_string(&Input {
            op,
            id: id.to_string(),
            owner: self.owner_id.to_string(),
            epoch: &rt.epoch,
            run_id: &rt.run_id,
            deadline: deadline_ms,
            concurrent: req.limits.max_concurrent.map(i64::from).unwrap_or(-1),
            qps: req.limits.qps_limit.map(i64::from).unwrap_or(-1),
            ttl,
        })
        .map_err(|_| QuotaError::StateConflict)?;

        let mut conn = self.conn.clone();
        let script = Script::new(ASSET_LUA);
        let resp: String = tokio::time::timeout(
            self.rpc_timeout(),
            script
                .key(quota_qps_key(&req.asset_id))
                .key(quota_lease_key(&req.asset_id))
                .key(asset_ticket_key(&self.config.namespace, id))
                .key(control_key(&self.config.namespace))
                .key(management_request_key(&self.config.namespace, id))
                .arg(payload)
                .invoke_async(&mut conn),
        )
        .await
        .map_err(|_| QuotaError::BackendUnavailable("asset.lua timeout".into()))?
        .map_err(|e| QuotaError::BackendUnavailable(format!("asset.lua failed: {e}")))?;

        Ok(resp)
    }

    async fn invoke_pool_lua(
        &self,
        op: &str,
        pool_id: &str,
        id: Uuid,
        max_concurrent: u32,
        ttl_ms: u64,
    ) -> Result<String, QuotaError> {
        let mut conn = self.conn.clone();
        let script = Script::new(POOL_LUA);
        let resp: String = tokio::time::timeout(
            self.rpc_timeout(),
            script
                .key(pool_lease_key(&self.config.namespace, pool_id))
                .arg(op)
                .arg(id.to_string())
                .arg(max_concurrent)
                .arg(ttl_ms)
                .invoke_async(&mut conn),
        )
        .await
        .map_err(|_| QuotaError::BackendUnavailable("pool.lua timeout".into()))?
        .map_err(|e| QuotaError::BackendUnavailable(format!("pool.lua failed: {e}")))?;
        Ok(resp)
    }

    fn now_epoch_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }
}

impl QuotaEngine for RedisQuotaEngine {
    async fn acquire(&self, req: AdmissionRequest) -> Result<LeaseGuard, QuotaError> {
        let rt = self.ensure_runtime().await?;
        let started = Instant::now();
        let wait_budget =
            Duration::from_millis(req.wait_timeout_ms.unwrap_or(self.config.wait_timeout_ms));
        let deadline_inst = started + wait_budget;
        let ttl_ms = req
            .limits
            .timeout_sec
            .map(|s| (s.saturating_mul(1000)).clamp(5_000, 60_000))
            .unwrap_or(self.config.lease_ttl_ms);

        // Priority-weighted poll interval: P0 polls fastest, P2 yields slightly more.
        let base_poll = self.config.poll_interval_ms.max(20);
        let poll_ms = match req.priority_lane {
            crate::types::PriorityLane::P0 => base_poll,
            crate::types::PriorityLane::P1 => base_poll.saturating_mul(2),
            crate::types::PriorityLane::P2 => base_poll.saturating_mul(4),
        };

        loop {
            // Each acquire attempt uses a fresh ticket UUID because `asset.lua` marks
            // rejected tickets `terminal` to guarantee single-use idempotency.
            let attempt_id = Uuid::new_v4();
            let now_ms = Self::now_epoch_ms();
            let remaining_ms = deadline_inst
                .saturating_duration_since(Instant::now())
                .as_millis() as u64;
            let script_deadline_ms = now_ms.saturating_add(remaining_ms.max(1_000));

            // Optional shared pool pre-acquisition.
            let mut pool_acquired = false;
            if let (Some(pool_id), Some(pool_max)) =
                (&req.limits.pool_id, req.limits.pool_max_concurrent)
            {
                let pres = self
                    .invoke_pool_lua("acquire", pool_id, attempt_id, pool_max, ttl_ms)
                    .await?;
                if pres == "granted" {
                    pool_acquired = true;
                } else if Instant::now() >= deadline_inst {
                    return Err(QuotaError::QueueWaitTimeout {
                        retry_after_secs: self.config.retry_after_secs,
                    });
                } else {
                    tokio::time::sleep(Duration::from_millis(poll_ms)).await;
                    continue;
                }
            }

            let resp = self
                .invoke_asset_lua(&rt, "acquire", attempt_id, Some(script_deadline_ms), &req)
                .await;

            match resp.as_deref() {
                Ok("granted") => {
                    let waited = started.elapsed().as_millis() as u64;
                    let cancel_token = CancellationToken::new();

                    // Spawn periodic lease renew task for long-running SSE streams.
                    let renew_engine = self.clone();
                    let renew_rt = rt.clone();
                    let renew_req = req.clone();
                    let renew_token = cancel_token.clone();
                    let renew_interval =
                        Duration::from_millis(self.config.renew_interval_ms.clamp(1_000, ttl_ms / 2));
                    let renew_handle = tokio::spawn(async move {
                        let mut ticker = tokio::time::interval(renew_interval);
                        ticker.tick().await; // skip immediate tick
                        loop {
                            tokio::select! {
                                _ = renew_token.cancelled() => break,
                                _ = ticker.tick() => {
                                    if let (Some(pool_id), Some(pool_max)) =
                                        (&renew_req.limits.pool_id, renew_req.limits.pool_max_concurrent)
                                    {
                                        if let Ok(r) = renew_engine.invoke_pool_lua("renew", pool_id, attempt_id, pool_max, ttl_ms).await {
                                            if r != "ok" {
                                                warn!(asset_id = %renew_req.asset_id, %attempt_id, "shared pool lease lost during renew");
                                                renew_token.cancel();
                                                break;
                                            }
                                        }
                                    }
                                    match renew_engine.invoke_asset_lua(&renew_rt, "renew", attempt_id, None, &renew_req).await {
                                        Ok(r) if r == "ok" => {
                                            debug!(asset_id = %renew_req.asset_id, %attempt_id, "renewed redis quota lease");
                                        }
                                        Ok(other) => {
                                            warn!(asset_id = %renew_req.asset_id, %attempt_id, state = %other, "redis quota lease lost or cancelled");
                                            renew_token.cancel();
                                            break;
                                        }
                                        Err(err) => {
                                            warn!(asset_id = %renew_req.asset_id, %attempt_id, error = %err, "redis quota lease renew transient error");
                                        }
                                    }
                                }
                            }
                        }
                    });

                    // Build cancel/release closure.
                    let rel_engine = self.clone();
                    let rel_rt = rt.clone();
                    let rel_req = req.clone();
                    return Ok(LeaseGuard::new(
                        attempt_id,
                        req.asset_id.clone(),
                        waited,
                        cancel_token,
                        Some(renew_handle),
                        Box::new(move || {
                            Box::pin(async move {
                                let _ = rel_engine
                                    .invoke_asset_lua(&rel_rt, "cancel", attempt_id, None, &rel_req)
                                    .await;
                                if let (Some(pool_id), Some(pool_max)) =
                                    (&rel_req.limits.pool_id, rel_req.limits.pool_max_concurrent)
                                {
                                    let _ = rel_engine
                                        .invoke_pool_lua(
                                            "release", pool_id, attempt_id, pool_max, ttl_ms,
                                        )
                                        .await;
                                }
                            })
                        }),
                    ));
                }
                Ok("concurrent_rejected") | Ok("rate_limited") => {
                    if pool_acquired {
                        if let (Some(pool_id), Some(pool_max)) =
                            (&req.limits.pool_id, req.limits.pool_max_concurrent)
                        {
                            let _ = self
                                .invoke_pool_lua("release", pool_id, attempt_id, pool_max, ttl_ms)
                                .await;
                        }
                    }
                    if Instant::now() >= deadline_inst {
                        return if resp.as_deref() == Ok("rate_limited") {
                            Err(QuotaError::RateLimited {
                                retry_after_secs: self.config.retry_after_secs,
                            })
                        } else {
                            Err(QuotaError::QueueWaitTimeout {
                                retry_after_secs: self.config.retry_after_secs,
                            })
                        };
                    }
                    let rem = deadline_inst.saturating_duration_since(Instant::now());
                    tokio::time::sleep(rem.min(Duration::from_millis(poll_ms))).await;
                }
                Ok("request_cancelled") => {
                    if pool_acquired {
                        if let (Some(pool_id), Some(pool_max)) =
                            (&req.limits.pool_id, req.limits.pool_max_concurrent)
                        {
                            let _ = self
                                .invoke_pool_lua("release", pool_id, attempt_id, pool_max, ttl_ms)
                                .await;
                        }
                    }
                    return Err(QuotaError::Cancelled);
                }
                Ok("queue_recovery_required") => {
                    if pool_acquired {
                        if let (Some(pool_id), Some(pool_max)) =
                            (&req.limits.pool_id, req.limits.pool_max_concurrent)
                        {
                            let _ = self
                                .invoke_pool_lua("release", pool_id, attempt_id, pool_max, ttl_ms)
                                .await;
                        }
                    }
                    *self.runtime.lock().unwrap() = None;
                    return Err(QuotaError::RecoveryRequired);
                }
                Ok("queue_wait_timeout") => {
                    if pool_acquired {
                        if let (Some(pool_id), Some(pool_max)) =
                            (&req.limits.pool_id, req.limits.pool_max_concurrent)
                        {
                            let _ = self
                                .invoke_pool_lua("release", pool_id, attempt_id, pool_max, ttl_ms)
                                .await;
                        }
                    }
                    return Err(QuotaError::QueueWaitTimeout {
                        retry_after_secs: self.config.retry_after_secs,
                    });
                }
                Ok(_) => {
                    if pool_acquired {
                        if let (Some(pool_id), Some(pool_max)) =
                            (&req.limits.pool_id, req.limits.pool_max_concurrent)
                        {
                            let _ = self
                                .invoke_pool_lua("release", pool_id, attempt_id, pool_max, ttl_ms)
                                .await;
                        }
                    }
                    return Err(QuotaError::StateConflict);
                }
                Err(e) => {
                    if pool_acquired {
                        if let (Some(pool_id), Some(pool_max)) =
                            (&req.limits.pool_id, req.limits.pool_max_concurrent)
                        {
                            let _ = self
                                .invoke_pool_lua("release", pool_id, attempt_id, pool_max, ttl_ms)
                                .await;
                        }
                    }
                    return Err(e.clone());
                }
            }
        }
    }

    async fn query_status(&self, asset_id: &str) -> Result<QueueStatusSnapshot, QuotaError> {
        let mut conn = self.conn.clone();
        let now_ms = Self::now_epoch_ms();
        let lease_key = quota_lease_key(asset_id);
        let active: usize = tokio::time::timeout(
            self.rpc_timeout(),
            redis::cmd("ZCOUNT")
                .arg(&lease_key)
                .arg(now_ms)
                .arg("+inf")
                .query_async(&mut conn),
        )
        .await
        .map_err(|_| QuotaError::BackendUnavailable("redis ZCOUNT timeout".into()))?
        .map_err(|e| QuotaError::BackendUnavailable(e.to_string()))?;

        let ctrl_state: Option<String> = redis::cmd("HGET")
            .arg(control_key(&self.config.namespace))
            .arg("state")
            .query_async(&mut conn)
            .await
            .unwrap_or(None);

        Ok(QueueStatusSnapshot {
            asset_id: asset_id.to_string(),
            active_leases: active,
            queued_requests: 0,
            max_concurrent: None,
            pool_id: None,
            state: ctrl_state.unwrap_or_else(|| "unknown".to_string()),
        })
    }
}
