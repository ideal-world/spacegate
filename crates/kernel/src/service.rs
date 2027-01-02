use std::{
    convert::Infallible,
    future::Future,
    net::SocketAddr,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use futures_util::future::BoxFuture;
use hyper::{
    body::{Body, Bytes, Frame, Incoming},
    Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use opentelemetry::trace::TraceContextExt;
use tokio::net::TcpStream;
use tokio_rustls::rustls;
use tokio_util::sync::CancellationToken;
use tracing::Instrument;
use tracing_opentelemetry::OpenTelemetrySpanExt;

use crate::{
    extension::{BackendHost, EnterTime, PeerAddr, Reflect, RouteName},
    observability::{
        access_log_fields, active_traceparent, client_ip, content_length, header_value, http_protocol_version, inject_traceparent, record_http_server_active_request,
        record_http_server_metrics_with_labels, telemetry_json, AccessLogContext, HttpMetricLabels, TelemetryContext,
    },
    utils::{canonical_request_id, X_REQUEST_ID_HEADER_NAME},
    ArcHyperService, BoxResult, SgBody,
};

/// 在响应 body 完成或客户端断开时输出 access log 的收尾状态。
struct AccessLogFinalizer {
    finalized: bool,
    enter_time: EnterTime,
    span: tracing::Span,
    telemetry_context: TelemetryContext,
    gateway: String,
    method: String,
    path: String,
    host: String,
    client_ip: String,
    x_forwarded_for: String,
    user_agent: String,
    authority: String,
    downstream_remote_address: String,
    route_name: String,
    upstream_host: String,
    protocol_version: String,
    status: StatusCode,
    request_id: String,
    peer_addr: String,
    request_body_size: Option<u64>,
    response_body_size: Option<u64>,
    active_request_labels: HttpMetricLabels,
}

impl AccessLogFinalizer {
    /// 只执行一次日志、指标和活动请求收尾，保证 EOF 与 Drop 不会重复记录。
    fn finish(&mut self) {
        if self.finalized {
            return;
        }
        self.finalized = true;
        let latency = self.enter_time.elapsed();
        self.span.record("http.status_code", self.status.as_u16());
        self.span.record("duration_ms", latency.as_millis() as u64);
        let span_context = self.span.context();
        let span = span_context.span();
        let otel_span_context = span.span_context();
        let trace_id = otel_span_context.is_valid().then(|| otel_span_context.trace_id().to_string()).unwrap_or_default();
        record_http_server_metrics_with_labels(
            HttpMetricLabels {
                gateway: self.gateway.clone(),
                method: self.method.clone(),
                status_code: self.status.as_u16().to_string(),
                protocol_name: "http".to_string(),
                protocol_version: self.protocol_version.clone(),
                request_body_size: self.request_body_size,
                response_body_size: self.response_body_size,
            },
            latency,
            self.status.is_server_error() || self.status.is_client_error(),
        );
        let access_log = access_log_fields(
            self.gateway.clone(),
            self.method.clone(),
            self.path.clone(),
            self.host.clone(),
            self.client_ip.clone(),
            self.x_forwarded_for.clone(),
            self.user_agent.clone(),
            self.authority.clone(),
            self.downstream_remote_address.clone(),
            self.route_name.clone(),
            self.upstream_host.clone(),
            trace_id,
            self.protocol_version.clone(),
            self.status,
            self.request_id.clone(),
            self.peer_addr.clone(),
            latency,
            self.request_body_size,
            self.response_body_size,
            self.telemetry_context.snapshot(),
        );
        let telemetry = telemetry_json(&access_log.telemetry);
        tracing::info!(
            event = "http_access",
            gateway = %access_log.gateway,
            method = %access_log.method,
            path = %access_log.path,
            host = %access_log.host,
            authority = %access_log.authority,
            client_ip = %access_log.client_ip,
            x_forwarded_for = %access_log.x_forwarded_for,
            user_agent = %access_log.user_agent,
            downstream_remote_address = %access_log.downstream_remote_address,
            route_name = %access_log.route_name,
            upstream_host = %access_log.upstream_host,
            trace_id = %access_log.trace_id,
            protocol_name = %access_log.protocol_name,
            protocol_version = %access_log.protocol_version,
            status_code = access_log.status_code,
            request_id = %access_log.request_id,
            peer_addr = %access_log.peer_addr,
            duration_ms = access_log.duration_ms,
            bytes_received = ?access_log.request_body_size,
            bytes_sent = ?access_log.response_body_size,
            request_body_size = ?access_log.request_body_size,
            response_body_size = ?access_log.response_body_size,
            telemetry = %telemetry,
            "http access log"
        );
        record_http_server_active_request(self.active_request_labels.clone(), -1);
    }
}

/// 保持响应数据原样透传，并将 access-log 收尾推迟到 body 生命周期结束。
struct AccessLogBody {
    inner: Option<SgBody>,
    finalizer: AccessLogFinalizer,
}

impl Body for AccessLogBody {
    type Data = Bytes;
    type Error = crate::BoxError;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let this = self.as_mut().get_mut();
        let poll = match this.inner.as_mut() {
            Some(inner) => Pin::new(inner).poll_frame(cx),
            None => Poll::Ready(None),
        };
        if matches!(poll, Poll::Ready(None) | Poll::Ready(Some(Err(_)))) {
            let (inner, finalizer) = (&mut this.inner, &mut this.finalizer);
            drop_inner_then_finalize(inner, || finalizer.finish());
        }
        poll
    }

    fn is_end_stream(&self) -> bool {
        self.inner.as_ref().map(SgBody::is_end_stream).unwrap_or(true)
    }

    fn size_hint(&self) -> hyper::body::SizeHint {
        self.inner.as_ref().map(SgBody::size_hint).unwrap_or_else(|| {
            let mut hint = hyper::body::SizeHint::new();
            hint.set_exact(0);
            hint
        })
    }
}

impl Drop for AccessLogBody {
    fn drop(&mut self) {
        // Inner observers write their final telemetry from Drop. Drop the body
        // before taking the access-log snapshot so cancellation keeps those fields.
        let (inner, finalizer) = (&mut self.inner, &mut self.finalizer);
        drop_inner_then_finalize(inner, || finalizer.finish());
    }
}

fn drop_inner_then_finalize<T>(inner: &mut Option<T>, finalize: impl FnOnce()) {
    drop(inner.take());
    finalize();
}

/// 响应头产生前也持有收尾器；取消时先丢弃插件 Future，再读取最终 telemetry。
struct AccessLogFuture {
    inner: Option<BoxFuture<'static, Result<Response<SgBody>, Infallible>>>,
    finalizer: Option<AccessLogFinalizer>,
    context: AccessLogContext,
}

impl Future for AccessLogFuture {
    type Output = Result<Response<SgBody>, Infallible>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let this = self.as_mut().get_mut();
        let mut resp = match this.inner.as_mut().expect("request future polled after completion").as_mut().poll(cx) {
            Poll::Pending => return Poll::Pending,
            Poll::Ready(result) => result.expect("infallible"),
        };
        drop(this.inner.take());
        let mut finalizer = this.finalizer.take().expect("request finalizer");
        let status = resp.status();
        if status.is_server_error() {
            tracing::warn!(status = ?status, headers = ?resp.headers(), "server error response");
        } else if status.is_client_error() {
            tracing::debug!(status = ?status, headers = ?resp.headers(), "client error response");
        } else if status.is_success() {
            tracing::trace!(status = ?status, headers = ?resp.headers(), "success response");
        }
        finalizer.status = status;
        finalizer.response_body_size = content_length(resp.headers());
        let response_request_id = resp.headers().get(X_REQUEST_ID_HEADER_NAME).and_then(|value| value.to_str().ok()).map(str::to_owned);
        let context_request_id = this.context.request_id();
        let context_request_id_changed = context_request_id.as_deref().is_some_and(|id| id != finalizer.request_id);
        if let Some(id) = context_request_id.as_deref().filter(|id| *id != finalizer.request_id) {
            finalizer.request_id = id.to_owned();
        } else if let Some(id) = response_request_id.as_deref() {
            finalizer.request_id = id.to_owned();
        } else if let Some(id) = context_request_id {
            finalizer.request_id = id;
        }
        finalizer.span.record("request_id", &finalizer.request_id);
        if response_request_id.is_none() || context_request_id_changed {
            if let Ok(value) = finalizer.request_id.parse() {
                resp.headers_mut().insert(X_REQUEST_ID_HEADER_NAME, value);
            }
        }
        if let Some(traceparent) = active_traceparent(&finalizer.span) {
            if let Ok(value) = traceparent.parse() {
                resp.headers_mut().insert("traceparent", value);
            }
        }
        finalizer.route_name = resp.extensions().get::<RouteName>().map(|route| route.to_string()).unwrap_or_else(|| this.context.route_name());
        finalizer.upstream_host = resp.extensions().get::<BackendHost>().map(|host| host.to_string()).unwrap_or_else(|| this.context.upstream_host());
        let (parts, body) = resp.into_parts();
        Poll::Ready(Ok(Response::from_parts(parts, SgBody::new(AccessLogBody { inner: Some(body), finalizer }))))
    }
}

