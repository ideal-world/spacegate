//! Shared concurrency, QPS, and priority sync-queue engine compatible with
//! SpaceGate `hai-quota`'s 5-key `asset.lua` protocol, stripped of legacy
//! `AssetRecord` and JSON `RewritePlan` coupling.

pub mod lease;
pub mod memory;
pub mod redis_engine;
pub mod types;

use std::future::Future;

pub use lease::LeaseGuard;
pub use memory::InMemoryQuotaEngine;
pub use redis_engine::RedisQuotaEngine;
pub use types::{
    asset_ticket_key, control_key, management_request_key, namespace_prefix, pool_lease_key,
    quota_lease_key, quota_qps_key, AdmissionRequest, PriorityLane, QueueConfig,
    QueueStatusSnapshot, QuotaError, QuotaLimits, QUOTA_LEASE_PREFIX, QUOTA_QPS_PREFIX,
};

#[allow(async_fn_in_trait)]
pub trait QuotaEngine: Send + Sync {
    fn acquire(
        &self,
        req: AdmissionRequest,
    ) -> impl Future<Output = Result<LeaseGuard, QuotaError>> + Send;

    fn query_status(
        &self,
        asset_id: &str,
    ) -> impl Future<Output = Result<QueueStatusSnapshot, QuotaError>> + Send;
}

/// Dyn-compatible enum wrapper so callers can choose Redis or in-memory cleanly.
#[derive(Clone)]
pub enum AnyQuotaEngine {
    InMemory(InMemoryQuotaEngine),
    Redis(RedisQuotaEngine),
}

impl QuotaEngine for AnyQuotaEngine {
    async fn acquire(&self, req: AdmissionRequest) -> Result<LeaseGuard, QuotaError> {
        match self {
            Self::InMemory(inner) => inner.acquire(req).await,
            Self::Redis(inner) => inner.acquire(req).await,
        }
    }

    async fn query_status(&self, asset_id: &str) -> Result<QueueStatusSnapshot, QuotaError> {
        match self {
            Self::InMemory(inner) => inner.query_status(asset_id).await,
            Self::Redis(inner) => inner.query_status(asset_id).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use uuid::Uuid;

    fn req(asset_id: &str, lane: PriorityLane, max_c: Option<u32>, wait_ms: u64) -> AdmissionRequest {
        AdmissionRequest {
            request_id: Uuid::new_v4(),
            asset_id: asset_id.to_string(),
            asset_version: "1.0.0".to_string(),
            tenant_key: "tenant-a".to_string(),
            priority_lane: lane,
            limits: QuotaLimits {
                max_concurrent: max_c,
                qps_limit: None,
                timeout_sec: Some(30),
                pool_id: None,
                pool_max_concurrent: None,
            },
            wait_timeout_ms: Some(wait_ms),
        }
    }

    #[test]
    fn namespace_prefix_matches_legacy_spacegate_sha256_format() {
        let p = namespace_prefix("hai-prod");
        assert!(p.starts_with("hq:{"));
        assert!(p.ends_with('}'));
        assert_eq!(p.len(), "hq:{".len() + 64 + 1);
    }

    #[tokio::test]
    async fn priority_lane_p0_overtakes_p2_while_queued() {
        let engine = InMemoryQuotaEngine::new(QueueConfig {
            poll_interval_ms: 10,
            ..Default::default()
        });
        let holder = engine
            .acquire(req("asset-1", PriorityLane::P1, Some(1), 500))
            .await
            .expect("holder acquires slot");

        let order = Arc::new(Mutex::new(Vec::new()));

        let e_p2 = engine.clone();
        let o_p2 = order.clone();
        let t_p2 = tokio::spawn(async move {
            let g = e_p2
                .acquire(req("asset-1", PriorityLane::P2, Some(1), 2_000))
                .await
                .unwrap();
            o_p2.lock().unwrap().push("P2");
            tokio::time::sleep(Duration::from_millis(15)).await;
            g.release().await;
        });

        tokio::time::sleep(Duration::from_millis(30)).await;

        let e_p0 = engine.clone();
        let o_p0 = order.clone();
        let t_p0 = tokio::spawn(async move {
            let g = e_p0
                .acquire(req("asset-1", PriorityLane::P0, Some(1), 2_000))
                .await
                .unwrap();
            o_p0.lock().unwrap().push("P0");
            tokio::time::sleep(Duration::from_millis(15)).await;
            g.release().await;
        });

        tokio::time::sleep(Duration::from_millis(40)).await;
        holder.release().await;

        t_p0.await.unwrap();
        t_p2.await.unwrap();
        assert_eq!(*order.lock().unwrap(), vec!["P0", "P2"]);
    }

    #[tokio::test]
    async fn shared_pool_blocks_cross_asset_concurrency_and_releases_on_drop() {
        let engine = InMemoryQuotaEngine::new(QueueConfig {
            poll_interval_ms: 10,
            retry_after_secs: 3,
            ..Default::default()
        });

        let mut r1 = req("asset-a", PriorityLane::P1, Some(5), 50);
        r1.limits.pool_id = Some("gpu-pool-1".into());
        r1.limits.pool_max_concurrent = Some(1);

        let mut r2 = req("asset-b", PriorityLane::P1, Some(5), 50);
        r2.limits.pool_id = Some("gpu-pool-1".into());
        r2.limits.pool_max_concurrent = Some(1);

        let guard1 = engine.acquire(r1).await.unwrap();
        assert_eq!(engine.pool_active_count("gpu-pool-1"), 1);

        let err = engine.acquire(r2.clone()).await.err().unwrap();
        assert!(matches!(err, QuotaError::QueueWaitTimeout { retry_after_secs: 3 }));

        // Drop without explicit release() should release within <= 1s (actually microseconds).
        drop(guard1);
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(engine.pool_active_count("gpu-pool-1"), 0);

        let guard2 = engine.acquire(r2).await.unwrap();
        assert_eq!(engine.pool_active_count("gpu-pool-1"), 1);
        guard2.release().await;
    }

    #[tokio::test]
    async fn qps_limit_enforced_within_window() {
        let engine = InMemoryQuotaEngine::new(QueueConfig {
            poll_interval_ms: 10,
            ..Default::default()
        });
        let mut r = req("asset-qps", PriorityLane::P1, None, 0);
        r.limits.qps_limit = Some(2);
        let g1 = engine.acquire(r.clone()).await.unwrap();
        let g2 = engine.acquire(r.clone()).await.unwrap();
        let err = engine.acquire(r).await.err().unwrap();
        assert!(matches!(
            err,
            QuotaError::RateLimited { .. } | QuotaError::ConcurrentRejected { .. }
        ));
        g1.release().await;
        g2.release().await;
    }
}
