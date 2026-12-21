//! Contract 5b: Reliable local RWO PVC Spool (`spool/{gateway_instance_id}/`)
//! with OS exclusive flock, pre-write quota reservation, 10% metadata-only reserve
//! (never evicting `ready/`), immutable `tmp -> ready -> processing -> unlink` state machine,
//! crash recovery, and `409 -> quarantine/` isolation.

use std::fs::{self, File, OpenOptions};
use std::future::Future;
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};

use tracing::{error, info, warn};
use uuid::Uuid;

use crate::audit::{AuditIngestAck, CapturedGzipBlob, LlmAuditEnvelope};

#[derive(Debug, Clone)]
pub struct SpoolConfig {
    pub root_dir: PathBuf,
    pub gateway_instance_id: String,
    /// Total byte quota for this instance spool (default 1 GiB).
    pub max_bytes: u64,
    /// Maximum file count to protect against inode exhaustion.
    pub max_files: u64,
    /// Fraction reserved exclusively for metadata-only envelopes (default 0.10 = 10%).
    /// When usage reaches `(1.0 - metadata_reserve_ratio) * max_bytes`, new records degrade
    /// to metadata-only BEFORE first publish; existing `ready/` files are NEVER evicted!
    pub metadata_reserve_ratio: f64,
}

