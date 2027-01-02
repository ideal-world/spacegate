use std::sync::{Once, OnceLock};
use std::time::Duration;

use opentelemetry::global;
use opentelemetry::trace::TracerProvider as _;
use opentelemetry_appender_tracing::layer::OpenTelemetryTracingBridge;
use opentelemetry_otlp::WithExportConfig;
use opentelemetry_sdk::propagation::TraceContextPropagator;
use opentelemetry_sdk::{
    logs::SdkLoggerProvider,
    metrics::{PeriodicReader, SdkMeterProvider},
    trace::{Sampler, SdkTracerProvider},
    Resource,
};
use spacegate_config::model::{ObservabilityConfig, ObservabilityRuntimeSnapshot, OtlpProtocol};
use tracing_subscriber::{filter::filter_fn, layer::SubscriberExt, util::SubscriberInitExt, EnvFilter, Layer};

static OTEL_GUARD: OnceLock<ObservabilityGuard> = OnceLock::new();
static OTEL_RUNTIME: OnceLock<ObservabilityRuntimeSnapshot> = OnceLock::new();

#[derive(Debug)]
pub struct ObservabilityGuard {
    tracer_provider: Option<SdkTracerProvider>,
    meter_provider: Option<SdkMeterProvider>,
    logger_provider: Option<SdkLoggerProvider>,
    shutdown: Once,
}

impl ObservabilityGuard {
    pub fn shutdown(&self) {
        self.shutdown.call_once(|| {
            if let Some(provider) = &self.tracer_provider {
                if let Err(err) = provider.shutdown() {
                    eprintln!("failed to shutdown otel tracer provider: {err}");
                }
            }
            if let Some(provider) = &self.meter_provider {
                if let Err(err) = provider.shutdown() {
                    eprintln!("failed to shutdown otel meter provider: {err}");
                }
            }
            if let Some(provider) = &self.logger_provider {
                if let Err(err) = provider.shutdown() {
                    eprintln!("failed to shutdown otel logger provider: {err}");
                }
            }
        });
    }
}

