use std::{collections::HashSet, convert::Infallible, net::TcpListener, time::Duration};

use hyper::{service::service_fn, Response};
use opentelemetry::trace::TracerProvider;
use opentelemetry_sdk::trace::SdkTracerProvider;
use spacegate_kernel::{listener::SgListen, service::Http, ArcHyperService, CancellationToken, SgBody, SgRequest};
use tokio::sync::mpsc;
use tracing::{field::Visit, Event, Subscriber};
use tracing_subscriber::{layer::Context, prelude::*};

#[derive(Default)]
struct AccessLog {
    is_access: bool,
    trace_id: String,
    peer_addr: String,
}

impl Visit for AccessLog {
    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        if field.name() == "event" {
            self.is_access = value == "http_access";
        }
    }

    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        match field.name() {
            "trace_id" => self.trace_id = format!("{value:?}"),
            "peer_addr" => self.peer_addr = format!("{value:?}"),
            _ => {}
        }
    }
}

struct CaptureAccess(mpsc::UnboundedSender<AccessLog>);

impl<Sub: Subscriber> tracing_subscriber::Layer<Sub> for CaptureAccess {
    fn on_event(&self, event: &Event<'_>, _: Context<'_, Sub>) {
        let mut log = AccessLog::default();
        event.record(&mut log);
        if log.is_access {
            self.0.send(log).expect("access log receiver");
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn keep_alive_requests_have_independent_traces_and_propagate_valid_parents() {
    let provider = SdkTracerProvider::builder().build();
    let (logs, mut received) = mpsc::unbounded_channel();
    let subscriber = tracing_subscriber::registry().with(tracing_opentelemetry::layer().with_tracer(provider.tracer("keep-alive"))).with(CaptureAccess(logs));
    let _guard = tracing::subscriber::set_default(subscriber);

    let echo = ArcHyperService::new(service_fn(|request: SgRequest| async move {
        let mut parents = request.headers().get_all("traceparent").iter();
        let parent = parents.next().expect("upstream traceparent");
        assert!(parents.next().is_none());
        Ok::<_, Infallible>(Response::new(SgBody::full(parent.as_bytes().to_vec())))
    }));
    let probe = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).expect("bind ephemeral port");
    let address = probe.local_addr().expect("listener address");
    let cancel = CancellationToken::new();
    let listener = SgListen::new(address, cancel.clone()).with_service(Http::new(echo));
    let client = reqwest::Client::builder().no_proxy().http1_only().build().expect("HTTP/1.1 client");
    let valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    let malformed = "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01";
    let pattern = regex::Regex::new(r"^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$").expect("traceparent pattern");
    let requests = async {
        let mut traces = HashSet::new();
        let mut connection = None;
        for incoming in [None, None, None, None, None, Some(valid), Some(malformed)] {
            let mut request = client.get(format!("http://{address}/"));
            if let Some(parent) = incoming {
                request = request.header("traceparent", parent);
            }
            let response = request.send().await.expect("send request");
            assert_eq!(response.version(), reqwest::Version::HTTP_11);
            assert_eq!(response.status(), reqwest::StatusCode::OK);
            assert_eq!(response.headers().get_all("traceparent").iter().count(), 1);
            let parent = response.headers()["traceparent"].to_str().expect("response traceparent").to_owned();
            let upstream = response.text().await.expect("upstream echo");
            assert_eq!(upstream, parent);
            let fields = pattern.captures(&parent).expect("valid W3C traceparent");
            let (trace_id, span_id) = (&fields[1], &fields[2]);
            assert_ne!(trace_id, "00000000000000000000000000000000");
            assert_ne!(span_id, "0000000000000000");
            assert!(traces.insert(trace_id.to_owned()), "reused trace ID: {trace_id}");
            if incoming == Some(valid) {
                assert_eq!(trace_id, "4bf92f3577b34da6a3ce929d0e0e4736");
                assert_ne!(span_id, "00f067aa0ba902b7");
            }
            let log = received.recv().await.expect("http_access event");
            assert_eq!(log.trace_id, trace_id);
            // 客户端连接池可能自动重连，用服务端实际看到的源端口验证连接复用。
            assert!(!log.peer_addr.is_empty());
            assert_eq!(connection.get_or_insert_with(|| log.peer_addr.clone()), &log.peer_addr);
        }
        cancel.cancel();
    };
    drop(probe);
    tokio::time::timeout(Duration::from_secs(10), async {
        let (result, ()) = tokio::join!(biased; listener.listen(), requests);
        result.expect("listener shutdown");
    })
    .await
    .expect("keep-alive test timed out");
}
