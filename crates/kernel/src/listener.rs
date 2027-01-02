use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};

use futures_util::TryFutureExt;
use tokio_util::sync::CancellationToken;
use tracing::{instrument, Instrument};

use crate::{observability::record_listener_sniff_timeout, service::TcpService, BoxError, BoxResult};

/// Listener embodies the concept of a logical endpoint where a Gateway accepts network connections.
#[derive(Clone)]
pub struct SgListen {
    pub socket_addr: SocketAddr,
    pub services: Vec<Arc<dyn TcpService>>,
    pub listener_id: String,
    sniff_timeout: Duration,
    cancel_token: CancellationToken,
    force_shutdown: CancellationToken,
}

impl std::fmt::Debug for SgListen {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SgListen")
            .field("socket_addr", &self.socket_addr)
            .field("listener_id", &self.listener_id)
            .field("sniff_timeout", &self.sniff_timeout)
            .field("services", &self.services.iter().map(|s| s.protocol_name()).collect::<Vec<_>>())
            .finish_non_exhaustive()
    }
}

impl SgListen {
    /// we only have 65535 ports for a console, so it's a safe size
    pub fn new(socket_addr: SocketAddr, cancel_token: CancellationToken) -> Self {
        Self {
            socket_addr,
            services: Vec::new(),
            cancel_token,
            force_shutdown: CancellationToken::new(),
            listener_id: Default::default(),
            sniff_timeout: Duration::from_secs(5),
        }
    }

    pub fn with_service<S: TcpService>(mut self, service: S) -> Self {
        self.services.push(Arc::new(service));
        self
    }

    pub fn add_service<S: TcpService>(&mut self, service: S) {
        self.services.push(Arc::new(service));
    }

    pub fn with_services(mut self, services: Vec<Arc<dyn TcpService>>) -> Self {
        self.services.extend(services);
        self
    }

    pub fn extend_services(&mut self, services: Vec<Arc<dyn TcpService>>) {
        self.services.extend(services);
    }

    pub fn with_listener_id(mut self, listener_id: impl Into<String>) -> Self {
        self.listener_id = listener_id.into();
        self
    }

    pub fn with_sniff_timeout(mut self, sniff_timeout: Duration) -> Self {
        self.sniff_timeout = sniff_timeout;
        self
    }

    pub fn with_force_shutdown(mut self, force_shutdown: CancellationToken) -> Self {
        self.force_shutdown = force_shutdown;
        self
    }
}

