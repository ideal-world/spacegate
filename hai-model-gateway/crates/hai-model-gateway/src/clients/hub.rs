//! Hub HTTP + isolated Redis v2 cache client implementing `AuthAndBindingProvider`
//! and `CredentialOrigin`.
//!
//! Strictly NEVER reads or writes legacy `hai:asset:*` Redis keys.

use std::collections::HashMap;
use std::time::Duration;

use chrono::Utc;
use hai_llm_protocol::{LlmProtocol, ModelCapabilityDescriptor};
use hai_model_core::binding::{
    api_key_cache_key, model_binding_ptr_v2_key, model_binding_v2_key, ApiKeyAuthRecord,
    AssetLimits, AuditPolicy, AuthAndBindingProvider, AuthBindingError, BindingMember,
    MemberLimits, ModelAssetBindingV2, RoutingPolicy, SecretParam, VersionPointer,
};
use hai_model_core::credentials::{
    CredentialEnvelope, CredentialError, CredentialOrigin, CredentialStatus,
};
use redis::aio::ConnectionManager;
use redis::AsyncCommands;
use serde::Deserialize;
use tracing::warn;

use crate::config::HubSection;

#[derive(Clone)]
pub struct HubClient {
    http: reqwest::Client,
    cfg: HubSection,
    redis: Option<ConnectionManager>,
    binding_ttl_secs: u64,
}