impl Drop for AccessLogFuture {
    fn drop(&mut self) {
        // 插件取消守卫同步更新审计状态后，才允许访问日志做快照。
        drop(self.inner.take());
        if let Some(mut finalizer) = self.finalizer.take() {
            finalizer.route_name = self.context.route_name();
            finalizer.upstream_host = self.context.upstream_host();
            if let Some(id) = self.context.request_id() {
                finalizer.request_id = id;
            }
            finalizer.span.record("request_id", &finalizer.request_id);
            finalizer.finish();
        }
    }
}

pub mod http_route;

pub mod http_gateway;

pub trait TcpService: 'static + Send + Sync {
    fn protocol_name(&self) -> &str;
    fn sniff_peek_size(&self) -> usize;
    fn sniff(&self, peek_buf: &[u8]) -> bool;
    fn handle(&self, stream: TcpStream, peer: SocketAddr) -> BoxFuture<'static, BoxResult<()>>;

    /// 收到停止信号后排空在途请求；自定义 TCP 服务默认等待现有处理结束。
    fn handle_with_shutdown(&self, stream: TcpStream, peer: SocketAddr, _shutdown: CancellationToken) -> BoxFuture<'static, BoxResult<()>> {
        self.handle(stream, peer)
    }
}
type ConnectionBuilder = hyper_util::server::conn::auto::Builder<hyper_util::rt::TokioExecutor>;