fn log_connection_result(result: Result<BoxResult<()>, tokio::task::JoinError>) {
    match result {
        Ok(Ok(())) => {}
        Ok(Err(_)) => tracing::debug!(outcome = "service_error", "connection service error already reported"),
        Err(error) if error.is_cancelled() => tracing::debug!(outcome = "cancelled", "connection task cancelled"),
        Err(error) if error.is_panic() => tracing::error!(outcome = "panic", "connection task panicked"),
        Err(_) => tracing::error!(outcome = "join_error", "connection task failed to join"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::future::BoxFuture;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct TestHttpService;

    impl TcpService for TestHttpService {
        fn protocol_name(&self) -> &str {
            "test-http"
        }

        fn sniff_peek_size(&self) -> usize {
            3
        }

        fn sniff(&self, peek_buf: &[u8]) -> bool {
            peek_buf.starts_with(b"GET")
        }

        fn handle(&self, mut stream: tokio::net::TcpStream, _peer: SocketAddr) -> BoxFuture<'static, BoxResult<()>> {
            Box::pin(async move {
                let mut request = [0u8; 3];
                stream.read_exact(&mut request).await?;
                stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok").await?;
                Ok(())
            })
        }
    }

    async fn start_test_listener(cancel: CancellationToken, timeout: Duration) -> (SocketAddr, tokio::task::JoinHandle<Result<(), BoxError>>) {
        let probe = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).expect("probe bind");
        let address = probe.local_addr().expect("probe address");
        drop(probe);
        let listener = SgListen::new(address, cancel).with_sniff_timeout(timeout).with_service(TestHttpService);
        let task = tokio::spawn(listener.listen());
        tokio::time::sleep(Duration::from_millis(20)).await;
        (address, task)
    }

    #[tokio::test]
    async fn sniff_timeout_closes_idle_and_partial_connections() {
        let cancel = CancellationToken::new();
        let (address, task) = start_test_listener(cancel.clone(), Duration::from_millis(100)).await;
        for payload in [None, Some(b"G".as_slice())] {
            let mut client = tokio::net::TcpStream::connect(address).await.expect("connect");
            if let Some(payload) = payload {
                client.write_all(payload).await.expect("write partial request");
            }
            let mut byte = [0u8; 1];
            let read = tokio::time::timeout(Duration::from_secs(1), client.read(&mut byte)).await.expect("connection close timeout");
            assert!(matches!(read, Ok(0) | Err(_)), "sniff timeout must close the connection");
        }
        cancel.cancel();
        tokio::time::timeout(Duration::from_secs(1), task).await.expect("listener shutdown").expect("listener task").expect("listener result");
    }

    #[tokio::test]
    async fn sniff_accepts_request_before_deadline() {
        let cancel = CancellationToken::new();
        let (address, task) = start_test_listener(cancel.clone(), Duration::from_millis(250)).await;
        let mut client = tokio::net::TcpStream::connect(address).await.expect("connect");
        client.write_all(b"G").await.expect("write first request chunk");
        tokio::time::sleep(Duration::from_millis(20)).await;
        client.write_all(b"ET").await.expect("write second request chunk");
        let mut response = Vec::new();
        tokio::time::timeout(Duration::from_secs(1), client.read_to_end(&mut response)).await.expect("response timeout").expect("read response");
        assert!(response.starts_with(b"HTTP/1.1 200 OK"));
        cancel.cancel();
        tokio::time::timeout(Duration::from_secs(1), task).await.expect("listener shutdown").expect("listener task").expect("listener result");
    }

    #[tokio::test]
    async fn connection_panics_are_logged_without_panic_payload() {
        #[derive(Clone)]
        struct Capture(Arc<std::sync::Mutex<Vec<u8>>>);
        impl std::io::Write for Capture {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0.lock().expect("log capture lock").extend_from_slice(bytes);
                Ok(bytes.len())
            }

            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        struct PanicService;
        impl TcpService for PanicService {
            fn protocol_name(&self) -> &str {
                "panic-test"
            }
            fn sniff_peek_size(&self) -> usize {
                3
            }
            fn sniff(&self, _peek_buf: &[u8]) -> bool {
                true
            }
            fn handle(&self, _stream: tokio::net::TcpStream, _peer: SocketAddr) -> BoxFuture<'static, BoxResult<()>> {
                Box::pin(async { panic!("private-panic-payload") })
            }
        }
        let output = Arc::new(std::sync::Mutex::new(Vec::new()));
        let captured = output.clone();
        let subscriber = tracing_subscriber::fmt().without_time().with_ansi(false).with_writer(move || Capture(captured.clone())).finish();
        let _subscriber = tracing::subscriber::set_default(subscriber);
        let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("probe bind");
        let address = probe.local_addr().expect("probe address");
        drop(probe);
        let cancel = CancellationToken::new();
        let listener = SgListen::new(address, cancel.clone()).with_service(PanicService);
        let task = tokio::spawn(listener.listen());
        tokio::time::sleep(Duration::from_millis(20)).await;
        let mut client = tokio::net::TcpStream::connect(address).await.expect("connect");
        client.write_all(b"GET").await.expect("request");
        let mut response = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(1), client.read_to_end(&mut response)).await.expect("connection completion");
        tokio::task::yield_now().await;
        cancel.cancel();
        tokio::time::timeout(Duration::from_secs(1), task).await.expect("listener shutdown").expect("listener task").expect("listener result");
        let logs = String::from_utf8(output.lock().expect("log capture lock").clone()).expect("UTF-8 logs");
        assert!(
            logs.contains("ERROR") && logs.contains("connection task panicked"),
            "missing safe panic classification: {logs}"
        );
        assert!(!logs.contains("private-panic-payload"), "panic payload leaked to listener logs");
    }

    #[tokio::test]
    async fn cancellation_waits_for_in_flight_connection_to_finish() {
        struct DrainingService {
            started: Arc<tokio::sync::Notify>,
            finish: Arc<tokio::sync::Notify>,
        }

        impl TcpService for DrainingService {
            fn protocol_name(&self) -> &str {
                "draining-test-http"
            }

            fn sniff_peek_size(&self) -> usize {
                3
            }

            fn sniff(&self, peek_buf: &[u8]) -> bool {
                peek_buf.starts_with(b"GET")
            }

            fn handle(&self, stream: tokio::net::TcpStream, peer: SocketAddr) -> BoxFuture<'static, BoxResult<()>> {
                let started = self.started.clone();
                let finish = self.finish.clone();
                Box::pin(async move {
                    started.notify_one();
                    finish.notified().await;
                    TestHttpService.handle(stream, peer).await
                })
            }
        }

        let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("probe bind");
        let address = probe.local_addr().expect("probe address");
        drop(probe);
        let cancel = CancellationToken::new();
        let started = Arc::new(tokio::sync::Notify::new());
        let finish = Arc::new(tokio::sync::Notify::new());
        let listener = SgListen::new(address, cancel.clone()).with_service(DrainingService {
            started: started.clone(),
            finish: finish.clone(),
        });
        let mut task = tokio::spawn(listener.listen());
        tokio::time::sleep(Duration::from_millis(20)).await;
        let mut client = tokio::net::TcpStream::connect(address).await.expect("connect");
        client.write_all(b"GET").await.expect("request");
        tokio::time::timeout(Duration::from_secs(1), started.notified()).await.expect("request started");

        cancel.cancel();
        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut task).await.is_err(),
            "listener returned before in-flight request finished"
        );
        assert!(tokio::net::TcpStream::connect(address).await.is_err(), "listener must stop accepting while draining");
        finish.notify_one();
        let mut response = Vec::new();
        tokio::time::timeout(Duration::from_secs(1), client.read_to_end(&mut response)).await.expect("response timeout").expect("response");
        assert!(response.ends_with(b"ok"));
        tokio::time::timeout(Duration::from_secs(1), task).await.expect("listener drain timeout").expect("listener task").expect("listener result");
    }

    #[tokio::test]
    async fn cancellation_drains_sse_tail_before_closing_keep_alive_connection() {
        use crate::{service::Http, ArcHyperService, SgBody, SgRequest};
        use futures_util::StreamExt;
        use http_body_util::StreamBody;
        use hyper::{body::Bytes, body::Frame, service::service_fn, Response};
        use std::convert::Infallible;

        let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("probe bind");
        let address = probe.local_addr().expect("probe address");
        drop(probe);
        let finish = Arc::new(tokio::sync::Notify::new());
        let service_finish = finish.clone();
        let service = ArcHyperService::new(service_fn(move |_request: SgRequest| {
            let finish = service_finish.clone();
            async move {
                let initial = futures_util::stream::iter([Ok::<_, Infallible>(Frame::data(Bytes::from_static(b"data: initial\n\n")))]);
                let tail = futures_util::stream::once(async move {
                    finish.notified().await;
                    Ok::<_, Infallible>(Frame::data(Bytes::from_static(b"data: drained\n\n")))
                });
                Ok::<_, Infallible>(Response::builder().header("content-type", "text/event-stream").body(SgBody::new(StreamBody::new(initial.chain(tail)))).expect("SSE response"))
            }
        }));
        let cancel = CancellationToken::new();
        let listener = SgListen::new(address, cancel.clone()).with_service(Http::new(service));
        let mut task = tokio::spawn(listener.listen());
        tokio::time::sleep(Duration::from_millis(20)).await;
        let client = reqwest::Client::builder().no_proxy().http1_only().build().expect("HTTP client");
        let mut response = client.get(format!("http://{address}/events")).send().await.expect("SSE request");
        assert_eq!(response.chunk().await.expect("initial SSE chunk").expect("initial data"), "data: initial\n\n");

        cancel.cancel();
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut task).await.is_err(), "listener must wait for SSE EOF");
        finish.notify_one();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), response.text()).await.expect("SSE EOF timeout").expect("SSE tail"),
            "data: drained\n\n"
        );
        tokio::time::timeout(Duration::from_secs(1), task).await.expect("listener drain timeout").expect("listener task").expect("listener result");
    }
}