impl HubClient {
    pub fn new(
        cfg: HubSection,
        redis: Option<ConnectionManager>,
        binding_ttl_secs: u64,
    ) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_millis(cfg.timeout_ms.max(500)))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("failed to build Hub HTTP client: {e}"))?;
        Ok(Self {
            http,
            cfg,
            redis,
            binding_ttl_secs: binding_ttl_secs.max(5),
        })
    }

    fn base_url(&self) -> &str {
        self.cfg.base_url.trim_end_matches('/')
    }

    /// Unwrap either raw JSON or Hub's Tardis `{code, msg, data}` envelope transparently.
    /// Tardis returns HTTP 200 even for business errors (`code = "401-..."`, `"403"`, `"404-..."`, etc.)
    /// with no `data` field, so we classify the envelope error code explicitly.
    fn unwrap_hub_json(bytes: &[u8]) -> Result<serde_json::Value, AuthBindingError> {
        let val: serde_json::Value = serde_json::from_slice(bytes)
            .map_err(|e| AuthBindingError::BackendUnavailable(format!("invalid Hub JSON: {e}")))?;
        if let Some(code) = val.get("code").and_then(|c| c.as_str()) {
            if !code.starts_with('2') && code != "0" {
                let msg = val
                    .get("msg")
                    .and_then(|m| m.as_str())
                    .unwrap_or("hub error")
                    .to_string();
                if code.starts_with("401") {
                    return Err(AuthBindingError::Unauthorized(msg));
                }
                if code.starts_with("403") {
                    return Err(AuthBindingError::Forbidden(msg));
                }
                if code.starts_with("404") {
                    return Err(AuthBindingError::NotFound(msg));
                }
                return Err(AuthBindingError::BackendUnavailable(format!(
                    "hub envelope error {code}: {msg}"
                )));
            }
            if let Some(data) = val.get("data") {
                return Ok(data.clone());
            }
        }
        Ok(val)
    }

    async fn fetch_api_key_from_hub(
        &self,
        api_key: &str,
        asset_id: &str,
        requested_version: Option<&str>,
    ) -> Result<ApiKeyAuthRecord, AuthBindingError> {
        let url = format!("{}/cc/gateway/hai/api-key", self.base_url());
        let mut req = self
            .http
            .get(&url)
            .header("Hai-Api-Key", api_key)
            .header("Hai-Asset-Id", asset_id)
            .query(&[("asset_id", asset_id)]);
        if let Some(v) = requested_version {
            req = req.header("Hai-Asset-Version", v).query(&[("version", v)]);
        }
        if !self.cfg.service_token.is_empty() {
            req = req.bearer_auth(&self.cfg.service_token);
        }

        let resp = req
            .send()
            .await
            .map_err(|e| AuthBindingError::BackendUnavailable(format!("Hub api-key call failed: {e}")))?;

        let status = resp.status().as_u16();
        let body = resp.bytes().await.unwrap_or_default();
        match status {
            200..=299 => {
                let val = Self::unwrap_hub_json(&body)?;
                serde_json::from_value::<ApiKeyAuthRecord>(val)
                    .map_err(|e| AuthBindingError::BackendUnavailable(format!("invalid api-key json: {e}")))
            }
            401 => Err(AuthBindingError::Unauthorized("invalid API key".into())),
            403 => Err(AuthBindingError::Forbidden("API key forbidden for asset".into())),
            404 => Err(AuthBindingError::NotFound(format!("asset `{asset_id}` not found"))),
            _ => Err(AuthBindingError::BackendUnavailable(format!(
                "Hub api-key returned HTTP {status}"
            ))),
        }
    }

    async fn fetch_binding_v2_from_hub(
        &self,
        api_key: &str,
        asset_id: &str,
        requested_version: Option<&str>,
    ) -> Result<ModelAssetBindingV2, AuthBindingError> {
        let url = format!("{}/cc/gateway/hai/v2/model-bindings/{asset_id}", self.base_url());
        let mut req = self.http.get(&url).header("Hai-Api-Key", api_key);
        if let Some(v) = requested_version {
            req = req.header("Hai-Asset-Version", v).query(&[("version", v)]);
        }
        if !self.cfg.service_token.is_empty() {
            req = req.bearer_auth(&self.cfg.service_token);
        }

        let resp = req.send().await.map_err(|e| {
            AuthBindingError::BackendUnavailable(format!("Hub v2 model-bindings call failed: {e}"))
        })?;
        let status = resp.status().as_u16();
        let body = resp.bytes().await.unwrap_or_default();

        if status == 404 && self.cfg.legacy_asset_fallback {
            return self
                .fetch_legacy_asset_as_binding_v2(api_key, asset_id, requested_version)
                .await;
        }

        match status {
            200..=299 => {
                let val = Self::unwrap_hub_json(&body)?;
                serde_json::from_value::<ModelAssetBindingV2>(val).map_err(|e| {
                    AuthBindingError::BackendUnavailable(format!("invalid ModelAssetBindingV2: {e}"))
                })
            }
            401 => Err(AuthBindingError::Unauthorized("Hub rejected API key".into())),
            403 => Err(AuthBindingError::Forbidden("Hub denied binding access".into())),
            404 => Err(AuthBindingError::NotFound(format!(
                "model binding for `{asset_id}` not found"
            ))),
            _ => Err(AuthBindingError::BackendUnavailable(format!(
                "Hub v2 model-bindings returned HTTP {status}"
            ))),
        }
    }

    /// Optional local compatibility adapter for unmodified legacy Hub (`/cc/gateway/hai/assets/:id`).
    /// Converts legacy single-model `AssetRecord` response into `ModelAssetBindingV2` in memory
    /// and caches strictly under `hai:model_binding:v2:*` (NEVER touches `hai:asset:*`).
    async fn fetch_legacy_asset_as_binding_v2(
        &self,
        api_key: &str,
        asset_id: &str,
        requested_version: Option<&str>,
    ) -> Result<ModelAssetBindingV2, AuthBindingError> {
        #[derive(Deserialize)]
        struct LegacyAsset {
            asset_id: String,
            #[serde(default)]
            resolved_asset_version: Option<String>,
            #[serde(default)]
            own_paths: String,
            asset_type: String,
            asset_status: String,
            #[serde(default)]
            runtime_endpoint: Option<String>,
            #[serde(default)]
            runtime_model_id: Option<String>,
            #[serde(default)]
            runtime_protocol: Option<String>,
            #[serde(default)]
            runtime_endpoint_method: Vec<String>,
            #[serde(default)]
            max_concurrent: Option<u32>,
            #[serde(default)]
            timeout_sec: Option<u64>,
            #[serde(default)]
            qps_limit: Option<u32>,
            #[serde(default)]
            asset_secret_params: Vec<SecretParam>,
            #[serde(default)]
            allowed_output_targets: Vec<String>,
        }

        let url = format!("{}/cc/gateway/hai/assets/{asset_id}", self.base_url());
        let mut req = self.http.get(&url).header("Hai-Api-Key", api_key);
        if let Some(v) = requested_version {
            req = req.header("Hai-Asset-Version", v);
        }
        let resp = req.send().await.map_err(|e| {
            AuthBindingError::BackendUnavailable(format!("legacy Hub asset lookup failed: {e}"))
        })?;
        let status = resp.status().as_u16();
        let body = resp.bytes().await.unwrap_or_default();
        if !(200..=299).contains(&status) {
            return Err(AuthBindingError::BackendUnavailable(format!(
                "legacy Hub asset returned HTTP {status}"
            )));
        }
        let val = Self::unwrap_hub_json(&body)?;
        let legacy: LegacyAsset = serde_json::from_value(val).map_err(|e| {
            AuthBindingError::BackendUnavailable(format!("invalid legacy asset json: {e}"))
        })?;

        let protocol = legacy
            .runtime_protocol
            .as_deref()
            .and_then(LlmProtocol::parse_lenient)
            .unwrap_or(LlmProtocol::OpenAiChatCompletions);
        let upstream_model = legacy
            .runtime_model_id
            .clone()
            .unwrap_or_else(|| legacy.asset_id.clone());
        let endpoint = legacy.runtime_endpoint.ok_or_else(|| {
            AuthBindingError::BackendUnavailable("legacy asset missing runtime_endpoint".into())
        })?;

        let mut cap = ModelCapabilityDescriptor::default_openai_chat(&upstream_model);
        cap.native_protocols = vec![protocol];

        Ok(ModelAssetBindingV2 {
            schema_version: 2,
            asset_id: legacy.asset_id,
            resolved_asset_version: legacy
                .resolved_asset_version
                .unwrap_or_else(|| "legacy-default".into()),
            own_paths: legacy.own_paths,
            asset_type: legacy.asset_type,
            asset_status: legacy.asset_status,
            asset_mode: "runtime".into(),
            asset_limits: AssetLimits {
                max_concurrent: legacy.max_concurrent,
                qps_limit: legacy.qps_limit,
                timeout_sec: legacy.timeout_sec,
                pool_id: None,
                pool_max_concurrent: None,
            },
            routing_policy: RoutingPolicy::default(),
            allowed_output_targets: legacy.allowed_output_targets,
            audit_policy: AuditPolicy::default(),
            members: vec![BindingMember {
                member_id: "legacy_single_0".into(),
                config_order: 0,
                compute_target_id: None,
                provider: "legacy".into(),
                protocol,
                upstream_model_id: upstream_model,
                runtime_endpoint: endpoint,
                runtime_endpoint_method: legacy.runtime_endpoint_method,
                runtime_hours: Vec::new(),
                secret_id: None,
                secret_params: legacy.asset_secret_params,
                capability: Some(cap),
                weight: 100,
                priority: 1,
                limits: MemberLimits {
                    max_concurrent: legacy.max_concurrent,
                    qps_limit: legacy.qps_limit,
                    timeout_sec: legacy.timeout_sec,
                },
            }],
        })
    }

    async fn redis_get_json<T: serde::de::DeserializeOwned>(&self, key: &str) -> Option<T> {
        let mut conn = self.redis.clone()?;
        let raw: Option<String> = conn.get(key).await.ok()?;
        raw.and_then(|s| serde_json::from_str(&s).ok())
    }

    async fn redis_set_json<T: serde::Serialize>(&self, key: &str, val: &T, ttl_secs: u64) {
        let Some(mut conn) = self.redis.clone() else {
            return;
        };
        if let Ok(s) = serde_json::to_string(val) {
            let res: Result<(), _> = conn.set_ex(key, s, ttl_secs.max(1)).await;
            if let Err(err) = res {
                warn!(key, error = %err, "failed to cache v2 record in Redis");
            }
        }
    }
}