#[derive(Debug)]
pub struct Http {
    inner_service: ArcHyperService,
    gateway_name: Arc<str>,
    connection_builder: ConnectionBuilder,
}

impl Http {
    pub fn new(service: ArcHyperService) -> Self {
        Self::with_gateway_name(service, Arc::<str>::from("unknown"))
    }

    pub fn with_gateway_name(service: ArcHyperService, gateway_name: Arc<str>) -> Self {
        Self {
            inner_service: service,
            gateway_name,
            connection_builder: ConnectionBuilder::new(Default::default()),
        }
    }
}

impl TcpService for Http {
    fn protocol_name(&self) -> &str {
        "http"
    }
    fn sniff_peek_size(&self) -> usize {
        14
    }
    fn sniff(&self, peeked: &[u8]) -> bool {
        peeked.starts_with(b"GET")
            || peeked.starts_with(b"HEAD")
            || peeked.starts_with(b"POST")
            || peeked.starts_with(b"PUT")
            || peeked.starts_with(b"DELETE")
            || peeked.starts_with(b"CONNECT")
            || peeked.starts_with(b"OPTIONS")
            || peeked.starts_with(b"TRACE")
            || peeked.starts_with(b"PATCH")
            || peeked.starts_with(b"PRI * HTTP/2.0")
    }
    fn handle(&self, stream: TcpStream, peer: SocketAddr) -> BoxFuture<'static, BoxResult<()>> {
        self.handle_with_shutdown(stream, peer, CancellationToken::new())
    }

    fn handle_with_shutdown(&self, stream: TcpStream, peer: SocketAddr, shutdown: CancellationToken) -> BoxFuture<'static, BoxResult<()>> {
        let io = TokioIo::new(stream);
        let service = HyperServiceAdapter::with_gateway_name(self.inner_service.clone(), peer, self.gateway_name.clone());
        let builder = self.connection_builder.clone();
        Box::pin(async move {
            let conn = builder.serve_connection_with_upgrades(io, service);
            tokio::pin!(conn);
            tokio::select! {
                result = &mut conn => result,
                () = shutdown.cancelled() => {
                    conn.as_mut().graceful_shutdown();
                    conn.await
                }
            }
        })
    }
}
#[derive(Debug)]
pub struct Https {
    inner_service: ArcHyperService,
    gateway_name: Arc<str>,
    tls_config: Arc<rustls::ServerConfig>,
    connection_builder: ConnectionBuilder,
}

impl Https {
    pub fn new(service: ArcHyperService, tls_config: rustls::ServerConfig) -> Self {
        Self::with_gateway_name(service, tls_config, Arc::<str>::from("unknown"))
    }

