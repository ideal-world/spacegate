use std::io::{BufRead, BufReader, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::time::Duration;

use serde::Deserialize;
use spacegate_plugin_abi::{
    export_dynamic_plugins, AbiError, AbiHeaderOp, AbiPluginConfig, AbiRequest, AbiRequestOutcome, AbiResponse, AbiResponseOutcome, AbiTelemetryField, DynamicPlugin,
    SG_CAP_REQUEST_BODY, SG_CAP_REQUEST_PHASE, SG_CAP_RESPONSE_BODY, SG_CAP_RESPONSE_PHASE, SG_CAP_SCHEMA_JSON, SG_CAP_TELEMETRY,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RedisGuardConfig {
    marker: Option<String>,
    cache_url: Option<String>,
    context_drop_log: Option<PathBuf>,
    #[serde(default)]
    on_redis_error: ErrorBehavior,
    #[serde(default)]
    on_request_mode: RequestMode,
    #[serde(default)]
    on_response_mode: ResponseMode,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ErrorBehavior {
    #[default]
    Error,
    Panic,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum RequestMode {
    #[default]
    Pass,
    ShortCircuit,
    Panic,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ResponseMode {
    #[default]
    Pass,
    Panic,
}

struct RedisGuardPlugin {
    marker: String,
    redis_status: String,
    context_drop_log: Option<PathBuf>,
    on_request_mode: RequestMode,
    on_response_mode: ResponseMode,
}

struct RequestCtx {
    trace_tag: String,
    drop_log: Option<PathBuf>,
}

impl Drop for RequestCtx {
    fn drop(&mut self) {
        if let Some(path) = &self.drop_log {
            let mut log = std::fs::OpenOptions::new().append(true).open(path).expect("open context drop log");
            writeln!(log, "drop").expect("record context drop");
        }
    }
}

impl DynamicPlugin for RedisGuardPlugin {
    const CODE: &'static str = "redis-guard";
    const CAPABILITIES: u64 = SG_CAP_REQUEST_BODY | SG_CAP_REQUEST_PHASE | SG_CAP_RESPONSE_BODY | SG_CAP_RESPONSE_PHASE | SG_CAP_SCHEMA_JSON | SG_CAP_TELEMETRY;
    const META_JSON: &'static str = r#"{"title":"Redis Guard","version":"1.0.0","description":"C ABI v1 Redis test plugin"}"#;
    type RequestContext = RequestCtx;

    fn schema_json() -> Option<String> {
        Some(
            r#"{
                "$schema": "http://json-schema.org/draft-07/schema#",
                "title": "Redis Guard Config",
                "type": "object",
                "properties": {
                    "marker": { "type": "string" },
                    "cache_url": { "type": "string" }
                }
            }"#
            .to_string(),
        )
    }

    fn create(config: AbiPluginConfig) -> Result<Self, AbiError> {
        let cfg: RedisGuardConfig = serde_json::from_value(config.spec).map_err(|err| AbiError::invalid_config(err.to_string()))?;
        let marker = cfg.marker.unwrap_or_else(|| "ready".to_string());
        let mut redis_status = "disabled".to_string();

        if let Some(url) = cfg.cache_url {
            match check_redis_resp(&url) {
                Ok(()) => {
                    redis_status = "redis-ok".to_string();
                }
                Err(reason) => match cfg.on_redis_error {
                    ErrorBehavior::Error => return Err(AbiError::runtime(reason)),
                    ErrorBehavior::Panic => panic!("redis-guard forced startup panic: {reason}"),
                },
            }
        }

        Ok(Self {
            marker,
            redis_status,
            context_drop_log: cfg.context_drop_log,
            on_request_mode: cfg.on_request_mode,
            on_response_mode: cfg.on_response_mode,
        })
    }

    fn on_request(&self, req: AbiRequest<'_>) -> Result<(AbiRequestOutcome, Self::RequestContext), AbiError> {
        if let Some(sleep_ms) = req.meta.header("x-force-sleep-ms").and_then(|v| v.parse::<u64>().ok()) {
            std::thread::sleep(Duration::from_millis(sleep_ms));
        }
        if req.meta.header("x-force-req-panic") == Some("1") || matches!(self.on_request_mode, RequestMode::Panic) {
            panic!("redis-guard forced request panic");
        }
        if req.meta.header("x-deny") == Some("1") || matches!(self.on_request_mode, RequestMode::ShortCircuit) {
            let outcome = AbiRequestOutcome::short_circuit(401, vec![("x-guard-denied".to_string(), self.marker.clone())], b"denied by redis-guard".to_vec());
            return Ok((
                outcome,
                RequestCtx {
                    trace_tag: "denied".to_string(),
                    drop_log: self.context_drop_log.clone(),
                },
            ));
        }

        let trace_tag = format!("{}:{}", self.marker, self.redis_status);
        let outcome = AbiRequestOutcome::continue_with(
            None,
            vec![AbiHeaderOp::Set {
                name: "x-redis-checked".to_string(),
                value: self.redis_status.clone(),
            }],
            None,
            vec![AbiTelemetryField {
                namespace: Some("redis_guard".to_string()),
                key: "status".to_string(),
                value: self.redis_status.clone(),
            }],
        );
        Ok((
            outcome,
            RequestCtx {
                trace_tag,
                drop_log: self.context_drop_log.clone(),
            },
        ))
    }

    fn on_response(&self, resp: AbiResponse<'_>, ctx: Option<Self::RequestContext>) -> Result<AbiResponseOutcome, AbiError> {
        if resp.meta.header("x-force-resp-panic") == Some("1") || matches!(self.on_response_mode, ResponseMode::Panic) {
            panic!("redis-guard forced response panic");
        }
        let tag = ctx.map(|mut context| std::mem::take(&mut context.trace_tag)).unwrap_or_else(|| "no-ctx".to_string());
        Ok(AbiResponseOutcome::continue_with(
            None,
            vec![
                AbiHeaderOp::Set {
                    name: "x-native-marker".to_string(),
                    value: self.marker.clone(),
                },
                AbiHeaderOp::Set {
                    name: "x-ctx-trace".to_string(),
                    value: tag,
                },
            ],
            None,
            vec![AbiTelemetryField {
                namespace: Some("redis_guard".to_string()),
                key: "resp_status".to_string(),
                value: resp.meta.status.to_string(),
            }],
        ))
    }
}

fn check_redis_resp(url: &str) -> Result<(), String> {
    let rest = url.strip_prefix("redis://").ok_or_else(|| format!("invalid cache_url scheme: {url}"))?;
    let (auth, host_and_path) = match rest.split_once('@') {
        Some((creds, addr)) => (Some(creds), addr),
        None => (None, rest),
    };
    let host_port = host_and_path.split('/').next().unwrap_or("");
    if host_port.is_empty() {
        return Err(format!("invalid cache_url host: {url}"));
    }

    let timeout = Duration::from_secs(1);
    let mut addrs = host_port.to_socket_addrs().map_err(|e| format!("failed to resolve redis host '{host_port}': {e}"))?;
    let addr = addrs.next().ok_or_else(|| format!("no address resolved for '{host_port}'"))?;
    let mut stream = TcpStream::connect_timeout(&addr, timeout).map_err(|e| format!("redis connect failed ({addr}): {e}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let mut reader = BufReader::new(stream.try_clone().map_err(|e| format!("tcp clone failed: {e}"))?);

    if let Some(creds) = auth {
        let password = creds.split_once(':').map(|(_, p)| p).unwrap_or(creds);
        if !password.is_empty() {
            write!(stream, "*2\r\n$4\r\nAUTH\r\n${}\r\n{}\r\n", password.len(), password).map_err(|e| format!("redis write AUTH failed: {e}"))?;
            stream.flush().map_err(|e| format!("redis flush AUTH failed: {e}"))?;
            let mut line = String::new();
            reader.read_line(&mut line).map_err(|e| format!("redis read AUTH failed: {e}"))?;
            if !line.starts_with("+OK") {
                return Err(format!("redis authentication failed: {}", line.trim()));
            }
        }
    }

    stream.write_all(b"*1\r\n$4\r\nPING\r\n").map_err(|e| format!("redis write PING failed: {e}"))?;
    stream.flush().map_err(|e| format!("redis flush PING failed: {e}"))?;
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|e| format!("redis read PING failed: {e}"))?;
    if !line.starts_with("+PONG") {
        return Err(format!("unexpected redis PING reply: {}", line.trim()));
    }
    Ok(())
}

export_dynamic_plugins! {
    RedisGuardPlugin
}