impl Drop for ObservabilityGuard {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub fn init(config: &ObservabilityConfig) {
    global::set_text_map_propagator(TraceContextPropagator::new());
    let config = config_with_env_overrides(config, |key| std::env::var(key));
    let _ = OTEL_GUARD.get_or_init(|| {
        let (guard, initialization_failed) = match build_guard(&config) {
            Ok(guard) => (guard, false),
            Err(err) => {
                eprintln!("failed to initialize OpenTelemetry, falling back to stdout tracing: {err}");
                init_stdout_only();
                (
                    ObservabilityGuard {
                        tracer_provider: None,
                        meter_provider: None,
                        logger_provider: None,
                        shutdown: Once::new(),
                    },
                    true,
                )
            }
        };
        let _ = OTEL_RUNTIME.set(ObservabilityRuntimeSnapshot {
            config: config.clone(),
            traces_active: guard.tracer_provider.is_some(),
            metrics_active: guard.meter_provider.is_some(),
            logs_active: guard.logger_provider.is_some(),
            initialization_failed,
        });
        guard
    });
}

/// 刷新并关闭已配置的 OpenTelemetry provider。
///
/// 进程宿主拥有关闭责任：先停止接收请求，等待网关在途 HTTP/SSE 请求和宿主队列排空，
/// 再退出异步 runtime，最后在同步进程退出边界调用此函数。
/// 配置监听器退出不会自动关闭 provider，以免丢失后续 drain 期间结束的 Span。
/// 未初始化时无操作；初始化后重复调用只执行一次刷新和关闭。
pub fn shutdown() {
    if let Some(guard) = OTEL_GUARD.get() {
        guard.shutdown();
    }
}

/// 返回首次初始化时的生效值；不重新读取环境变量，也不返回可能含凭据的 URI 部分。
pub fn runtime_snapshot() -> Option<ObservabilityRuntimeSnapshot> {
    let mut snapshot = OTEL_RUNTIME.get()?.clone();
    snapshot.config.otlp_endpoint = public_endpoint(&snapshot.config.otlp_endpoint);
    Some(snapshot)
}

fn public_endpoint(endpoint: &str) -> String {
    let endpoint = endpoint.split('#').next().unwrap_or_default();
    let Ok(uri) = endpoint.parse::<hyper::Uri>() else {
        return "[invalid endpoint]".into();
    };
    let (Some(scheme), Some(authority)) = (uri.scheme_str(), uri.authority()) else {
        return "[invalid endpoint]".into();
    };
    let host = authority.as_str().rsplit('@').next().unwrap_or_default();
    format!("{scheme}://{host}{}", uri.path())
}

// TODO(管理端 OTLP 配置): 可将进程全局配置交给 Admin 持久化并分发，避免手工修改集群变量。
// 实施前需明确环境变量覆盖规则、跨节点应用确认，并以可替换的 Provider 生命周期替代 OnceLock；
// 切换时须先刷新旧导出器再释放资源。单网关 parameters.observability 不能直接驱动进程全局配置。

fn config_with_env_overrides<F>(config: &ObservabilityConfig, mut get_env: F) -> ObservabilityConfig
where
    F: FnMut(&str) -> Result<String, std::env::VarError>,
{
    let mut config = config.clone();
    if let Ok(value) = get_env("SPACEGATE_OTEL_ENABLED") {
        if let Ok(value) = value.parse::<bool>() {
            config.enabled = value;
        }
    }
    if let Ok(value) = get_env("SPACEGATE_OTEL_SERVICE_NAME") {
        config.service_name = value;
    }
    if let Ok(value) = get_env("SPACEGATE_OTEL_ENDPOINT") {
        config.otlp_endpoint = value;
    }
    if let Ok(value) = get_env("SPACEGATE_OTEL_PROTOCOL") {
        if let Ok(value) = value.parse::<OtlpProtocol>() {
            config.protocol = value;
        }
    }
    if let Ok(value) = get_env("SPACEGATE_OTEL_TRACES_ENABLED") {
        if let Ok(value) = value.parse::<bool>() {
            config.traces.enabled = value;
        }
    }
    if let Ok(value) = get_env("SPACEGATE_OTEL_TRACES_SAMPLE_RATIO") {
        if let Ok(value) = value.parse::<f64>() {
            config.traces.sample_ratio = value;
        }
    }
    if let Ok(value) = get_env("SPACEGATE_OTEL_METRICS_ENABLED") {
        if let Ok(value) = value.parse::<bool>() {
            config.metrics.enabled = value;
        }
    }
    if let Ok(value) = get_env("SPACEGATE_OTEL_METRICS_EXPORT_INTERVAL_MS") {
        if let Ok(value) = value.parse::<u64>() {
            config.metrics.export_interval_ms = value;
        }
    }
    if let Ok(value) = get_env("SPACEGATE_OTEL_LOGS_ENABLED") {
        if let Ok(value) = value.parse::<bool>() {
            config.logs.enabled = value;
        }
    }
    if let Ok(value) = get_env("SPACEGATE_OTEL_LOGS_LEVEL") {
        config.logs.level = value;
    }
    config
}

fn build_guard(config: &ObservabilityConfig) -> Result<ObservabilityGuard, Box<dyn std::error::Error + Send + Sync>> {
    let env_filter = EnvFilter::from_default_env();
    let fmt_layer = tracing_subscriber::fmt::layer();
    if !config.enabled {
        tracing_subscriber::registry().with(env_filter).with(fmt_layer).try_init()?;
        return Ok(ObservabilityGuard {
            tracer_provider: None,
            meter_provider: None,
            logger_provider: None,
            shutdown: Once::new(),
        });
    }

    let resource = Resource::builder().with_service_name(config.service_name.clone()).build();
    let mut guard = ObservabilityGuard {
        tracer_provider: None,
        meter_provider: None,
        logger_provider: None,
        shutdown: Once::new(),
    };

    let trace_layer = if config.traces.enabled {
        match build_span_exporter(config) {
            Ok(exporter) => {
                let provider = SdkTracerProvider::builder()
                    .with_resource(resource.clone())
                    .with_sampler(Sampler::ParentBased(Box::new(Sampler::TraceIdRatioBased(config.traces.sample_ratio))))
                    .with_batch_exporter(exporter)
                    .build();
                let tracer = provider.tracer("spacegate");
                global::set_tracer_provider(provider.clone());
                guard.tracer_provider = Some(provider);
                Some(tracing_opentelemetry::layer().with_tracer(tracer).with_filter(filter_fn(keep_trace_metadata)).boxed())
            }
            Err(err) => {
                eprintln!("failed to initialize OpenTelemetry traces, disabling traces: {err}");
                None
            }
        }
    } else {
        None
    };

    if config.metrics.enabled {
        match build_metric_exporter(config) {
            Ok(exporter) => {
                let reader = PeriodicReader::builder(exporter).with_interval(metric_export_interval(config)).build();
                let provider = SdkMeterProvider::builder().with_resource(resource.clone()).with_reader(reader).build();
                global::set_meter_provider(provider.clone());
                guard.meter_provider = Some(provider);
            }
            Err(err) => {
                eprintln!("failed to initialize OpenTelemetry metrics, disabling metrics: {err}");
            }
        }
    }

    let log_layer = if config.logs.enabled {
        match build_log_exporter(config) {
            Ok(exporter) => {
                let provider = SdkLoggerProvider::builder().with_resource(resource).with_batch_exporter(exporter).build();
                let level_filter = log_level_filter(config);
                let layer = OpenTelemetryTracingBridge::new(&provider).with_filter(level_filter).boxed();
                guard.logger_provider = Some(provider);
                Some(layer)
            }
            Err(err) => {
                eprintln!("failed to initialize OpenTelemetry logs, disabling logs: {err}");
                None
            }
        }
    } else {
        None
    };

    tracing_subscriber::registry().with(env_filter).with(fmt_layer).with(trace_layer).with(log_layer).try_init()?;
    Ok(guard)
}

fn init_stdout_only() {
    let _ = tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::from_default_env()).try_init();
}

