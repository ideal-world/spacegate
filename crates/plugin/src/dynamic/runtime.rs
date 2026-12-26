//! Runtime execution bridge, optional concurrency/timeout/circuit-breaker guards, and
//! HTTP <-> ABI v1 payload translation for native dynamic plugins.
//!
//! This module contains no `unsafe` code; all FFI boundary calls delegate to [`super::ffi`].

use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use http_body_util::BodyExt;
use hyper::body::{Body, Bytes};
use hyper::header::{HeaderName, HeaderValue};
use hyper::{Request, Response, StatusCode, Uri};
use spacegate_kernel::extension::{GatewayName, PeerAddr, RouteName};
use spacegate_kernel::helper_layers::function::Inner;
use spacegate_kernel::{BoxError, SgBody, SgResponseExt};
use spacegate_model::PluginConfig;
use spacegate_plugin_abi::{
    AbiHeaderOp, AbiPluginConfig, AbiRequestAction, AbiRequestMeta, AbiResponseAction, AbiResponseMeta, AbiTelemetryField, SG_CAP_REQUEST_BODY, SG_CAP_RESPONSE_BODY,
};
use tokio::sync::Semaphore;

use super::ffi::{AbiInstanceHandle, LoadedAbiLibrary, ReqCtxGuard, ValidatedPluginDescriptor};
use super::types::DylibLoadOptions;
use crate::layer::InnerBoxPf;
use crate::PluginDefinitionObject;

const PLUGIN_ERROR_HEADER: &str = "X-Plugin-Error";

#[derive(Debug, Default)]
struct CircuitBreakerState {
    consecutive_severe_failures: u32,
    open_until: Option<Instant>,
}

pub(super) struct RuntimeGuards {
    semaphore: Option<Arc<Semaphore>>,
    breaker: Mutex<CircuitBreakerState>,
    threshold: u32,
    cooldown: Duration,
}

impl RuntimeGuards {
    pub(super) fn new(options: &DylibLoadOptions) -> Self {
        Self {
            semaphore: options.max_concurrent_calls.map(|n| Arc::new(Semaphore::new(n.max(1)))),
            breaker: Mutex::new(CircuitBreakerState::default()),
            threshold: options.circuit_breaker_threshold,
            cooldown: options.circuit_breaker_cooldown,
        }
    }

    pub(super) fn check_circuit(&self) -> Result<(), Duration> {
        if self.threshold == 0 {
            return Ok(());
        }
        let Ok(state) = self.breaker.lock() else {
            return Ok(());
        };
        if let Some(until) = state.open_until {
            let now = Instant::now();
            if now < until {
                return Err(until.saturating_duration_since(now));
            }
        }
        Ok(())
    }

    pub(super) fn record_success(&self) {
        if self.threshold == 0 {
            return;
        }
        if let Ok(mut state) = self.breaker.lock() {
            state.consecutive_severe_failures = 0;
            state.open_until = None;
        }
    }

    /// Only severe faults (panics and timeouts) contribute to circuit breaking.
    pub(super) fn record_severe_failure(&self, code: &str, reason: &str) {
        if self.threshold == 0 {
            return;
        }
        if let Ok(mut state) = self.breaker.lock() {
            state.consecutive_severe_failures = state.consecutive_severe_failures.saturating_add(1);
            if state.consecutive_severe_failures >= self.threshold {
                state.open_until = Some(Instant::now() + self.cooldown);
                tracing::error!(
                    plugin = %code,
                    consecutive_severe_failures = state.consecutive_severe_failures,
                    cooldown_ms = self.cooldown.as_millis() as u64,
                    reason = %reason,
                    "dynamic plugin circuit breaker opened"
                );
            }
        }
    }
}

pub(super) enum FfiCallFailure {
    CircuitOpen(Duration),
    Overloaded,
    TimedOut(Duration),
    Panicked(String),
    RuntimeError(String),
}