impl Default for SpoolConfig {
    fn default() -> Self {
        Self {
            root_dir: PathBuf::from("./spool"),
            gateway_instance_id: "hai-model-gateway-0".to_string(),
            max_bytes: 1024 * 1024 * 1024, // 1 GiB
            max_files: 100_000,
            metadata_reserve_ratio: 0.10,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpoolEnqueueOutcome {
    EnqueuedFull,
    EnqueuedDegradedMetadataOnly,
    DroppedQuotaExhausted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IngestSendResult {
    Committed(AuditIngestAck),
    ConflictQuarantine { status: u16, reason: String },
    Retryable { status: Option<u16>, retry_after_secs: Option<u64>, reason: String },
    AuthPaused { status: u16, reason: String },
}

#[allow(async_fn_in_trait)]
pub trait AuditIngestTransport: Send + Sync {
    fn send_envelope(
        &self,
        raw_envelope_bytes: &[u8],
        expected_audit_id: Uuid,
        expected_sha256: &str,
    ) -> impl Future<Output = IngestSendResult> + Send;
}

#[allow(async_fn_in_trait)]
pub trait BodyObjectStore: Send + Sync {
    fn put_gzip_blob(
        &self,
        blob: &CapturedGzipBlob,
    ) -> impl Future<Output = Result<(), String>> + Send;
}

/// No-op object store used when body capture is disabled (M1a/M1.5 default).
#[derive(Clone, Default)]
pub struct NoopBodyObjectStore;

impl BodyObjectStore for NoopBodyObjectStore {
    async fn put_gzip_blob(&self, _blob: &CapturedGzipBlob) -> Result<(), String> {
        Ok(())
    }
}

#[derive(Default)]
struct QuotaCounters {
    used_bytes: u64,
    used_files: u64,
}

pub struct AuditSpool {
    config: SpoolConfig,
    instance_dir: PathBuf,
    tmp_dir: PathBuf,
    ready_dir: PathBuf,
    processing_dir: PathBuf,
    quarantine_dir: PathBuf,
    _lock_file: File,
    quota: Mutex<QuotaCounters>,
    dropped_total: AtomicU64,
    degraded_total: AtomicU64,
    quarantined_total: AtomicU64,
}

impl AuditSpool {
    pub fn open(config: SpoolConfig) -> io::Result<Arc<Self>> {
        validate_instance_id(&config.gateway_instance_id)?;

        let instance_dir = config.root_dir.join(&config.gateway_instance_id);
        let tmp_dir = instance_dir.join("tmp");
        let ready_dir = instance_dir.join("ready");
        let processing_dir = instance_dir.join("processing");
        let quarantine_dir = instance_dir.join("quarantine");

        for dir in [
            &config.root_dir,
            &instance_dir,
            &tmp_dir,
            &ready_dir,
            &processing_dir,
            &quarantine_dir,
        ] {
            fs::create_dir_all(dir)?;
            let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
        }

        // Acquire non-blocking OS exclusive directory lock (`flock`).
        let lock_path = instance_dir.join(".dir.lock");
        let lock_file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .mode(0o600)
            .open(&lock_path)?;
        let rc = unsafe { libc::flock(lock_file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc != 0 {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                format!(
                    "spool directory `{}` is already exclusively locked by another process",
                    instance_dir.display()
                ),
            ));
        }

        let spool = Arc::new(Self {
            config,
            instance_dir,
            tmp_dir,
            ready_dir,
            processing_dir,
            quarantine_dir,
            _lock_file: lock_file,
            quota: Mutex::new(QuotaCounters::default()),
            dropped_total: AtomicU64::new(0),
            degraded_total: AtomicU64::new(0),
            quarantined_total: AtomicU64::new(0),
        });

        spool.recover_on_startup()?;
        spool.recount_quota()?;
        Ok(spool)
    }

    pub fn instance_dir(&self) -> &Path {
        &self.instance_dir
    }

    pub fn ready_dir(&self) -> &Path {
        &self.ready_dir
    }

    pub fn quarantine_dir(&self) -> &Path {
        &self.quarantine_dir
    }

    pub fn dropped_total(&self) -> u64 {
        self.dropped_total.load(Ordering::Relaxed)
    }

    pub fn degraded_total(&self) -> u64 {
        self.degraded_total.load(Ordering::Relaxed)
    }

    pub fn quarantined_total(&self) -> u64 {
        self.quarantined_total.load(Ordering::Relaxed)
    }

    pub fn used_bytes(&self) -> u64 {
        self.quota.lock().unwrap().used_bytes
    }

    /// Recover interrupted crash state:
    /// - `processing/*` -> move back to `ready/*` for idempotent retry
    /// - valid `tmp/*` -> promote to `ready/*`; corrupt `tmp/*` -> `quarantine/*`
    fn recover_on_startup(&self) -> io::Result<()> {
        for entry in fs::read_dir(&self.processing_dir)? {
            let entry = entry?;
            let path = entry.path();
            if path.is_file() {
                if let Some(name) = path.file_name() {
                    let dst = self.ready_dir.join(name);
                    fs::rename(&path, &dst)?;
                }
            }
        }
        sync_dir(&self.ready_dir)?;
        sync_dir(&self.processing_dir)?;

        for entry in fs::read_dir(&self.tmp_dir)? {
            let entry = entry?;
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let bytes = fs::read(&path).unwrap_or_default();
            let valid = serde_json::from_slice::<LlmAuditEnvelope>(&bytes)
                .map(|env| env.verify_sha256())
                .unwrap_or(false);
            if valid {
                let stem = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("recovered");
                let dst = self.ready_dir.join(format!("{stem}.json"));
                fs::rename(&path, &dst)?;
            } else {
                let stem = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("corrupt");
                let dst = self.quarantine_dir.join(format!("{stem}.tmp.corrupt"));
                let _ = fs::rename(&path, &dst);
                let _ = fs::write(
                    self.quarantine_dir.join(format!("{stem}.reason")),
                    "corrupt tmp envelope recovered on startup",
                );
                self.quarantined_total.fetch_add(1, Ordering::Relaxed);
            }
        }
        sync_dir(&self.tmp_dir)?;
        sync_dir(&self.ready_dir)?;
        sync_dir(&self.quarantine_dir)?;
        Ok(())
    }

    fn recount_quota(&self) -> io::Result<()> {
        let mut bytes = 0u64;
        let mut files = 0u64;
        for dir in [
            &self.tmp_dir,
            &self.ready_dir,
            &self.processing_dir,
            &self.quarantine_dir,
        ] {
            for entry in fs::read_dir(dir)? {
                let entry = entry?;
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        bytes = bytes.saturating_add(meta.len());
                        files = files.saturating_add(1);
                    }
                }
            }
        }
        let mut q = self.quota.lock().unwrap();
        q.used_bytes = bytes;
        q.used_files = files;
        Ok(())
    }

    fn body_budget_limit(&self) -> u64 {
        let ratio = (1.0 - self.config.metadata_reserve_ratio.clamp(0.05, 0.50)).max(0.50);
        ((self.config.max_bytes as f64) * ratio) as u64
    }

    /// Persist an immutable audit envelope into `ready/`.
    ///
    /// Guarantees:
    /// - Pre-write quota reservation;
    /// - When usage crosses the 90% body-budget threshold (leaving 10% reserved for metadata-only),
    ///   degrades new body-bearing envelopes to metadata-only BEFORE first publish (and re-seals);
    /// - NEVER evicts or deletes existing files in `ready/`!
    /// - Fail-open on total exhaustion: increments `dropped_total` and returns cleanly.
    pub fn enqueue(&self, mut envelope: LlmAuditEnvelope) -> io::Result<SpoolEnqueueOutcome> {
        let mut degraded = false;
        let has_bodies = envelope.http.has_any_available_body();

        let mut payload_bytes = serde_json::to_vec(&envelope)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;

        let body_limit = self.body_budget_limit();
        let reserved_len: u64 = {
            let mut q = self.quota.lock().unwrap();
            let projected_bytes = q.used_bytes.saturating_add(payload_bytes.len() as u64);

            if has_bodies && projected_bytes > body_limit {
                // Degrade new record to metadata-only BEFORE publishing; preserve all `ready/` files!
                envelope
                    .http
                    .downgrade_all_bodies_to_metadata_only("spool_quota_metadata_reserve");
                envelope = envelope.seal();
                payload_bytes = serde_json::to_vec(&envelope)
                    .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
                degraded = true;
            }

            let final_len = payload_bytes.len() as u64;
            if q.used_bytes.saturating_add(final_len) > self.config.max_bytes
                || q.used_files.saturating_add(1) > self.config.max_files
            {
                self.dropped_total.fetch_add(1, Ordering::Relaxed);
                warn!(
                    audit_id = %envelope.audit.audit_id,
                    used_bytes = q.used_bytes,
                    max_bytes = self.config.max_bytes,
                    "audit_dropped_total: spool quota fully exhausted (fail-open, ready/ untouched)"
                );
                return Ok(SpoolEnqueueOutcome::DroppedQuotaExhausted);
            }

            q.used_bytes = q.used_bytes.saturating_add(final_len);
            q.used_files = q.used_files.saturating_add(1);
            final_len
        };

        let audit_id = envelope.audit.audit_id;
        let tmp_path = self.tmp_dir.join(format!("{audit_id}.tmp"));
        let ready_path = self.ready_dir.join(format!("{audit_id}.json"));

        let write_result = (|| -> io::Result<()> {
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&tmp_path)?;
            file.write_all(&payload_bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp_path, &ready_path)?;
            sync_dir(&self.ready_dir)?;
            Ok(())
        })();

        if let Err(err) = write_result {
            let _ = fs::remove_file(&tmp_path);
            let mut q = self.quota.lock().unwrap();
            q.used_bytes = q.used_bytes.saturating_sub(reserved_len);
            q.used_files = q.used_files.saturating_sub(1);
            self.dropped_total.fetch_add(1, Ordering::Relaxed);
            return Err(err);
        }

        if degraded {
            self.degraded_total.fetch_add(1, Ordering::Relaxed);
            Ok(SpoolEnqueueOutcome::EnqueuedDegradedMetadataOnly)
        } else {
            Ok(SpoolEnqueueOutcome::EnqueuedFull)
        }
    }

    /// Process up to `batch_limit` (max 100) ready envelopes once, returning counts of
    /// `(committed, quarantined, retried)`.
    pub async fn drain_once<T: AuditIngestTransport>(
        &self,
        transport: &T,
        batch_limit: usize,
    ) -> io::Result<(usize, usize, usize)> {
        let mut ready_files: Vec<PathBuf> = fs::read_dir(&self.ready_dir)?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.is_file() && p.extension().and_then(|s| s.to_str()) == Some("json"))
            .collect();
        ready_files.sort();
        ready_files.truncate(batch_limit.min(100));

        let mut committed = 0usize;
        let mut quarantined = 0usize;
        let mut retried = 0usize;

        for ready_path in ready_files {
            let Some(file_name) = ready_path.file_name().map(ToOwned::to_owned) else {
                continue;
            };
            let proc_path = self.processing_dir.join(&file_name);
            if fs::rename(&ready_path, &proc_path).is_err() {
                continue;
            }
            let _ = sync_dir(&self.processing_dir);

            let raw = match fs::read(&proc_path) {
                Ok(b) => b,
                Err(_) => continue,
            };
            let file_len = raw.len() as u64;

            let parsed = serde_json::from_slice::<LlmAuditEnvelope>(&raw);
            let envelope = match parsed {
                Ok(env) if env.verify_sha256() => env,
                _ => {
                    self.move_to_quarantine(&proc_path, &file_name, "corrupt or sha256 mismatch")?;
                    quarantined += 1;
                    continue;
                }
            };

            let res = transport
                .send_envelope(
                    &raw,
                    envelope.audit.audit_id,
                    &envelope.audit.envelope_sha256,
                )
                .await;

            match res {
                IngestSendResult::Committed(ack) => {
                    if ack.committed
                        && ack.audit_id == envelope.audit.audit_id
                        && ack.envelope_sha256 == envelope.audit.envelope_sha256
                    {
                        fs::remove_file(&proc_path)?;
                        sync_dir(&self.processing_dir)?;
                        let mut q = self.quota.lock().unwrap();
                        q.used_bytes = q.used_bytes.saturating_sub(file_len);
                        q.used_files = q.used_files.saturating_sub(1);
                        committed += 1;
                    } else {
                        error!(
                            audit_id = %envelope.audit.audit_id,
                            "ingest ACK audit_id/envelope_sha256 mismatch; returning to ready/"
                        );
                        fs::rename(&proc_path, &ready_path)?;
                        sync_dir(&self.ready_dir)?;
                        retried += 1;
                    }
                }
                IngestSendResult::ConflictQuarantine { status, reason } => {
                    warn!(
                        audit_id = %envelope.audit.audit_id,
                        status,
                        %reason,
                        "moving rejected/conflicting audit envelope to quarantine/"
                    );
                    self.move_to_quarantine(
                        &proc_path,
                        &file_name,
                        &format!("HTTP {status}: {reason}"),
                    )?;
                    quarantined += 1;
                }
                IngestSendResult::Retryable { reason, .. } => {
                    warn!(
                        audit_id = %envelope.audit.audit_id,
                        %reason,
                        "transient ingest error; returning immutable envelope to ready/"
                    );
                    fs::rename(&proc_path, &ready_path)?;
                    sync_dir(&self.ready_dir)?;
                    retried += 1;
                }
                IngestSendResult::AuthPaused { status, reason } => {
                    error!(
                        status,
                        %reason,
                        "ingest auth failure (401/403); pausing batch without deleting files"
                    );
                    fs::rename(&proc_path, &ready_path)?;
                    sync_dir(&self.ready_dir)?;
                    retried += 1;
                    break;
                }
            }
        }

        if committed > 0 || quarantined > 0 {
            info!(committed, quarantined, retried, "audit spool drain cycle finished");
        }
        Ok((committed, quarantined, retried))
    }