impl SgListen {
    /// Spawn the listener on the tokio runtime.
    ///
    /// It's a shortcut for `tokio::spawn(listener.listen())`.
    pub fn spawn(self) -> tokio::task::JoinHandle<Result<(), BoxError>> {
        tokio::spawn(self.listen())
    }

    /// Listen on the socket address.
    #[instrument(skip(self), parent = None, fields(bind=%self.socket_addr))]
    pub async fn listen(self) -> Result<(), BoxError> {
        tracing::debug!("start binding...");
        let listener = tokio::net::TcpListener::bind(self.socket_addr).await?;
        let cancel_token = self.cancel_token;
        tracing::debug!("start listening...");
        let peek_size = self.services.iter().fold(0, |acc, s| acc.max(s.sniff_peek_size()));
        let services: Arc<[Arc<dyn TcpService>]> = self.services.clone().into();
        let sniff_timeout = self.sniff_timeout;
        let listener_id = self.listener_id.clone();
        let mut connections = tokio::task::JoinSet::new();
        loop {
            let accepted = tokio::select! {
                biased;
                () = cancel_token.cancelled() => {
                    tracing::warn!("cancelled");
                    break;
                },
                Some(result) = connections.join_next(), if !connections.is_empty() => {
                    log_connection_result(result);
                    continue;
                },
                accepted = listener.accept() => accepted
            };
            match accepted {
                Ok((stream, peer_addr)) => {
                    let services = services.clone();
                    let listener_id = listener_id.clone();
                    let connection_shutdown = cancel_token.clone();
                    connections.spawn(
                        async move {
                            if peek_size == 0 {
                                return BoxResult::Ok(());
                            }
                            let mut peek_buf = vec![0u8; peek_size];
                            let deadline = Instant::now() + sniff_timeout;
                            let stream = stream;
                            loop {
                                let remaining = deadline.saturating_duration_since(Instant::now());
                                if remaining.is_zero() {
                                    tracing::warn!(event = "listener_sniff_timeout", listener_id = %listener_id, peer = %peer_addr, timeout_ms = sniff_timeout.as_millis() as u64, "TCP protocol sniff timed out");
                                    record_listener_sniff_timeout(&listener_id);
                                    return BoxResult::Ok(());
                                }
                                let peeked = tokio::select! {
                                    result = tokio::time::timeout(remaining, stream.peek(&mut peek_buf)) => result,
                                    () = connection_shutdown.cancelled() => return BoxResult::Ok(()),
                                };
                                let n = match peeked {
                                    Ok(Ok(0)) => return BoxResult::Ok(()),
                                    Ok(Ok(n)) => n,
                                    Ok(Err(err)) => return Err(err.into()),
                                    Err(_) => {
                                        tracing::warn!(event = "listener_sniff_timeout", listener_id = %listener_id, peer = %peer_addr, timeout_ms = sniff_timeout.as_millis() as u64, "TCP protocol sniff timed out");
                                        record_listener_sniff_timeout(&listener_id);
                                        return BoxResult::Ok(());
                                    }
                                };
                                if let Some(service) = services.iter().find(|service| service.sniff(&peek_buf[..n])) {
                                    tracing::debug!(tcp_service=%service.protocol_name(), "accepted");
                                    service.handle_with_shutdown(stream, peer_addr, connection_shutdown).await?;
                                    break;
                                }
                                if n >= peek_size {
                                    return BoxResult::Ok(());
                                }
                                let sleep_for = remaining.min(Duration::from_millis(10));
                                tokio::time::sleep(sleep_for).await;
                            }
                            BoxResult::Ok(())
                        }
                        .inspect_err(|e| {
                            tracing::warn!("TcpService error: {:?}", e);
                        })
                        .instrument(tracing::info_span!("connection", peer = %peer_addr)),
                    );
                }
                Err(e) => {
                    tracing::warn!("Accept tcp connection error: {:?}", e);
                }
            }
        }
        drop(listener);
        let mut forced = false;
        while !connections.is_empty() {
            tokio::select! {
                biased;
                () = self.force_shutdown.cancelled(), if !forced => {
                    forced = true;
                    connections.abort_all();
                },
                Some(result) = connections.join_next() => log_connection_result(result),
            }
        }
        Ok(())
    }
}
