use std::collections::{BinaryHeap, HashMap, HashSet};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};

use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::lease::LeaseGuard;
use crate::types::{AdmissionRequest, QueueConfig, QueueStatusSnapshot, QuotaError};
use crate::QuotaEngine;

#[derive(Debug, Clone, Eq, PartialEq)]
struct WaiterEntry {
    lane_rank: u8,
    seq: u64,
    request_id: Uuid,
}

impl Ord for WaiterEntry {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        // BinaryHeap is max-heap; reverse order so lower lane_rank (P0=0) and lower seq pop first.
        other
            .lane_rank
            .cmp(&self.lane_rank)
            .then_with(|| other.seq.cmp(&self.seq))
    }
}

impl PartialOrd for WaiterEntry {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Default)]
struct State {
    /// Active lease IDs per asset.
    asset_leases: HashMap<String, HashSet<Uuid>>,
    /// Active lease IDs per shared pool.
    pool_leases: HashMap<String, HashSet<Uuid>>,
    /// Last configured max_concurrent per asset (for status introspection).
    asset_limits: HashMap<String, Option<u32>>,
    /// Fixed 1-second QPS windows: asset_id -> (epoch_sec, count).
    qps_windows: HashMap<String, (u64, u32)>,
    /// Priority waiting queue per asset.
    waiters: HashMap<String, BinaryHeap<WaiterEntry>>,
    /// Active waiters still alive (not timed out / dropped).
    live_waiters: HashSet<Uuid>,
}

/// Deterministic in-memory quota engine with asset concurrency, shared-pool concurrency,
/// fixed-window QPS, and priority-lane (`P0 > P1 > P2`) synchronous queueing.
#[derive(Clone)]
pub struct InMemoryQuotaEngine {
    config: QueueConfig,
    state: Arc<Mutex<State>>,
    notify: Arc<Notify>,
    seq: Arc<AtomicU64>,
}

impl InMemoryQuotaEngine {
    pub fn new(config: QueueConfig) -> Self {
        Self {
            config,
            state: Arc::new(Mutex::new(State::default())),
            notify: Arc::new(Notify::new()),
            seq: Arc::new(AtomicU64::new(0)),
        }
    }

    fn current_epoch_sec() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs()
    }

    fn try_acquire_once(
        state: &mut State,
        req: &AdmissionRequest,
        enforce_head_of_queue: bool,
    ) -> Result<(), QuotaError> {
        state
            .asset_limits
            .insert(req.asset_id.clone(), req.limits.max_concurrent);

        // If waiting in priority queue, only let the highest-priority live waiter acquire.
        if enforce_head_of_queue {
            if let Some(heap) = state.waiters.get_mut(&req.asset_id) {
                while let Some(top) = heap.peek() {
                    if !state.live_waiters.contains(&top.request_id) {
                        heap.pop();
                    } else {
                        break;
                    }
                }
                if let Some(top) = heap.peek() {
                    if top.request_id != req.request_id {
                        return Err(QuotaError::ConcurrentRejected {
                            retry_after_secs: 1,
                        });
                    }
                }
            }
        }

        // Check asset concurrency.
        if let Some(max_c) = req.limits.max_concurrent {
            let active = state
                .asset_leases
                .get(&req.asset_id)
                .map_or(0, HashSet::len);
            if active >= max_c as usize {
                return Err(QuotaError::ConcurrentRejected {
                    retry_after_secs: 1,
                });
            }
        }

        // Check shared pool concurrency if configured.
        if let (Some(pool_id), Some(pool_max)) =
            (&req.limits.pool_id, req.limits.pool_max_concurrent)
        {
            let active = state.pool_leases.get(pool_id).map_or(0, HashSet::len);
            if active >= pool_max as usize {
                return Err(QuotaError::ConcurrentRejected {
                    retry_after_secs: 1,
                });
            }
        }

        // Check QPS fixed 1-second window.
        if let Some(qps) = req.limits.qps_limit {
            let sec = Self::current_epoch_sec();
            let entry = state
                .qps_windows
                .entry(req.asset_id.clone())
                .or_insert((sec, 0));
            if entry.0 != sec {
                *entry = (sec, 0);
            }
            if entry.1 >= qps {
                return Err(QuotaError::RateLimited {
                    retry_after_secs: 1,
                });
            }
            entry.1 += 1;
        }

        // Commit leases.
        state
            .asset_leases
            .entry(req.asset_id.clone())
            .or_default()
            .insert(req.request_id);
        if let Some(pool_id) = &req.limits.pool_id {
            state
                .pool_leases
                .entry(pool_id.clone())
                .or_default()
                .insert(req.request_id);
        }

        // Pop from waiter queue if present.
        if state.live_waiters.remove(&req.request_id) {
            if let Some(heap) = state.waiters.get_mut(&req.asset_id) {
                while let Some(top) = heap.peek() {
                    if top.request_id == req.request_id
                        || !state.live_waiters.contains(&top.request_id)
                    {
                        heap.pop();
                    } else {
                        break;
                    }
                }
            }
        }

        Ok(())
    }

    fn release_sync(
        state: &Arc<Mutex<State>>,
        notify: &Arc<Notify>,
        asset_id: &str,
        pool_id: Option<&str>,
        request_id: Uuid,
    ) {
        let mut guard = state.lock().unwrap();
        if let Some(set) = guard.asset_leases.get_mut(asset_id) {
            set.remove(&request_id);
        }
        if let Some(pid) = pool_id {
            if let Some(set) = guard.pool_leases.get_mut(pid) {
                set.remove(&request_id);
            }
        }
        drop(guard);
        notify.notify_waiters();
    }

    /// Expose helper for testing/inspection of priority lane counts.
    pub fn active_count(&self, asset_id: &str) -> usize {
        self.state
            .lock()
            .unwrap()
            .asset_leases
            .get(asset_id)
            .map_or(0, HashSet::len)
    }

    pub fn pool_active_count(&self, pool_id: &str) -> usize {
        self.state
            .lock()
            .unwrap()
            .pool_leases
            .get(pool_id)
            .map_or(0, HashSet::len)
    }

    fn remove_waiter(&self, request_id: Uuid) {
        let mut guard = self.state.lock().unwrap();
        guard.live_waiters.remove(&request_id);
        drop(guard);
        self.notify.notify_waiters();
    }
}