impl AuthAndBindingProvider for HubClient {
    async fn verify_api_key(
        &self,
        api_key: &str,
        asset_id: &str,
        requested_version: Option<&str>,
    ) -> Result<ApiKeyAuthRecord, AuthBindingError> {
        let cache_key = api_key_cache_key(api_key, asset_id, requested_version);
        if let Some(rec) = self.redis_get_json::<ApiKeyAuthRecord>(&cache_key).await {
            return Ok(rec);
        }
        let rec = self
            .fetch_api_key_from_hub(api_key, asset_id, requested_version)
            .await?;
        let remaining_secs = (rec.expired_at - Utc::now()).num_seconds().clamp(1, 60) as u64;
        self.redis_set_json(&cache_key, &rec, remaining_secs).await;
        Ok(rec)
    }

    async fn resolve_binding_v2(
        &self,
        api_key: &str,
        auth: &ApiKeyAuthRecord,
        asset_id: &str,
        requested_version: Option<&str>,
    ) -> Result<ModelAssetBindingV2, AuthBindingError> {
        // 1. Check isolated v2 Redis keys (NEVER touches legacy `hai:asset:*`).
        let version_hint = if let Some(v) = requested_version {
            Some(v.to_string())
        } else {
            let ptr_key = model_binding_ptr_v2_key(asset_id, &auth.subject_key());
            self.redis_get_json::<VersionPointer>(&ptr_key)
                .await
                .map(|p| p.resolved_asset_version)
        };

        if let Some(ver) = &version_hint {
            let bind_key = model_binding_v2_key(asset_id, ver);
            if let Some(binding) = self.redis_get_json::<ModelAssetBindingV2>(&bind_key).await {
                return Ok(binding);
            }
        }

        // 2. Cache miss -> fetch immutable binding v2 from Hub.
        let binding = self
            .fetch_binding_v2_from_hub(api_key, asset_id, requested_version)
            .await?;

        let bind_key = model_binding_v2_key(asset_id, &binding.resolved_asset_version);
        self.redis_set_json(&bind_key, &binding, self.binding_ttl_secs)
            .await;

        if requested_version.is_none() {
            let ptr_key = model_binding_ptr_v2_key(asset_id, &auth.subject_key());
            let ptr = VersionPointer {
                resolved_asset_version: binding.resolved_asset_version.clone(),
            };
            self.redis_set_json(&ptr_key, &ptr, self.binding_ttl_secs)
                .await;
        }

        Ok(binding)
    }