pub(super) fn build_plugin_definition(desc: ValidatedPluginDescriptor, lib: Arc<LoadedAbiLibrary>, options: DylibLoadOptions) -> PluginDefinitionObject {
    #[allow(unused_mut)]
    let mut meta = desc.meta.clone();
    #[cfg(feature = "schema")]
    if meta.title.is_none() {
        meta.title = desc.schema.as_ref().and_then(|root| root.schema.metadata.as_ref()).and_then(|metadata| metadata.title.clone()).map(std::borrow::Cow::Owned);
    }

    let code_for_def = desc.code.clone();
    let mono = desc.mono;
    #[cfg(feature = "schema")]
    let schema = desc.schema.clone();

    let constructor = move |config: PluginConfig| -> Result<InnerBoxPf, BoxError> {
        let abi_config = AbiPluginConfig {
            code: config.id.code.to_string(),
            instance_name: config.id.name.to_string(),
            display_name: config.display_name.clone(),
            spec: config.spec.clone(),
        };
        let config_bytes = serde_json::to_vec(&abi_config)?;
        let instance = desc.create_instance_handle(&lib, &config_bytes, &options)?;
        let desc_for_call = desc.clone();
        let options_for_call = options.clone();

        let function = move |req: Request<SgBody>, inner: Inner| -> BoxFuture<'static, Response<SgBody>> {
            let instance = instance.clone();
            let desc = desc_for_call.clone();
            let options = options_for_call.clone();
            Box::pin(async move { execute_abi_plugin_call(instance, desc, options, req, inner).await })
        };
        Ok(Box::new(function) as InnerBoxPf)
    };

    PluginDefinitionObject {
        mono,
        code: code_for_def.into(),
        meta,
        #[cfg(feature = "schema")]
        schema,
        make_pf: Box::new(constructor),
    }
}