struct WaiterCleanupGuard {
    engine: InMemoryQuotaEngine,
    request_id: Uuid,
    armed: bool,
}

impl Drop for WaiterCleanupGuard {
    fn drop(&mut self) {
        if self.armed {
            self.engine.remove_waiter(self.request_id);
        }
    }
}

impl QuotaEngine for InMemoryQuotaEngine {
    async fn acquire(&self, req: AdmissionRequest) -> Result<LeaseGuard, QuotaError> {
        let started = Instant::now();
        let wait_budget =
            Duration::from_millis(req.wait_timeout_ms.unwrap_or(self.config.wait_timeout_ms));
        let deadline = started + wait_budget;

        // Fast path: if no live waiters and capacity is free, acquire immediately without queueing.
        {
            let mut guard = self.state.lock().unwrap();
            let has_live_waiters = guard
                .waiters
                .get(&req.asset_id)
                .map_or(false, |h| h.iter().any(|w| guard.live_waiters.contains(&w.request_id)));
            if !has_live_waiters && Self::try_acquire_once(&mut guard, &req, false).is_ok() {
                drop(guard);
                return Ok(self.build_guard(&req, 0));
            }
            if wait_budget.is_zero() {
                return Err(QuotaError::ConcurrentRejected {
                    retry_after_secs: self.config.retry_after_secs,
                });
            }
            let seq = self.seq.fetch_add(1, Ordering::Relaxed);
            guard.live_waiters.insert(req.request_id);
            guard
                .waiters
                .entry(req.asset_id.clone())
                .or_default()
                .push(WaiterEntry {
                    lane_rank: req.priority_lane.rank(),
                    seq,
                    request_id: req.request_id,
                });
        }

        let mut cleanup = WaiterCleanupGuard {
            engine: self.clone(),
            request_id: req.request_id,
            armed: true,
        };

        let poll_step = Duration::from_millis(self.config.poll_interval_ms.max(10));
        loop {
            let notified = self.notify.notified();
            {
                let mut guard = self.state.lock().unwrap();
                match Self::try_acquire_once(&mut guard, &req, true) {
                    Ok(()) => {
                        cleanup.armed = false;
                        drop(guard);
                        self.notify.notify_waiters();
                        let waited = started.elapsed().as_millis() as u64;
                        return Ok(self.build_guard(&req, waited));
                    }
                    Err(QuotaError::ConcurrentRejected { .. })
                    | Err(QuotaError::RateLimited { .. }) => {}
                    Err(other) => return Err(other),
                }
            }

            let now = Instant::now();
            if now >= deadline {
                return Err(QuotaError::QueueWaitTimeout {
                    retry_after_secs: self.config.retry_after_secs,
                });
            }
            let remaining = deadline.saturating_duration_since(now);
            let sleep_for = remaining.min(poll_step);
            tokio::select! {
                _ = notified => {}
                _ = tokio::time::sleep(sleep_for) => {}
            }
        }
    }

    async fn query_status(&self, asset_id: &str) -> Result<QueueStatusSnapshot, QuotaError> {
        let guard = self.state.lock().unwrap();
        let active_leases = guard.asset_leases.get(asset_id).map_or(0, HashSet::len);
        let queued_requests = guard.waiters.get(asset_id).map_or(0, |h| {
            h.iter()
                .filter(|w| guard.live_waiters.contains(&w.request_id))
                .count()
        });
        let max_concurrent = guard.asset_limits.get(asset_id).copied().flatten();
        Ok(QueueStatusSnapshot {
            asset_id: asset_id.to_string(),
            active_leases,
            queued_requests,
            max_concurrent,
            pool_id: None,
            state: "healthy".to_string(),
        })
    }
}

impl InMemoryQuotaEngine {
    fn build_guard(&self, req: &AdmissionRequest, queue_wait_ms: u64) -> LeaseGuard {
        let state = self.state.clone();
        let notify = self.notify.clone();
        let asset_id = req.asset_id.clone();
        let pool_id = req.limits.pool_id.clone();
        let request_id = req.request_id;
        let cancel_token = CancellationToken::new();
        LeaseGuard::new(
            request_id,
            req.asset_id.clone(),
            queue_wait_ms,
            cancel_token,
            None,
            Box::new(move || {
                Box::pin(async move {
                    Self::release_sync(&state, &notify, &asset_id, pool_id.as_deref(), request_id);
                })
            }),
        )
    }
}