    async fn revalidate_after_dequeue(
        &self,
        api_key: &str,
        asset_id: &str,
        resolved_asset_version: &str,
    ) -> Result<ApiKeyAuthRecord, AuthBindingError> {
        // Always revalidate against Hub / fresh cache for the exact originally-bound version.
        let rec = self
            .verify_api_key(api_key, asset_id, Some(resolved_asset_version))
            .await?;
        if rec.is_expired(Utc::now()) {
            return Err(AuthBindingError::Forbidden(
                "API key expired while request was queued".into(),
            ));
        }
        if !rec.authorizes_asset(asset_id) {
            return Err(AuthBindingError::Forbidden(
                "API key revoked while request was queued".into(),
            ));
        }
        Ok(rec)
    }

    async fn list_models(
        &self,
        api_key: &str,
        client_ip: &str,
        client_mac: Option<&str>,
    ) -> Result<serde_json::Value, AuthBindingError> {
        let url = format!("{}/cc/gateway/hai/models", self.base_url());
        let mut req = self
            .http
            .get(&url)
            .header("Hai-Api-Key", api_key)
            .header("X-Hai-Client-Ip", client_ip);
        if let Some(mac) = client_mac {
            req = req.header("Hai-Mac-Addr", mac);
        }
        let resp = req.send().await.map_err(|e| {
            AuthBindingError::BackendUnavailable(format!("Hub model catalog call failed: {e}"))
        })?;
        let status = resp.status().as_u16();
        let body = resp.bytes().await.unwrap_or_default();
        match status {
            200..=299 => Self::unwrap_hub_json(&body),
            401 => Err(AuthBindingError::Unauthorized("unauthorized for model catalog".into())),
            403 => Err(AuthBindingError::Forbidden("forbidden for model catalog".into())),
            _ => Err(AuthBindingError::BackendUnavailable(format!(
                "Hub model catalog returned HTTP {status}"
            ))),
        }
    }
}

impl CredentialOrigin for HubClient {
    async fn fetch_credential(
        &self,
        publisher_own_paths: &str,
        asset_id: &str,
        asset_version: &str,
        secret_id: &str,
    ) -> Result<CredentialEnvelope, CredentialError> {
        let url = format!(
            "{}/internal/gateway/hai/v1/credentials/{secret_id}",
            self.base_url()
        );
        let mut req = self
            .http
            .get(&url)
            .header("X-Hai-Publisher-Own-Paths", publisher_own_paths)
            .header("X-Hai-Asset-Id", asset_id)
            .header("X-Hai-Asset-Version", asset_version);
        if !self.cfg.service_token.is_empty() {
            req = req.bearer_auth(&self.cfg.service_token);
        }

        let resp = req.send().await.map_err(|e| {
            CredentialError::OriginUnavailable(format!("Hub credential origin request failed: {e}"))
        })?;
        let status = resp.status().as_u16();
        let body = resp.bytes().await.unwrap_or_default();

        match status {
            200..=299 => match Self::unwrap_hub_json(&body) {
                Ok(val) => serde_json::from_value::<CredentialEnvelope>(val).map_err(|e| {
                    CredentialError::OriginUnavailable(format!(
                        "invalid credential envelope json: {e}"
                    ))
                }),
                Err(AuthBindingError::NotFound(_)) => Ok(CredentialEnvelope {
                    secret_id: secret_id.to_string(),
                    secret_version: 1,
                    status: CredentialStatus::Revoked,
                    values: HashMap::new(),
                }),
                Err(err) => Err(CredentialError::OriginUnavailable(err.to_string())),
            },
            404 | 410 => Ok(CredentialEnvelope {
                secret_id: secret_id.to_string(),
                secret_version: 1,
                status: CredentialStatus::Revoked,
                values: HashMap::new(),
            }),
            _ => Err(CredentialError::OriginUnavailable(format!(
                "Hub credential origin returned HTTP {status}"
            ))),
        }
    }
}