async fn execute_abi_plugin_call(
    instance: Arc<AbiInstanceHandle>,
    desc: ValidatedPluginDescriptor,
    options: DylibLoadOptions,
    mut req: Request<SgBody>,
    inner: Inner,
) -> Response<SgBody> {
    if let Err(remaining) = instance.guards.check_circuit() {
        return dynamic_status_error_response(
            &desc.code,
            StatusCode::SERVICE_UNAVAILABLE,
            format!("dynamic plugin circuit breaker open (retry in {}ms)", remaining.as_millis()),
        );
    }

    let telemetry_ctx = req.extensions().get::<spacegate_kernel::observability::TelemetryContext>().cloned();
    let mut req_ctx_guard: Option<ReqCtxGuard> = None;

    if let Some(on_request) = desc.on_request {
        let req_body_bytes = if (desc.capabilities & SG_CAP_REQUEST_BODY) != 0 {
            match materialize_request_body(&mut req, options.max_body_bytes).await {
                Ok(bytes) => Some(bytes),
                Err(err) => {
                    tracing::error!(plugin = %desc.code, error = %err, "failed to materialize request body for dynamic plugin");
                    return match err {
                        BodyMaterializationError::LimitExceeded { .. } => dynamic_status_error_response(&desc.code, StatusCode::PAYLOAD_TOO_LARGE, err),
                        BodyMaterializationError::Read(_) => dynamic_internal_error_response(&desc.code, err),
                    };
                }
            }
        } else {
            None
        };

        let req_meta = build_request_meta(&req);
        let req_meta_json = match serde_json::to_vec(&req_meta) {
            Ok(bytes) => bytes,
            Err(err) => return dynamic_internal_error_response(&desc.code, format!("failed to serialize request meta: {err}")),
        };

        let instance_for_ffi = instance.clone();
        let destroy_req_ctx = desc.destroy_req_ctx;
        let max_action_json_bytes = options.max_action_json_bytes;
        let max_body_bytes = options.max_body_bytes;
        let max_error_bytes = options.max_error_bytes;

        let ffi_result = run_guarded_ffi(&instance, &options, move || {
            instance_for_ffi.invoke_on_request(
                on_request,
                destroy_req_ctx,
                &req_meta_json,
                req_body_bytes.as_deref(),
                max_action_json_bytes,
                max_body_bytes,
                max_error_bytes,
            )
        })
        .await;

        let (action, out_body_vec, ctx_guard) = match ffi_result {
            Ok(tuple) => tuple,
            Err(failure) => return handle_ffi_failure(&instance, &desc.code, "on_request", failure),
        };

        match action {
            AbiRequestAction::ShortCircuit { status, headers, telemetry } => {
                if let Some(limit) = options.max_headers_per_action {
                    if headers.len() > limit {
                        return dynamic_internal_error_response(&desc.code, format!("short-circuit header count {} exceeds configured limit {limit}", headers.len()));
                    }
                }
                if let Some(limit) = options.max_telemetry_fields {
                    if telemetry.len() > limit {
                        return dynamic_internal_error_response(&desc.code, format!("telemetry field count {} exceeds configured limit {limit}", telemetry.len()));
                    }
                }
                apply_telemetry(telemetry_ctx.as_ref(), &telemetry);
                drop(ctx_guard);
                instance.guards.record_success();
                return build_short_circuit_response(&desc.code, status, headers, out_body_vec.unwrap_or_default());
            }
            AbiRequestAction::Continue {
                uri,
                header_ops,
                replace_body,
                telemetry,
            } => {
                if let Some(limit) = options.max_headers_per_action {
                    if header_ops.len() > limit {
                        return dynamic_internal_error_response(&desc.code, format!("request header_ops count {} exceeds configured limit {limit}", header_ops.len()));
                    }
                }
                if let Some(limit) = options.max_telemetry_fields {
                    if telemetry.len() > limit {
                        return dynamic_internal_error_response(&desc.code, format!("telemetry field count {} exceeds configured limit {limit}", telemetry.len()));
                    }
                }
                apply_telemetry(telemetry_ctx.as_ref(), &telemetry);
                if let Some(uri_str) = uri {
                    match uri_str.parse::<Uri>() {
                        Ok(parsed) => *req.uri_mut() = parsed,
                        Err(err) => {
                            let msg = format!("invalid URI '{uri_str}': {err}");
                            tracing::error!(plugin = %desc.code, uri = %uri_str, error = %err, "dynamic plugin returned invalid URI");
                            return dynamic_internal_error_response(&desc.code, msg);
                        }
                    }
                }
                if let Err(err) = apply_header_ops(req.headers_mut(), &header_ops) {
                    tracing::error!(plugin = %desc.code, error = %err, "dynamic plugin returned invalid request header operation");
                    return dynamic_internal_error_response(&desc.code, err);
                }
                if replace_body {
                    *req.body_mut() = SgBody::full(out_body_vec.unwrap_or_default());
                }
                req_ctx_guard = Some(ctx_guard);
            }
        }
    }

    let mut resp = inner.call(req).await;

    if let Some(on_response) = desc.on_response {
        let resp_body_bytes = if (desc.capabilities & SG_CAP_RESPONSE_BODY) != 0 {
            match materialize_response_body(&mut resp, options.max_body_bytes).await {
                Ok(bytes) => Some(bytes),
                Err(err) => {
                    tracing::error!(plugin = %desc.code, error = %err, "failed to materialize response body for dynamic plugin");
                    return match err {
                        BodyMaterializationError::LimitExceeded { .. } => dynamic_status_error_response(&desc.code, StatusCode::BAD_GATEWAY, err),
                        BodyMaterializationError::Read(_) => dynamic_internal_error_response(&desc.code, err),
                    };
                }
            }
        } else {
            None
        };

        let resp_meta = build_response_meta(&resp);
        let resp_meta_json = match serde_json::to_vec(&resp_meta) {
            Ok(bytes) => bytes,
            Err(err) => return dynamic_internal_error_response(&desc.code, format!("failed to serialize response meta: {err}")),
        };

        let instance_for_ffi = instance.clone();
        let raw_ctx_addr = req_ctx_guard.as_mut().map(ReqCtxGuard::take_raw_addr).unwrap_or(0);
        // Keep `req_ctx_guard` dropped now that ownership of `raw_ctx_addr` is transferred to `on_response`.
        drop(req_ctx_guard);
        let max_action_json_bytes = options.max_action_json_bytes;
        let max_body_bytes = options.max_body_bytes;
        let max_error_bytes = options.max_error_bytes;

        let ffi_result = run_guarded_ffi(&instance, &options, move || {
            instance_for_ffi.invoke_on_response(
                on_response,
                raw_ctx_addr,
                &resp_meta_json,
                resp_body_bytes.as_deref(),
                max_action_json_bytes,
                max_body_bytes,
                max_error_bytes,
            )
        })
        .await;

        let (action, out_body_vec) = match ffi_result {
            Ok(tuple) => tuple,
            Err(failure) => return handle_ffi_failure(&instance, &desc.code, "on_response", failure),
        };

        let AbiResponseAction::Continue {
            status,
            header_ops,
            replace_body,
            telemetry,
        } = action;

        if let Some(limit) = options.max_headers_per_action {
            if header_ops.len() > limit {
                return dynamic_internal_error_response(&desc.code, format!("response header_ops count {} exceeds configured limit {limit}", header_ops.len()));
            }
        }
        if let Some(limit) = options.max_telemetry_fields {
            if telemetry.len() > limit {
                return dynamic_internal_error_response(&desc.code, format!("telemetry field count {} exceeds configured limit {limit}", telemetry.len()));
            }
        }

        apply_telemetry(telemetry_ctx.as_ref(), &telemetry);

        if let Some(code) = status {
            match StatusCode::from_u16(code) {
                Ok(parsed) => *resp.status_mut() = parsed,
                Err(err) => {
                    let msg = format!("invalid status code {code}: {err}");
                    tracing::error!(plugin = %desc.code, status = code, error = %err, "dynamic plugin returned invalid response status");
                    return dynamic_internal_error_response(&desc.code, msg);
                }
            }
        }
        if let Err(err) = apply_header_ops(resp.headers_mut(), &header_ops) {
            tracing::error!(plugin = %desc.code, error = %err, "dynamic plugin returned invalid response header operation");
            return dynamic_internal_error_response(&desc.code, err);
        }
        if replace_body {
            *resp.body_mut() = SgBody::full(out_body_vec.unwrap_or_default());
        }
    }

    instance.guards.record_success();
    resp
}