    pub fn with_gateway_name(service: ArcHyperService, tls_config: rustls::ServerConfig, gateway_name: Arc<str>) -> Self {
        Self {
            inner_service: service,
            gateway_name,
            tls_config: Arc::new(tls_config),
            connection_builder: ConnectionBuilder::new(Default::default()),
        }
    }
}

impl TcpService for Https {
    fn protocol_name(&self) -> &str {
        "https"
    }
    fn sniff_peek_size(&self) -> usize {
        5
    }
    fn sniff(&self, peeked: &[u8]) -> bool {
        peeked.starts_with(b"\x16\x03")
    }
    fn handle(&self, stream: TcpStream, peer: SocketAddr) -> BoxFuture<'static, BoxResult<()>> {
        self.handle_with_shutdown(stream, peer, CancellationToken::new())
    }

    fn handle_with_shutdown(&self, stream: TcpStream, peer: SocketAddr, shutdown: CancellationToken) -> BoxFuture<'static, BoxResult<()>> {
        let service = HyperServiceAdapter::with_gateway_name(self.inner_service.clone(), peer, self.gateway_name.clone());
        let builder = self.connection_builder.clone();
        let connector = tokio_rustls::TlsAcceptor::from(self.tls_config.clone());
        Box::pin(async move {
            let accepted = tokio::select! {
                result = connector.accept(stream) => result?,
                () = shutdown.cancelled() => return Ok(()),
            };
            let conn = builder.serve_connection_with_upgrades(TokioIo::new(accepted), service);
            tokio::pin!(conn);
            tokio::select! {
                result = &mut conn => result,
                () = shutdown.cancelled() => {
                    conn.as_mut().graceful_shutdown();
                    conn.await
                }
            }
        })
    }
}

#[derive(Clone, Debug)]
pub struct HyperServiceAdapter<S>
where
    S: hyper::service::Service<Request<SgBody>, Error = Infallible, Response = Response<SgBody>> + Clone + Send + 'static,
    S::Future: Send + 'static,
{
    service: S,
    peer: SocketAddr,
    gateway_name: Arc<str>,
}

impl<S> HyperServiceAdapter<S>
where
    S: hyper::service::Service<Request<SgBody>, Error = Infallible, Response = Response<SgBody>> + Clone + Send + 'static,
    S::Future: Send + 'static,
{
    pub fn new(service: S, peer: SocketAddr) -> Self {
        Self::with_gateway_name(service, peer, Arc::<str>::from("unknown"))
    }

    pub fn with_gateway_name(service: S, peer: SocketAddr, gateway_name: Arc<str>) -> Self {
        Self { service, peer, gateway_name }
    }

    pub fn gateway_name(&self) -> &str {
        self.gateway_name.as_ref()
    }
}

