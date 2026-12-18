//! Audit Spool HTTP ingest client (`POST /internal/observability/llm-audits`),
//! direct enterprise intranet S3/OBS SigV4 PUT uploader, and background Spool drain worker.

use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use hai_model_core::audit::{AuditIngestAck, CapturedGzipBlob};
use hai_model_core::spool::{
    AuditIngestTransport, AuditSpool, BodyObjectStore, IngestSendResult, NoopBodyObjectStore,
};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};
use url::Url;
use uuid::Uuid;

use crate::config::S3Section;

type HmacSha256 = Hmac<Sha256>;

/// TLS-verified, non-redirecting HTTP client for `POST /internal/observability/llm-audits`.
#[derive(Clone)]
pub struct HttpAuditIngestTransport {
    client: reqwest::Client,
    ingest_url: String,
    service_token: String,
}

impl HttpAuditIngestTransport {
    pub fn new(ingest_url: String, service_token: String) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("failed to build observe ingest client: {e}"))?;
        Ok(Self {
            client,
            ingest_url,
            service_token,
        })
    }
}

impl AuditIngestTransport for HttpAuditIngestTransport {
    async fn send_envelope(
        &self,
        raw_envelope_bytes: &[u8],
        expected_audit_id: Uuid,
        expected_sha256: &str,
    ) -> IngestSendResult {
        let mut req = self
            .client
            .post(&self.ingest_url)
            .header("content-type", "application/json")
            .header("x-hai-audit-id", expected_audit_id.to_string())
            .header("x-hai-envelope-sha256", expected_sha256)
            .body(raw_envelope_bytes.to_vec());

        if !self.service_token.is_empty() {
            req = req.bearer_auth(&self.service_token);
        }

        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                return IngestSendResult::Retryable {
                    status: None,
                    retry_after_secs: None,
                    reason: format!("network error: {e}"),
                };
            }
        };

        let status = resp.status().as_u16();
        let retry_after = resp
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok());
        let body = resp.bytes().await.unwrap_or_default();

        match status {
            200 => {
                // Handle Tardis `uniform_error_mw` which may rewrite non-2xx responses to HTTP 200
                // with `{"code":"409-...","msg":"..."}` envelopes.
                if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&body) {
                    if let Some(code) = val.get("code").and_then(|c| c.as_str()) {
                        if !code.starts_with('2') && code != "0" {
                            let reason = String::from_utf8_lossy(&body).into_owned();
                            if code.starts_with("401") || code.starts_with("403") {
                                let st = if code.starts_with("401") { 401 } else { 403 };
                                return IngestSendResult::AuthPaused { status: st, reason };
                            }
                            if code.starts_with("400")
                                || code.starts_with("409")
                                || code.starts_with("413")
                                || code.starts_with("422")
                            {
                                let st = code[..3].parse::<u16>().unwrap_or(409);
                                return IngestSendResult::ConflictQuarantine { status: st, reason };
                            }
                            let st = code.get(..3).and_then(|s| s.parse::<u16>().ok());
                            return IngestSendResult::Retryable {
                                status: st,
                                retry_after_secs: retry_after,
                                reason,
                            };
                        }
                    }
                }
                match serde_json::from_slice::<AuditIngestAck>(&body) {
                    Ok(ack) => IngestSendResult::Committed(ack),
                    Err(e) => IngestSendResult::Retryable {
                        status: Some(200),
                        retry_after_secs: None,
                        reason: format!("invalid committed ACK JSON: {e}"),
                    },
                }
            }
            401 | 403 => IngestSendResult::AuthPaused {
                status,
                reason: String::from_utf8_lossy(&body).into_owned(),
            },
            400 | 409 | 413 | 422 => IngestSendResult::ConflictQuarantine {
                status,
                reason: String::from_utf8_lossy(&body).into_owned(),
            },
            408 | 429 | 500..=599 => IngestSendResult::Retryable {
                status: Some(status),
                retry_after_secs: retry_after,
                reason: String::from_utf8_lossy(&body).into_owned(),
            },
            _ => IngestSendResult::Retryable {
                status: Some(status),
                retry_after_secs: None,
                reason: format!("unexpected HTTP {status}"),
            },
        }
    }
}