fn handle_ffi_failure(instance: &AbiInstanceHandle, code: &str, phase: &str, failure: FfiCallFailure) -> Response<SgBody> {
    match failure {
        FfiCallFailure::CircuitOpen(remaining) => dynamic_status_error_response(
            code,
            StatusCode::SERVICE_UNAVAILABLE,
            format!("{phase} skipped: circuit breaker open (retry in {}ms)", remaining.as_millis()),
        ),
        FfiCallFailure::Overloaded => {
            tracing::warn!(plugin = %code, phase, "dynamic plugin concurrency limit reached");
            dynamic_status_error_response(code, StatusCode::SERVICE_UNAVAILABLE, format!("{phase} rejected: dynamic plugin concurrency limit reached"))
        }
        FfiCallFailure::TimedOut(timeout) => {
            let msg = format!("{phase} timed out after {}ms", timeout.as_millis());
            tracing::error!(plugin = %code, phase, timeout_ms = timeout.as_millis() as u64, "dynamic plugin call timed out");
            instance.guards.record_severe_failure(code, &msg);
            dynamic_status_error_response(code, StatusCode::GATEWAY_TIMEOUT, msg)
        }
        FfiCallFailure::Panicked(err) => {
            tracing::error!(plugin = %code, phase, error = %err, "dynamic plugin panicked in {phase}");
            instance.guards.record_severe_failure(code, &err);
            dynamic_internal_error_response(code, err)
        }
        FfiCallFailure::RuntimeError(err) => {
            // Normal plugin business errors do NOT trip the circuit breaker.
            tracing::error!(plugin = %code, phase, error = %err, "dynamic plugin {phase} error");
            dynamic_internal_error_response(code, err)
        }
    }
}