impl<S> hyper::service::Service<Request<Incoming>> for HyperServiceAdapter<S>
where
    S: hyper::service::Service<Request<SgBody>, Error = Infallible, Response = Response<SgBody>> + Clone + Send + 'static,
    S::Future: Send + 'static,
{
    type Response = Response<SgBody>;
    type Error = Infallible;
    type Future = BoxFuture<'static, Result<Self::Response, Self::Error>>;

    #[inline]
    fn call(&self, mut req: Request<Incoming>) -> Self::Future {
        req.extensions_mut().insert(self.peer);
        // here we will clone underlying service,
        // so it's important that underlying service is cheap to clone.
        // here, the service are likely to be a `ArcHyperService` so it's ok
        // but if underlying service is big, it will be expensive to clone.
        // especially the router is big and the too many plugins are installed.
        // so we should avoid that
        let enter_time = EnterTime::new();
        let service = self.service.clone();
        let mut req = req.map(SgBody::new);
        let method = req.method().clone();
        let method_label = method.as_str().to_string();
        let path = req.uri().path().to_string();
        let host = req.uri().host().map(str::to_string).or_else(|| req.headers().get(hyper::header::HOST).and_then(|v| v.to_str().ok()).map(str::to_string)).unwrap_or_default();
        let protocol = format!("{:?}", req.version());
        let protocol_version_label = http_protocol_version(req.version());
        let request_id = canonical_request_id(req.headers());
        req.headers_mut().insert(X_REQUEST_ID_HEADER_NAME, request_id.clone());
        let request_id = request_id.to_str().expect("canonical request ID is ASCII").to_string();
        let x_forwarded_for = header_value(req.headers(), "x-forwarded-for");
        let user_agent = header_value(req.headers(), "user-agent");
        let client_ip_label = client_ip(req.headers(), self.peer);
        let request_body_size = content_length(req.headers());
        let peer_addr_label = self.peer.to_string();
        let span = tracing::span!(
            parent: None,
            tracing::Level::INFO,
            "http.server.request",
            otel.kind = "server",
            http.method = %method,
            http.path = %path,
            http.host = %host,
            http.protocol = %protocol,
            http.status_code = tracing::field::Empty,
            request_id = %request_id,
            peer_addr = %self.peer,
            duration_ms = tracing::field::Empty
        );
        inject_traceparent(req.headers_mut(), &span);
        let gateway_label = self.gateway_name.to_string();
        let telemetry_context = TelemetryContext::default();
        let access_log_context = AccessLogContext::default();
        let active_request_labels = HttpMetricLabels {
            gateway: gateway_label.clone(),
            method: method_label.clone(),
            status_code: "active".to_string(),
            protocol_name: "http".to_string(),
            protocol_version: protocol_version_label.clone(),
            request_body_size,
            response_body_size: None,
        };
        record_http_server_active_request(active_request_labels.clone(), 1);
        let mut reflect = Reflect::default();
        // let method = req.method().clone();
        reflect.insert(enter_time);
        req.extensions_mut().insert(reflect);
        req.extensions_mut().insert(PeerAddr(self.peer));
        req.extensions_mut().insert(enter_time);
        req.extensions_mut().insert(telemetry_context.clone());
        req.extensions_mut().insert(access_log_context.clone());
        access_log_context.set_request_id(request_id.clone());
        let finalizer = AccessLogFinalizer {
            finalized: false,
            enter_time,
            span: span.clone(),
            telemetry_context,
            gateway: gateway_label,
            method: method_label,
            path,
            authority: host.clone(),
            host,
            client_ip: client_ip_label,
            x_forwarded_for,
            user_agent,
            downstream_remote_address: peer_addr_label.clone(),
            route_name: String::new(),
            upstream_host: String::new(),
            protocol_version: protocol_version_label,
            // 仅用于响应产生前取消的内部审计，不向已断开的客户端发送响应。
            status: StatusCode::from_u16(499).expect("client closed request status"),
            request_id,
            peer_addr: peer_addr_label,
            request_body_size,
            response_body_size: None,
            active_request_labels,
        };
        Box::pin(
            AccessLogFuture {
                inner: Some(Box::pin(async move { service.call(req).await })),
                finalizer: Some(finalizer),
                context: access_log_context,
            }
            .instrument(span),
        )
    }
}