fn otlp_protocol(config: &ObservabilityConfig) -> opentelemetry_otlp::Protocol {
    match config.protocol {
        OtlpProtocol::Grpc => opentelemetry_otlp::Protocol::Grpc,
        OtlpProtocol::Http => opentelemetry_otlp::Protocol::HttpBinary,
    }
}

fn metric_export_interval(config: &ObservabilityConfig) -> Duration {
    Duration::from_millis(config.metrics.export_interval_ms)
}

fn log_level_filter(config: &ObservabilityConfig) -> tracing_subscriber::filter::LevelFilter {
    config.logs.level.parse::<tracing_subscriber::filter::LevelFilter>().unwrap_or(tracing_subscriber::filter::LevelFilter::INFO)
}

/// traces 只保留 span 和 WARN/ERROR 事件。
///
/// `http_access` 已经通过 logs 管道写入，`RUST_LOG=debug` 打开的插件调试事件也会
/// 被 tracing-opentelemetry 记录为 span event。若全部导出，会把同一条审计事实
/// 和大量调试上下文重复写入 `otel_traces`，显著放大采集与存储量。
fn keep_trace_metadata(metadata: &tracing::Metadata<'_>) -> bool {
    metadata.is_span() || *metadata.level() <= tracing::Level::WARN
}