async fn run_guarded_ffi<T, F>(instance: &AbiInstanceHandle, options: &DylibLoadOptions, f: F) -> Result<T, FfiCallFailure>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, FfiCallFailure> + Send + 'static,
{
    if let Err(remaining) = instance.guards.check_circuit() {
        return Err(FfiCallFailure::CircuitOpen(remaining));
    }

    let permit = if let Some(sem) = &instance.guards.semaphore {
        let permit_fut = sem.clone().acquire_owned();
        if let Some(timeout) = options.call_timeout {
            match tokio::time::timeout(timeout, permit_fut).await {
                Ok(Ok(permit)) => Some(permit),
                Ok(Err(_)) | Err(_) => return Err(FfiCallFailure::Overloaded),
            }
        } else {
            match permit_fut.await {
                Ok(permit) => Some(permit),
                Err(_) => return Err(FfiCallFailure::Overloaded),
            }
        }
    } else {
        None
    };

    if tokio::runtime::Handle::try_current().is_ok() {
        let join = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            f()
        });
        if let Some(timeout) = options.call_timeout {
            match tokio::time::timeout(timeout, join).await {
                Ok(Ok(res)) => res,
                Ok(Err(join_err)) => Err(FfiCallFailure::Panicked(format!("dynamic plugin worker panicked or was cancelled: {join_err}"))),
                Err(_) => Err(FfiCallFailure::TimedOut(timeout)),
            }
        } else {
            match join.await {
                Ok(res) => res,
                Err(join_err) => Err(FfiCallFailure::Panicked(format!("dynamic plugin worker panicked or was cancelled: {join_err}"))),
            }
        }
    } else {
        let _permit = permit;
        f()
    }
}

#[derive(Debug)]
enum BodyMaterializationError {
    LimitExceeded { observed: usize, limit: usize },
    Read(String),
}

impl fmt::Display for BodyMaterializationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::LimitExceeded { observed, limit } => write!(f, "body size {observed} exceeds configured limit {limit}"),
            Self::Read(err) => write!(f, "failed to read body: {err}"),
        }
    }
}

async fn collect_body_bounded(mut body: SgBody, max_body_bytes: Option<usize>) -> Result<Bytes, BodyMaterializationError> {
    if let Some(limit) = max_body_bytes {
        let lower = body.size_hint().lower();
        if lower > limit as u64 {
            return Err(BodyMaterializationError::LimitExceeded {
                observed: usize::try_from(lower).unwrap_or(usize::MAX),
                limit,
            });
        }
    }

    let mut bytes = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|err| BodyMaterializationError::Read(err.to_string()))?;
        let Some(data) = frame.data_ref() else {
            continue;
        };
        let observed = bytes.len().saturating_add(data.len());
        if let Some(limit) = max_body_bytes {
            if observed > limit {
                return Err(BodyMaterializationError::LimitExceeded { observed, limit });
            }
        }
        bytes.extend_from_slice(data);
    }
    Ok(Bytes::from(bytes))
}

async fn materialize_request_body(req: &mut Request<SgBody>, max_body_bytes: Option<usize>) -> Result<Bytes, BodyMaterializationError> {
    let body = std::mem::take(req.body_mut());
    let bytes = collect_body_bounded(body, max_body_bytes).await?;
    *req.body_mut() = SgBody::full(bytes.clone());
    Ok(bytes)
}

async fn materialize_response_body(resp: &mut Response<SgBody>, max_body_bytes: Option<usize>) -> Result<Bytes, BodyMaterializationError> {
    let body = std::mem::take(resp.body_mut());
    let bytes = collect_body_bounded(body, max_body_bytes).await?;
    *resp.body_mut() = SgBody::full(bytes.clone());
    Ok(bytes)
}

