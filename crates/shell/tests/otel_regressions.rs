use std::{
    convert::Infallible,
    future::Future,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use hyper::{service::service_fn, Request, Response};
use opentelemetry::trace::{SpanKind, TracerProvider as _};
use opentelemetry_sdk::{
    error::OTelSdkResult,
    trace::{SdkTracerProvider, SpanData, SpanExporter},
};
use spacegate_shell::kernel::{
    backend_service::http_backend_service,
    service::{Http, TcpService},
    ArcHyperService, SgBody, SgRequest,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
use tracing_subscriber::prelude::*;

#[derive(Clone, Debug)]
struct CapturingExporter {
    spans: Arc<Mutex<Vec<SpanData>>>,
}

impl SpanExporter for CapturingExporter {
    fn export(&self, batch: Vec<SpanData>) -> impl Future<Output = OTelSdkResult> + Send {
        self.spans.lock().expect("span capture lock").extend(batch);
        std::future::ready(Ok(()))
    }
}

fn provider() -> (SdkTracerProvider, Arc<Mutex<Vec<SpanData>>>) {
    let spans = Arc::new(Mutex::new(Vec::new()));
    let exporter = CapturingExporter { spans: spans.clone() };
    let provider = SdkTracerProvider::builder().with_simple_exporter(exporter).build();
    (provider, spans)
}

#[tokio::test(flavor = "current_thread")]
async fn backend_request_span_excludes_sensitive_request_debug_data() {
    let (provider, spans) = provider();
    let subscriber = tracing_subscriber::registry().with(tracing_opentelemetry::layer().with_tracer(provider.tracer("backend-security")));
    let _subscriber = tracing::subscriber::set_default(subscriber);

    let target = TcpListener::bind("127.0.0.1:0").await.expect("target listener");
    let target_addr = target.local_addr().expect("target address");
    let target_task = tokio::spawn(async move {
        let (mut stream, _) = target.accept().await.expect("target connection");
        let mut request = [0_u8; 8192];
        stream.read(&mut request).await.expect("target request");
        stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").await.expect("target response");
    });

    let request = Request::builder()
        .uri(format!("http://{target_addr}/safe?secret_q=secret-query-value"))
        .header("authorization", "Bearer secret-authorization-value")
        .header("cookie", "session=secret-cookie-value")
        .header("hai-api-key", "secret-api-key-value")
        .body(SgBody::empty())
        .expect("request");
    let response = http_backend_service(request).await.expect("infallible response");
    assert_eq!(response.status(), hyper::StatusCode::OK);
    drop(response);
    target_task.await.expect("target task");

    provider.force_flush().expect("flush spans");
    let spans = spans.lock().expect("span capture lock").clone();
    assert!(spans.iter().any(|span| span.name == "http_backend_service"), "backend span missing: {spans:?}");
    for span in spans {
        assert!(
            span.attributes.iter().all(|attribute| attribute.key.as_str() != "req"),
            "request debug attribute leaked: {span:?}"
        );
        let serialized = format!("{span:?}");
        for sensitive in [
            "secret-authorization-value",
            "secret-cookie-value",
            "secret-api-key-value",
            "secret-query-value",
            "Authorization",
            "Cookie",
            "hai-api-key",
        ] {
            assert!(!serialized.contains(sensitive), "sensitive request data leaked in span: {serialized}");
        }
    }
    provider.shutdown().expect("shutdown provider");
}

#[tokio::test(flavor = "current_thread")]
async fn inbound_http_server_span_exports_server_kind() {
    let (provider, spans) = provider();
    let subscriber = tracing_subscriber::registry().with(tracing_opentelemetry::layer().with_tracer(provider.tracer("server-kind")));
    let _subscriber = tracing::subscriber::set_default(subscriber);

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("gateway listener");
    let address = listener.local_addr().expect("gateway address");
    let echo = ArcHyperService::new(service_fn(|_request: SgRequest| async { Ok::<_, Infallible>(Response::new(SgBody::empty())) }));
    let connection = tokio::spawn(async move {
        let (stream, peer) = listener.accept().await.expect("gateway connection");
        Http::new(echo).handle(stream, peer).await.expect("gateway connection");
    });

    let client = reqwest::Client::builder().no_proxy().http1_only().build().expect("HTTP client");
    let response = client.get(format!("http://{address}/kind")).header("connection", "close").send().await.expect("gateway request");
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    response.bytes().await.expect("gateway response body");
    tokio::time::timeout(Duration::from_secs(5), connection).await.expect("gateway connection timeout").expect("gateway task");

    provider.force_flush().expect("flush spans");
    let spans = spans.lock().expect("span capture lock").clone();
    let request_span = spans.iter().find(|span| span.name == "http.server.request").expect("server request span");
    assert_eq!(request_span.span_kind, SpanKind::Server, "inbound request span must be SERVER: {request_span:?}");
    provider.shutdown().expect("shutdown provider");
}

#[test]
fn host_shutdown_flushes_batch_spans_after_config_watcher_exits() {
    const CHILD_ENV: &str = "SPACEGATE_OTEL_DRAIN_TEST_CHILD";
    if std::env::var_os(CHILD_ENV).is_none() {
        let output = std::process::Command::new(std::env::current_exe().expect("test executable"))
            .args(["--exact", "host_shutdown_flushes_batch_spans_after_config_watcher_exits", "--nocapture"])
            .env(CHILD_ENV, "1")
            .env("OTEL_BSP_SCHEDULE_DELAY", "3600000")
            .env("SPACEGATE_OTEL_ENABLED", "true")
            .env("SPACEGATE_OTEL_TRACES_ENABLED", "true")
            .env("SPACEGATE_OTEL_TRACES_SAMPLE_RATIO", "1")
            .env("SPACEGATE_OTEL_METRICS_ENABLED", "false")
            .env("SPACEGATE_OTEL_LOGS_ENABLED", "false")
            .env("SPACEGATE_OTEL_PROTOCOL", "http")
            .env_remove("SPACEGATE_OTEL_ENDPOINT")
            .output()
            .expect("isolated lifecycle test");
        assert!(
            output.status.success(),
            "lifecycle test failed:\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }

    use opentelemetry::trace::{Span as _, Tracer as _};
    use spacegate_shell::config::{memory::Memory, Config, OtlpProtocol};
    use std::io::{BufRead, Read, Write};
    use tokio_util::sync::CancellationToken;

    struct EndlessBody {
        dropped: Arc<AtomicBool>,
        sent_initial: bool,
    }
    impl hyper::body::Body for EndlessBody {
        type Data = hyper::body::Bytes;
        type Error = Infallible;

        fn poll_frame(mut self: std::pin::Pin<&mut Self>, _context: &mut std::task::Context<'_>) -> std::task::Poll<Option<Result<hyper::body::Frame<Self::Data>, Self::Error>>> {
            if !self.sent_initial {
                self.sent_initial = true;
                return std::task::Poll::Ready(Some(Ok(hyper::body::Frame::data(hyper::body::Bytes::from_static(b"data: initial\n\n")))));
            }
            std::task::Poll::Pending
        }
    }
    impl Drop for EndlessBody {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::SeqCst);
        }
    }

    let receiver = std::net::TcpListener::bind("127.0.0.1:0").expect("OTLP receiver");
    let endpoint = format!("http://{}/v1/traces", receiver.local_addr().expect("OTLP address"));
    receiver.set_nonblocking(true).expect("nonblocking receiver");
    let exports = Arc::new(Mutex::new(Vec::new()));
    let captured = exports.clone();
    let stopped = Arc::new(AtomicBool::new(false));
    let stop_receiver = stopped.clone();
    let receiver_task = std::thread::spawn(move || {
        while !stop_receiver.load(Ordering::SeqCst) {
            let (stream, _) = match receiver.accept() {
                Ok(connection) => connection,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(1));
                    continue;
                }
                Err(error) => panic!("OTLP accept: {error}"),
            };
            stream.set_read_timeout(Some(Duration::from_secs(5))).expect("OTLP read timeout");
            let mut reader = std::io::BufReader::new(stream);
            let mut line = String::new();
            reader.read_line(&mut line).expect("OTLP request line");
            assert!(line.starts_with("POST /v1/traces HTTP/1.1"), "unexpected OTLP path: {line}");
            let mut content_length = None;
            loop {
                line.clear();
                assert!(reader.read_line(&mut line).expect("OTLP header") > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") {
                        content_length = Some(value.trim().parse::<usize>().expect("OTLP content length"));
                    }
                }
            }
            let mut body = vec![0; content_length.expect("OTLP content length header")];
            reader.read_exact(&mut body).expect("OTLP protobuf body");
            captured.lock().expect("OTLP captures").push(body);
            reader.get_mut().write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").expect("OTLP response");
        }
    });

    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("host runtime");
    runtime.block_on(async {
        let mut config = Config::default();
        config.observability.enabled = true;
        config.observability.otlp_endpoint = endpoint;
        config.observability.protocol = OtlpProtocol::Http;
        config.observability.traces.enabled = true;
        config.observability.traces.sample_ratio = 1.0;
        config.observability.metrics.enabled = false;
        config.observability.logs.enabled = false;
        let shutdown = CancellationToken::new();
        let watcher = spacegate_shell::config::startup_with_shutdown_signal(Memory::new(config), shutdown.clone());
        tokio::pin!(watcher);
        tokio::select! {
            biased;
            result = &mut watcher => panic!("watcher returned before cancellation: {result:?}"),
            _ = std::future::ready(()) => {}
        }
        let tracer = opentelemetry::global::tracer("host-drain-regression");
        let mut in_flight_span = tracer.start("host-drain-tail-span");
        shutdown.cancel();
        watcher.await.expect("config watcher shutdown");
        in_flight_span.end();
        tracer.start("host-queue-drained-span").end();

        use spacegate_shell::kernel::service::http_gateway::create_http_router;
        use spacegate_shell::{
            config::{ConfigItem, SgListener},
            server::RunningSgGateway,
        };
        let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("gateway probe");
        let address = probe.local_addr().expect("gateway address");
        drop(probe);
        let mut item = ConfigItem::default();
        item.gateway.name = "batch-endless-stream".into();
        item.gateway.listeners = vec![SgListener {
            ip: Some(address.ip()),
            port: address.port(),
            ..Default::default()
        }];
        let gateway = RunningSgGateway::create(item, CancellationToken::new()).expect("gateway");
        let dropped = Arc::new(AtomicBool::new(false));
        let body_dropped = dropped.clone();
        let service = ArcHyperService::new(service_fn(move |_request: SgRequest| {
            let body = EndlessBody {
                dropped: body_dropped.clone(),
                sent_initial: false,
            };
            async move { Ok::<_, Infallible>(Response::builder().header("content-type", "text/event-stream").body(SgBody::new(body)).expect("SSE response")) }
        }));
        gateway.reloader.reload(create_http_router(std::iter::empty(), service));
        let mut client = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match tokio::net::TcpStream::connect(address).await {
                    Ok(client) => break client,
                    Err(error) if error.kind() == std::io::ErrorKind::ConnectionRefused => tokio::time::sleep(Duration::from_millis(1)).await,
                    Err(error) => panic!("gateway connection: {error}"),
                }
            }
        })
        .await
        .expect("gateway bind timeout");
        client.write_all(b"GET /cancelled-stream-batch HTTP/1.1\r\nHost: localhost\r\n\r\n").await.expect("stream request");
        tokio::time::timeout(Duration::from_secs(2), async {
            let mut response = Vec::new();
            while !response.windows(b"data: initial\n\n".len()).any(|bytes| bytes == b"data: initial\n\n") {
                let mut buffer = [0; 1024];
                let received = client.read(&mut buffer).await.expect("SSE response");
                assert!(received > 0, "SSE must remain open");
                response.extend_from_slice(&buffer[..received]);
            }
        })
        .await
        .expect("initial SSE frame timeout");
        assert!(!dropped.load(Ordering::SeqCst));
        let started = tokio::time::Instant::now();
        tokio::time::timeout(Duration::from_secs(12), gateway.shutdown()).await.expect("bounded gateway shutdown");
        assert!(started.elapsed() >= Duration::from_secs(10), "endless stream must reach the drain deadline");
        assert!(dropped.load(Ordering::SeqCst), "cancelled response body must be dropped before shutdown returns");
    });

    assert!(exports.lock().expect("OTLP captures").is_empty(), "batch must remain queued until host shutdown");
    spacegate_shell::observability::shutdown();
    drop(runtime);
    let first_exports = exports.lock().expect("OTLP captures").clone();
    spacegate_shell::observability::shutdown();
    stopped.store(true, Ordering::SeqCst);
    receiver_task.join().expect("OTLP receiver task");

    assert_eq!(*exports.lock().expect("OTLP captures"), first_exports, "second shutdown must not re-export");
    assert_eq!(first_exports.len(), 1, "one pending batch must be flushed at the host boundary");
    for name in ["host-drain-tail-span", "host-queue-drained-span", "http.server.request", "/cancelled-stream-batch"] {
        assert!(first_exports[0].windows(name.len()).any(|bytes| bytes == name.as_bytes()), "missing drained span: {name}");
    }
}
