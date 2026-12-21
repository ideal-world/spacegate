use std::future::Future;
use std::pin::Pin;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub type ReleaseFn = Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send>;

/// RAII lease guard that ensures deterministic `<= 1s` release on drop or client disconnect
/// and stops any background Redis lease-renewal task.
pub struct LeaseGuard {
    request_id: Uuid,
    asset_id: String,
    queue_wait_ms: u64,
    released: Arc<AtomicBool>,
    cancel_token: CancellationToken,
    renew_handle: Option<JoinHandle<()>>,
    release_fn: Option<ReleaseFn>,
}

impl LeaseGuard {
    pub fn new(
        request_id: Uuid,
        asset_id: String,
        queue_wait_ms: u64,
        cancel_token: CancellationToken,
        renew_handle: Option<JoinHandle<()>>,
        release_fn: ReleaseFn,
    ) -> Self {
        Self {
            request_id,
            asset_id,
            queue_wait_ms,
            released: Arc::new(AtomicBool::new(false)),
            cancel_token,
            renew_handle,
            release_fn: Some(release_fn),
        }
    }

    pub fn request_id(&self) -> Uuid {
        self.request_id
    }

    pub fn asset_id(&self) -> &str {
        &self.asset_id
    }

    pub fn queue_wait_ms(&self) -> u64 {
        self.queue_wait_ms
    }

    /// Token signalled if lease renewal fails or management cancels this request.
    pub fn cancellation_token(&self) -> CancellationToken {
        self.cancel_token.clone()
    }

    /// Explicitly await lease release (preferred on clean request completion).
    pub async fn release(mut self) {
        self.stop_renew();
        if !self.released.swap(true, Ordering::AcqRel) {
            if let Some(f) = self.release_fn.take() {
                f().await;
            }
        }
    }

    fn stop_renew(&mut self) {
        self.cancel_token.cancel();
        if let Some(handle) = self.renew_handle.take() {
            handle.abort();
        }
    }
}

impl Drop for LeaseGuard {
    fn drop(&mut self) {
        self.stop_renew();
        if !self.released.swap(true, Ordering::AcqRel) {
            if let Some(f) = self.release_fn.take() {
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        let _ = tokio::time::timeout(
                            std::time::Duration::from_millis(800),
                            f(),
                        )
                        .await;
                    });
                }
            }
        }
    }
}