/// Lightweight direct enterprise intranet S3/OBS PUT uploader using AWS Signature V4.
#[derive(Clone)]
pub struct S3SigV4BodyStore {
    client: reqwest::Client,
    cfg: S3Section,
}

impl S3SigV4BodyStore {
    pub fn new(cfg: S3Section) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("failed to build S3 client: {e}"))?;
        Ok(Self { client, cfg })
    }
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key size");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

impl BodyObjectStore for S3SigV4BodyStore {
    async fn put_gzip_blob(&self, blob: &CapturedGzipBlob) -> Result<(), String> {
        let base = self.cfg.endpoint.trim_end_matches('/');
        let key = blob.body_ref.trim_start_matches('/');
        let full_url = if self.cfg.path_style {
            format!("{base}/{}/{key}", self.cfg.bucket)
        } else {
            let parsed = Url::parse(base).map_err(|e| format!("invalid S3 endpoint: {e}"))?;
            let host = parsed.host_str().ok_or("S3 endpoint missing host")?;
            let port = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
            format!("{}://{}.{host}{port}/{key}", parsed.scheme(), self.cfg.bucket)
        };

        let parsed = Url::parse(&full_url).map_err(|e| format!("invalid S3 PUT URL: {e}"))?;
        let host_header = match parsed.port() {
            Some(p) => format!("{}:{p}", parsed.host_str().unwrap_or("")),
            None => parsed.host_str().unwrap_or("").to_string(),
        };
        let canonical_uri = parsed.path();

        let now = Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();
        let payload_hash = format!("{:x}", Sha256::digest(&blob.gzip_bytes));

        let canonical_headers = format!(
            "host:{host_header}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n"
        );
        let signed_headers = "host;x-amz-content-sha256;x-amz-date";
        let canonical_request = format!(
            "PUT\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
        );
        let canonical_hash = format!("{:x}", Sha256::digest(canonical_request.as_bytes()));

        let credential_scope = format!("{date_stamp}/{}/s3/aws4_request", self.cfg.region);
        let string_to_sign =
            format!("AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{canonical_hash}");

        let k_date = hmac_sha256(
            format!("AWS4{}", self.cfg.secret_access_key).as_bytes(),
            date_stamp.as_bytes(),
        );
        let k_region = hmac_sha256(&k_date, self.cfg.region.as_bytes());
        let k_service = hmac_sha256(&k_region, b"s3");
        let k_signing = hmac_sha256(&k_service, b"aws4_request");
        let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

        let authorization = format!(
            "AWS4-HMAC-SHA256 Credential={}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}",
            self.cfg.access_key_id
        );

        let resp = self
            .client
            .put(parsed)
            .header("host", host_header)
            .header("x-amz-content-sha256", &payload_hash)
            .header("x-amz-date", &amz_date)
            .header("authorization", authorization)
            .header("content-type", "application/octet-stream")
            .header("x-hai-body-encoding", "gzip")
            .body(blob.gzip_bytes.clone())
            .send()
            .await
            .map_err(|e| format!("S3 PUT failed: {e}"))?;

        if !resp.status().is_success() {
            return Err(format!("S3 PUT returned HTTP {}", resp.status()));
        }
        Ok(())
    }
}

#[derive(Clone)]
pub enum AnyBodyObjectStore {
    Noop(NoopBodyObjectStore),
    S3(S3SigV4BodyStore),
}

impl BodyObjectStore for AnyBodyObjectStore {
    async fn put_gzip_blob(&self, blob: &CapturedGzipBlob) -> Result<(), String> {
        match self {
            Self::Noop(n) => n.put_gzip_blob(blob).await,
            Self::S3(s) => s.put_gzip_blob(blob).await,
        }
    }
}

/// Spawn background Spool uploader that drains immediately on wakeup or every `interval_secs`.
pub fn spawn_spool_worker<T: AuditIngestTransport + 'static>(
    spool: Arc<AuditSpool>,
    transport: T,
    notify: Arc<Notify>,
    interval_secs: u64,
    shutdown: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(interval_secs.max(1)));
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => {
                    debug!("audit spool worker shutting down");
                    break;
                }
                _ = notify.notified() => {}
                _ = ticker.tick() => {}
            }
            if let Err(err) = spool.drain_once(&transport, 100).await {
                warn!(error = %err, "audit spool drain cycle failed");
            }
        }
    })
}