impl ArcHyperService {
    pub fn http(self) -> Http {
        Http::new(self)
    }
    pub fn https(self, tls_config: rustls::ServerConfig) -> Https {
        Https::new(self, tls_config)
    }
    pub fn http_with_gateway_name(self, gateway_name: Arc<str>) -> Http {
        Http::with_gateway_name(self, gateway_name)
    }
    pub fn https_with_gateway_name(self, tls_config: rustls::ServerConfig, gateway_name: Arc<str>) -> Https {
        Https::with_gateway_name(self, tls_config, gateway_name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn access_log_records_cancel_before_response_after_inner_drop() {
        use std::{io::Write, sync::Mutex};
        use tokio::{io::AsyncWriteExt, net::TcpListener, sync::Notify};

        #[derive(Clone)]
        struct Capture(Arc<Mutex<Vec<u8>>>);
        impl Write for Capture {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        struct FinishTelemetry(TelemetryContext);
        impl Drop for FinishTelemetry {
            fn drop(&mut self) {
                self.0.insert("test.cancelled", "true");
            }
        }
        let output = Capture(Arc::new(Mutex::new(Vec::new())));
        let writer = output.clone();
        let subscriber = tracing_subscriber::fmt().without_time().with_ansi(false).with_writer(move || writer.clone()).finish();
        let _subscriber = tracing::subscriber::set_default(subscriber);
        let entered = Arc::new(Notify::new());
        let inner_entered = entered.clone();
        let service = ArcHyperService::new(hyper::service::service_fn(move |req: Request<SgBody>| {
            let entered = inner_entered.clone();
            async move {
                let _finish = FinishTelemetry(req.extensions().get::<TelemetryContext>().unwrap().clone());
                req.extensions().get::<AccessLogContext>().unwrap().set_route_name("cancel-before-response");
                entered.notify_one();
                std::future::pending::<()>().await;
                Ok::<_, Infallible>(Response::new(SgBody::empty()))
            }
        }));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let connection = tokio::spawn(async move {
            let (stream, peer) = listener.accept().await.unwrap();
            let _ = Http::new(service).handle(stream, peer).await;
        });
        let mut client = TcpStream::connect(address).await.unwrap();
        client.write_all(b"GET /cancel-before-response HTTP/1.1\r\nHost: localhost\r\nx-request-id: cancel-before-response\r\n\r\n").await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(2), entered.notified()).await.unwrap();
        drop(client);
        tokio::time::timeout(std::time::Duration::from_secs(2), connection).await.unwrap().unwrap();
        let logs = String::from_utf8(output.0.lock().unwrap().clone()).unwrap();
        let access: Vec<_> = logs.lines().filter(|line| line.contains("http access log")).collect();
        assert_eq!(access.len(), 1, "cancelled request must emit exactly one access log: {logs}");
        assert!(access[0].contains("499"), "cancellation must not report HTTP success");
        assert!(access[0].contains("test.cancelled"), "inner future must finalize before telemetry snapshot");
        assert!(access[0].contains("cancel-before-response"));
    }

    #[test]
    fn inner_body_is_dropped_before_the_access_log_finalizer() {
        use std::sync::atomic::{AtomicBool, Ordering};

        struct DropMarker(Arc<AtomicBool>);
        impl Drop for DropMarker {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        let inner_dropped = Arc::new(AtomicBool::new(false));
        let mut inner = Some(DropMarker(inner_dropped.clone()));
        let mut finalized = false;

        drop_inner_then_finalize(&mut inner, || {
            assert!(inner_dropped.load(Ordering::SeqCst));
            finalized = true;
        });

        assert!(finalized);
    }

    fn test_access_log_finalizer() -> AccessLogFinalizer {
        AccessLogFinalizer {
            finalized: false,
            enter_time: EnterTime::new(),
            span: tracing::info_span!("access_log_body_test"),
            telemetry_context: TelemetryContext::default(),
            gateway: "test".to_string(),
            method: "GET".to_string(),
            path: "/".to_string(),
            host: "test".to_string(),
            client_ip: "127.0.0.1".to_string(),
            x_forwarded_for: String::new(),
            user_agent: String::new(),
            authority: "test".to_string(),
            downstream_remote_address: "127.0.0.1:12345".to_string(),
            route_name: String::new(),
            upstream_host: String::new(),
            protocol_version: "1.1".to_string(),
            status: StatusCode::OK,
            request_id: "request-1".to_string(),
            peer_addr: "127.0.0.1:12345".to_string(),
            request_body_size: None,
            response_body_size: Some(1),
            active_request_labels: HttpMetricLabels {
                gateway: "test".to_string(),
                method: "GET".to_string(),
                status_code: "active".to_string(),
                protocol_name: "http".to_string(),
                protocol_version: "1.1".to_string(),
                request_body_size: None,
                response_body_size: None,
            },
        }
    }

    #[test]
    fn hyper_service_adapter_keeps_gateway_name_from_listener() {
        let service = hyper::service::service_fn(|_req: Request<SgBody>| async { Ok::<_, Infallible>(Response::new(SgBody::empty())) });
        let peer = "127.0.0.1:12345".parse().expect("peer");

        let adapter = HyperServiceAdapter::with_gateway_name(service, peer, Arc::<str>::from("gw-a"));

        assert_eq!(adapter.gateway_name(), "gw-a");
    }

    #[test]
    fn access_log_body_finishes_only_after_response_eof() {
        let mut body = AccessLogBody {
            inner: Some(SgBody::full("x")),
            finalizer: test_access_log_finalizer(),
        };
        let waker = futures_util::task::noop_waker();
        let mut context = Context::from_waker(&waker);

        let Poll::Ready(Some(Ok(frame))) = Pin::new(&mut body).poll_frame(&mut context) else {
            panic!("first response frame must be ready");
        };
        assert_eq!(frame.into_data().expect("response data"), b"x"[..]);
        assert!(!body.finalizer.finalized);

        assert!(matches!(Pin::new(&mut body).poll_frame(&mut context), Poll::Ready(None)));
        assert!(body.finalizer.finalized);
        assert!(body.inner.is_none(), "inner observer must finish before the EOF snapshot");
    }
}