    fn move_to_quarantine(
        &self,
        proc_path: &Path,
        file_name: &std::ffi::OsStr,
        reason: &str,
    ) -> io::Result<()> {
        let dst = self.quarantine_dir.join(file_name);
        fs::rename(proc_path, &dst)?;
        let reason_path = self.quarantine_dir.join(format!(
            "{}.reason",
            Path::new(file_name)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("unknown")
        ));
        let bounded = &reason[..reason.len().min(512)];
        let _ = fs::write(reason_path, bounded);
        sync_dir(&self.quarantine_dir)?;
        self.quarantined_total.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
}

fn validate_instance_id(id: &str) -> io::Result<()> {
    if id.is_empty()
        || id.len() > 128
        || id.contains("..")
        || id.contains('/')
        || id.contains('\\')
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid gateway_instance_id `{id}`"),
        ));
    }
    Ok(())
}

fn sync_dir(path: &Path) -> io::Result<()> {
    let dir = File::open(path)?;
    dir.sync_all()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audit::{
        AuditMasterRecord, BodyDirectionManifest, BodyStorageBackend, HttpAuditRecord,
        InterceptLayer, ScopeStatus, UsageState, AUDIT_SCHEMA_VERSION,
    };
    use crate::retry::AuditOutcome;
    use chrono::Utc;
    use hai_llm_protocol::UsageSource;

    fn sample_envelope(with_body: bool) -> LlmAuditEnvelope {
        let now = Utc::now();
        let audit_id = Uuid::new_v4();
        let mut client_req = BodyDirectionManifest::omitted("disabled", 128, Some("application/json".into()));
        if with_body {
            client_req.capture_state = crate::audit::CaptureState::Complete;
            client_req.capture_reason = None;
            client_req.payload_state = crate::audit::PayloadState::Available;
            client_req.payload_bytes = 512;
            client_req.gzip_bytes = 128;
            client_req.payload_sha256 = Some("a".repeat(64));
            client_req.body_ref = Some(format!("audit-bodies/2026/12/15/{audit_id}/aaaa.gz"));
        }
        LlmAuditEnvelope {
            audit: AuditMasterRecord {
                audit_id,
                schema_version: AUDIT_SCHEMA_VERSION,
                gateway_instance_id: "gw-0".into(),
                envelope_sha256: String::new(),
                hai_trace_id: "trace-1".into(),
                trace_id: None,
                request_id: Some("req-1".into()),
                session_id: None,
                turn_id: None,
                run_id: None,
                parent_run_id: None,
                item_id: None,
                operation: None,
                priority_lane: None,
                caller_own_paths: Some("t1".into()),
                asset_own_paths: Some("t1".into()),
                scope_status: ScopeStatus::Resolved,
                app_id: None,
                caller_owner_id: Some("u1".into()),
                api_key_id: Some("k1".into()),
                asset_id: Some("asset-1".into()),
                asset_version: Some("1.0.0".into()),
                selected_member_id: Some("m0".into()),
                model: Some("asset-1".into()),
                upstream_model: Some("deepseek-chat".into()),
                runtime_endpoint: Some("http://127.0.0.1:8080/v1".into()),
                upstream_endpoint: Some("http://127.0.0.1:8080/v1/chat/completions".into()),
                inbound_protocol: Some(hai_llm_protocol::LlmProtocol::OpenAiChatCompletions),
                upstream_protocol: Some(hai_llm_protocol::LlmProtocol::OpenAiChatCompletions),
                has_format_conversion: false,
                is_streaming: false,
                execution_mode: "sync".into(),
                route_name: Some("r1".into()),
                outcome: AuditOutcome::Success,
                status_code: Some(200),
                failure_stage: None,
                intercept_layer: Some(InterceptLayer::Gateway),
                error_code: None,
                provider_called: true,
                provider_response_received: true,
                client_committed: true,
                response_complete: true,
                protocol_complete: Some(true),
                output_blocked: false,
                unknown_outcome_retried: false,
                usage_state: UsageState::Known,
                usage_source: UsageSource::Upstream,
                prompt_tokens: Some(10),
                completion_tokens: Some(20),
                total_tokens: Some(30),
                cache_read_tokens: None,
                cache_write_tokens: None,
                reasoning_tokens: None,
                queue_wait_ms: Some(0),
                cold_start_wait_ms: Some(0),
                first_byte_ms: Some(50),
                duration_ms: Some(100),
                attempt_count: 1,
                retry_count: 0,
                has_fallback: Some(false),
                started_at: now,
                completed_at: now,
                expires_at: LlmAuditEnvelope::default_expiry(now, 90),
            },
            routing_snapshot: None,
            http: HttpAuditRecord {
                body_storage_backend: BodyStorageBackend::S3Object,
                body_expires_at: None,
                client_request_headers: None,
                client_response_headers: None,
                provider_request_headers: None,
                provider_response_headers: None,
                client_request: client_req,
                client_response: BodyDirectionManifest::omitted("disabled", 0, None),
                provider_request: BodyDirectionManifest::omitted("disabled", 0, None),
                provider_response: BodyDirectionManifest::omitted("disabled", 0, None),
            },
        }
        .seal()
    }

    struct MockTransport {
        conflict_409: bool,
    }

    impl AuditIngestTransport for MockTransport {
        async fn send_envelope(
            &self,
            _raw_envelope_bytes: &[u8],
            expected_audit_id: Uuid,
            expected_sha256: &str,
        ) -> IngestSendResult {
            if self.conflict_409 {
                IngestSendResult::ConflictQuarantine {
                    status: 409,
                    reason: "envelope_sha256 conflict".into(),
                }
            } else {
                IngestSendResult::Committed(AuditIngestAck {
                    committed: true,
                    audit_id: expected_audit_id,
                    envelope_sha256: expected_sha256.to_string(),
                    discarded_reason: None,
                })
            }
        }
    }

    #[tokio::test]
    async fn g13_spool_90pct_degrades_new_to_metadata_only_never_evicts_ready_and_quarantines_409() {
        let tmp = tempfile::tempdir().unwrap();
        let env1 = sample_envelope(true);
        let one_size = serde_json::to_vec(&env1).unwrap().len() as u64;

        // Set max_bytes so env1 fits under 90%, env2 crosses 90% (degrades to metadata-only),
        // and ready/ is NEVER evicted!
        let max_bytes = (one_size * 2) + 256;
        let spool = AuditSpool::open(SpoolConfig {
            root_dir: tmp.path().to_path_buf(),
            gateway_instance_id: "gw-0".into(),
            max_bytes,
            max_files: 100,
            metadata_reserve_ratio: 0.15,
        })
        .unwrap();

        // Second process attempting same instance dir lock must fail!
        assert!(AuditSpool::open(SpoolConfig {
            root_dir: tmp.path().to_path_buf(),
            gateway_instance_id: "gw-0".into(),
            max_bytes,
            max_files: 100,
            metadata_reserve_ratio: 0.15,
        })
        .is_err());

        assert_eq!(spool.enqueue(env1.clone()).unwrap(), SpoolEnqueueOutcome::EnqueuedFull);
        let env2 = sample_envelope(true);
        assert_eq!(
            spool.enqueue(env2.clone()).unwrap(),
            SpoolEnqueueOutcome::EnqueuedDegradedMetadataOnly
        );
        // Existing ready/ file MUST still exist!
        assert!(spool.ready_dir().join(format!("{}.json", env1.audit.audit_id)).exists());
        assert!(spool.ready_dir().join(format!("{}.json", env2.audit.audit_id)).exists());

        // Drain with 409 conflict -> quarantined without blocking
        let (c, q, r) = spool.drain_once(&MockTransport { conflict_409: true }, 10).await.unwrap();
        assert_eq!((c, q, r), (0, 2, 0));
        assert!(spool.quarantine_dir().join(format!("{}.json", env1.audit.audit_id)).exists());
        assert!(spool.quarantine_dir().join(format!("{}.reason", env1.audit.audit_id)).exists());
    }
}