fn build_request_meta(req: &Request<SgBody>) -> AbiRequestMeta {
    let headers = req.headers().iter().map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned())).collect();
    let gateway_name = req.extensions().get::<GatewayName>().map(|g| g.0.to_string());
    let route_name = req.extensions().get::<RouteName>().map(|r| r.0.to_string());
    let peer_addr = req.extensions().get::<PeerAddr>().map(|p| p.0.to_string());
    let request_id = req.headers().get("x-request-id").and_then(|v| v.to_str().ok()).map(ToString::to_string);

    AbiRequestMeta {
        method: req.method().as_str().to_string(),
        uri: req.uri().to_string(),
        headers,
        gateway_name,
        route_name,
        peer_addr,
        request_id,
    }
}

fn build_response_meta(resp: &Response<SgBody>) -> AbiResponseMeta {
    let headers = resp.headers().iter().map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned())).collect();
    AbiResponseMeta {
        status: resp.status().as_u16(),
        headers,
    }
}

fn apply_header_ops(headers: &mut hyper::HeaderMap, ops: &[AbiHeaderOp]) -> Result<(), String> {
    for op in ops {
        match op {
            AbiHeaderOp::Set { name, value } => {
                let name = HeaderName::from_bytes(name.as_bytes()).map_err(|err| format!("invalid header name '{name}': {err}"))?;
                let value = HeaderValue::from_str(value).map_err(|err| format!("invalid header value for '{name}': {err}"))?;
                headers.insert(name, value);
            }
            AbiHeaderOp::Append { name, value } => {
                let name = HeaderName::from_bytes(name.as_bytes()).map_err(|err| format!("invalid header name '{name}': {err}"))?;
                let value = HeaderValue::from_str(value).map_err(|err| format!("invalid header value for '{name}': {err}"))?;
                headers.append(name, value);
            }
            AbiHeaderOp::Remove { name } => {
                let name = HeaderName::from_bytes(name.as_bytes()).map_err(|err| format!("invalid header name '{name}': {err}"))?;
                headers.remove(name);
            }
        }
    }
    Ok(())
}

fn apply_telemetry(ctx: Option<&spacegate_kernel::observability::TelemetryContext>, fields: &[AbiTelemetryField]) {
    let Some(context) = ctx else {
        return;
    };
    for field in fields {
        let res = match &field.namespace {
            Some(ns) => context.insert_namespaced(ns, &field.key, &field.value),
            None => context.insert_checked(field.key.clone(), &field.value),
        };
        if let Err(err) = res {
            tracing::warn!(key = %field.key, error = ?err, "dynamic plugin telemetry field rejected");
        }
    }
}

fn build_short_circuit_response(code: &str, status: u16, headers: Vec<(String, String)>, body: Vec<u8>) -> Response<SgBody> {
    let status_code = match StatusCode::from_u16(status) {
        Ok(s) => s,
        Err(err) => return dynamic_internal_error_response(code, format!("invalid short-circuit status code {status}: {err}")),
    };
    let mut resp = Response::new(SgBody::full(body));
    *resp.status_mut() = status_code;
    for (name, value) in headers {
        match (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(&value)) {
            (Ok(h_name), Ok(h_val)) => {
                resp.headers_mut().append(h_name, h_val);
            }
            (Err(err), _) => {
                tracing::warn!(plugin = %code, header = %name, error = %err, "ignoring invalid short-circuit response header name");
            }
            (_, Err(err)) => {
                tracing::warn!(plugin = %code, header = %name, error = %err, "ignoring invalid short-circuit response header value");
            }
        }
    }
    resp
}

fn dynamic_internal_error_response(code: &str, err: impl fmt::Display) -> Response<SgBody> {
    dynamic_status_error_response(code, StatusCode::INTERNAL_SERVER_ERROR, err)
}