fn build_span_exporter(config: &ObservabilityConfig) -> Result<opentelemetry_otlp::SpanExporter, opentelemetry_otlp::ExporterBuildError> {
    let timeout = Duration::from_secs(5);
    match config.protocol {
        OtlpProtocol::Grpc => opentelemetry_otlp::SpanExporter::builder().with_tonic().with_endpoint(config.otlp_endpoint.clone()).with_timeout(timeout).build(),
        OtlpProtocol::Http => {
            opentelemetry_otlp::SpanExporter::builder().with_http().with_endpoint(config.otlp_endpoint.clone()).with_protocol(otlp_protocol(config)).with_timeout(timeout).build()
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    };

    use opentelemetry::trace::{Span, Tracer};
    use opentelemetry_sdk::{
        error::OTelSdkResult,
        trace::{BatchConfigBuilder, BatchSpanProcessor, SpanData, SpanExporter},
    };
    use spacegate_config::model::{LogConfig, MetricConfig};

    use super::*;

    #[test]
    fn metric_export_interval_uses_configured_millis() {
        let config = ObservabilityConfig {
            metrics: MetricConfig {
                enabled: true,
                export_interval_ms: 15_000,
            },
            ..Default::default()
        };

        assert_eq!(metric_export_interval(&config), Duration::from_secs(15));
    }

    #[test]
    fn invalid_log_level_falls_back_to_info() {
        let config = ObservabilityConfig {
            logs: LogConfig {
                enabled: true,
                level: "not-a-level".to_string(),
            },
            ..Default::default()
        };

        assert_eq!(log_level_filter(&config), tracing_subscriber::filter::LevelFilter::INFO);
    }

    #[derive(Clone, Default)]
    struct TraceCapture {
        spans: std::sync::Arc<std::sync::Mutex<usize>>,
        events: std::sync::Arc<std::sync::Mutex<Vec<tracing::Level>>>,
    }

    impl<S: tracing::Subscriber> Layer<S> for TraceCapture {
        fn on_new_span(&self, _attrs: &tracing::span::Attributes<'_>, _id: &tracing::span::Id, _ctx: tracing_subscriber::layer::Context<'_, S>) {
            *self.spans.lock().expect("span capture lock") += 1;
        }

        fn on_event(&self, event: &tracing::Event<'_>, _ctx: tracing_subscriber::layer::Context<'_, S>) {
            self.events.lock().expect("event capture lock").push(*event.metadata().level());
        }
    }

    #[test]
    fn trace_filter_keeps_spans_and_warn_or_error_events() {
        let capture = TraceCapture::default();
        let subscriber = tracing_subscriber::registry().with(capture.clone().with_filter(filter_fn(keep_trace_metadata)));

        tracing::subscriber::with_default(subscriber, || {
            let _span = tracing::info_span!("captured_span").entered();
            tracing::debug!("debug event");
            tracing::info!("info event");
            tracing::warn!("warn event");
            tracing::error!("error event");
        });

        assert_eq!(*capture.spans.lock().expect("span capture lock"), 1);
        assert_eq!(*capture.events.lock().expect("event capture lock"), vec![tracing::Level::WARN, tracing::Level::ERROR]);
    }

    #[test]
    fn env_overrides_observability_config() {
        let config = config_with_env_overrides(&ObservabilityConfig::default(), |key| match key {
            "SPACEGATE_OTEL_ENABLED" => Ok("true".to_string()),
            "SPACEGATE_OTEL_SERVICE_NAME" => Ok("spacegate-k8s-test".to_string()),
            "SPACEGATE_OTEL_ENDPOINT" => Ok("http://otel-collector:4317".to_string()),
            "SPACEGATE_OTEL_PROTOCOL" => Ok("grpc".to_string()),
            "SPACEGATE_OTEL_TRACES_ENABLED" => Ok("true".to_string()),
            "SPACEGATE_OTEL_TRACES_SAMPLE_RATIO" => Ok("0.5".to_string()),
            "SPACEGATE_OTEL_METRICS_ENABLED" => Ok("true".to_string()),
            "SPACEGATE_OTEL_METRICS_EXPORT_INTERVAL_MS" => Ok("15000".to_string()),
            "SPACEGATE_OTEL_LOGS_ENABLED" => Ok("true".to_string()),
            "SPACEGATE_OTEL_LOGS_LEVEL" => Ok("warn".to_string()),
            _ => Err(std::env::VarError::NotPresent),
        });

        assert!(config.enabled);
        assert_eq!(config.service_name, "spacegate-k8s-test");
        assert_eq!(config.otlp_endpoint, "http://otel-collector:4317");
        assert_eq!(config.protocol, OtlpProtocol::Grpc);
        assert!(config.traces.enabled);
        assert_eq!(config.traces.sample_ratio, 0.5);
        assert!(config.metrics.enabled);
        assert_eq!(config.metrics.export_interval_ms, 15000);
        assert!(config.logs.enabled);
        assert_eq!(config.logs.level, "warn");
    }

    #[derive(Clone, Debug)]
    struct FlushExporter {
        exported: Arc<Mutex<usize>>,
        shutdowns: Arc<AtomicUsize>,
    }

    impl SpanExporter for FlushExporter {
        fn export(&self, batch: Vec<SpanData>) -> impl std::future::Future<Output = OTelSdkResult> + Send {
            *self.exported.lock().expect("export count lock") += batch.len();
            std::future::ready(Ok(()))
        }

        fn shutdown_with_timeout(&self, _timeout: std::time::Duration) -> OTelSdkResult {
            self.shutdowns.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    #[test]
    fn observability_guard_shutdown_flushes_and_is_idempotent() {
        let exported = Arc::new(Mutex::new(0));
        let shutdowns = Arc::new(AtomicUsize::new(0));
        let exporter = FlushExporter {
            exported: exported.clone(),
            shutdowns: shutdowns.clone(),
        };
        let processor = BatchSpanProcessor::builder(exporter).with_batch_config(BatchConfigBuilder::default().with_scheduled_delay(Duration::from_secs(3600)).build()).build();
        let provider = SdkTracerProvider::builder().with_span_processor(processor).build();
        let tracer = provider.tracer("shutdown-test");
        let mut span = tracer.span_builder("tail-span").start(&tracer);
        span.end();
        assert_eq!(*exported.lock().expect("export count lock"), 0);

        let guard = ObservabilityGuard {
            tracer_provider: Some(provider),
            meter_provider: None,
            logger_provider: None,
            shutdown: Once::new(),
        };
        guard.shutdown();
        guard.shutdown();

        assert_eq!(*exported.lock().expect("export count lock"), 1);
        assert_eq!(shutdowns.load(Ordering::SeqCst), 1);
    }
}

fn build_metric_exporter(config: &ObservabilityConfig) -> Result<opentelemetry_otlp::MetricExporter, opentelemetry_otlp::ExporterBuildError> {
    let timeout = Duration::from_secs(5);
    match config.protocol {
        OtlpProtocol::Grpc => opentelemetry_otlp::MetricExporter::builder().with_tonic().with_endpoint(config.otlp_endpoint.clone()).with_timeout(timeout).build(),
        OtlpProtocol::Http => {
            opentelemetry_otlp::MetricExporter::builder().with_http().with_endpoint(config.otlp_endpoint.clone()).with_protocol(otlp_protocol(config)).with_timeout(timeout).build()
        }
    }
}

fn build_log_exporter(config: &ObservabilityConfig) -> Result<opentelemetry_otlp::LogExporter, opentelemetry_otlp::ExporterBuildError> {
    let timeout = Duration::from_secs(5);
    match config.protocol {
        OtlpProtocol::Grpc => opentelemetry_otlp::LogExporter::builder().with_tonic().with_endpoint(config.otlp_endpoint.clone()).with_timeout(timeout).build(),
        OtlpProtocol::Http => {
            opentelemetry_otlp::LogExporter::builder().with_http().with_endpoint(config.otlp_endpoint.clone()).with_protocol(otlp_protocol(config)).with_timeout(timeout).build()
        }
    }
}