fn dynamic_status_error_response(code: &str, status: StatusCode, err: impl fmt::Display) -> Response<SgBody> {
    let mut resp = Response::with_code_message(status, format!("[Sg.Plugin.{code}] {err}"));
    if let Ok(header_val) = HeaderValue::from_str(code) {
        resp.headers_mut().insert(PLUGIN_ERROR_HEADER, header_val);
    }
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::convert::Infallible;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::task::{Context, Poll};

    use hyper::body::{Body, Frame, SizeHint};

    struct CountingBody {
        chunks: Vec<hyper::body::Bytes>,
        index: usize,
        infinite: bool,
        polls: Arc<AtomicUsize>,
        lower: u64,
    }

    impl Body for CountingBody {
        type Data = hyper::body::Bytes;
        type Error = Infallible;

        fn poll_frame(mut self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
            self.polls.fetch_add(1, Ordering::SeqCst);
            if let Some(chunk) = self.chunks.get(self.index).cloned() {
                self.index += 1;
                return Poll::Ready(Some(Ok(Frame::data(chunk))));
            }
            if self.infinite {
                return Poll::Ready(Some(Ok(Frame::data(hyper::body::Bytes::from_static(b"x")))));
            }
            Poll::Ready(None)
        }

        fn size_hint(&self) -> SizeHint {
            let mut hint = SizeHint::new();
            hint.set_lower(self.lower);
            hint
        }
    }

    #[tokio::test]
    async fn bounded_body_collection_stops_polling_after_limit() {
        let polls = Arc::new(AtomicUsize::new(0));
        let body = CountingBody {
            chunks: vec![hyper::body::Bytes::from(vec![b'x'; 64])],
            index: 0,
            infinite: true,
            polls: polls.clone(),
            lower: 0,
        };

        let result = collect_body_bounded(SgBody::new(body), Some(64)).await;

        assert!(matches!(result, Err(BodyMaterializationError::LimitExceeded { limit: 64, .. })));
        assert_eq!(polls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn bounded_body_collection_preserves_exact_boundary() {
        let expected = hyper::body::Bytes::from(vec![b'x'; 64]);
        let body = CountingBody {
            chunks: vec![expected.clone()],
            index: 0,
            infinite: false,
            polls: Arc::new(AtomicUsize::new(0)),
            lower: 0,
        };

        let result = collect_body_bounded(SgBody::new(body), Some(64)).await.expect("body at the limit should succeed");

        assert_eq!(result, expected);
    }

    #[tokio::test]
    async fn bounded_body_collection_rejects_size_hint_without_polling() {
        let polls = Arc::new(AtomicUsize::new(0));
        let body = CountingBody {
            chunks: vec![],
            index: 0,
            infinite: true,
            polls: polls.clone(),
            lower: 65,
        };

        let result = collect_body_bounded(SgBody::new(body), Some(64)).await;

        assert!(matches!(result, Err(BodyMaterializationError::LimitExceeded { limit: 64, .. })));
        assert_eq!(polls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn default_options_disable_aggressive_limits_and_opt_in_breaker_works() {
        let defaults = DylibLoadOptions::default();
        assert!(defaults.max_file_bytes.is_none());
        assert!(defaults.max_body_bytes.is_none());
        assert!(defaults.call_timeout.is_none());
        assert!(defaults.max_concurrent_calls.is_none());
        assert_eq!(defaults.circuit_breaker_threshold, 0);

        let opts = DylibLoadOptions {
            circuit_breaker_threshold: 2,
            circuit_breaker_cooldown: Duration::from_secs(60),
            ..Default::default()
        };
        let guards = RuntimeGuards::new(&opts);
        assert!(guards.check_circuit().is_ok());
        guards.record_severe_failure("demo", "panic1");
        assert!(guards.check_circuit().is_ok());
        guards.record_severe_failure("demo", "panic2");
        assert!(guards.check_circuit().is_err());
        guards.record_success();
        assert!(guards.check_circuit().is_ok());
    }
}
