use std::convert::Infallible;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use hyper::body::{Body, Bytes, Frame, SizeHint};
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use serde_json::json;
use spacegate_kernel::helper_layers::function::Inner;
use spacegate_kernel::observability::TelemetryContext;
use spacegate_kernel::service::http_route::HttpBackend;
use spacegate_kernel::{ArcHyperService, SgBody};
use spacegate_model::{PluginConfig, PluginInstanceId, PluginInstanceName};
use spacegate_plugin::mount::MountPointIndex;
use spacegate_plugin::PluginRepository;
use tower_layer::Layer;

struct CountingBody {
    chunks: Vec<Bytes>,
    index: usize,
    infinite: bool,
    polls: Arc<AtomicUsize>,
}

impl Body for CountingBody {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(mut self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        self.polls.fetch_add(1, Ordering::SeqCst);
        if let Some(chunk) = self.chunks.get(self.index).cloned() {
            self.index += 1;
            return Poll::Ready(Some(Ok(Frame::data(chunk))));
        }
        if self.infinite {
            return Poll::Ready(Some(Ok(Frame::data(Bytes::from_static(b"x")))));
        }
        Poll::Ready(None)
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::new()
    }
}

fn dylib_filename(crate_lib_name: &str) -> String {
    if cfg!(target_os = "macos") {
        format!("lib{crate_lib_name}.dylib")
    } else if cfg!(target_os = "windows") {
        format!("{crate_lib_name}.dll")
    } else {
        format!("lib{crate_lib_name}.so")
    }
}

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().and_then(Path::parent).expect("workspace root").to_path_buf()
}

fn build_workspace_cdylib(package: &str, lib_name: &str) -> PathBuf {
    let root = workspace_root();
    let status = Command::new(env!("CARGO")).current_dir(&root).args(["build", "-p", package]).status().expect("run cargo build for workspace cdylib");
    assert!(status.success(), "cargo build -p {package} failed");
    let lib_path = root.join("target").join("debug").join(dylib_filename(lib_name));
    assert!(lib_path.is_file(), "expected built dylib at {}", lib_path.display());
    lib_path
}

fn build_fixture_cdylib(manifest_path: &Path, lib_name: &str, target_dir: &Path) -> PathBuf {
    let status = Command::new(env!("CARGO"))
        .args([
            "build",
            "--manifest-path",
            manifest_path.to_str().expect("utf8 manifest path"),
            "--target-dir",
            target_dir.to_str().expect("utf8 target dir"),
        ])
        .status()
        .expect("run cargo build for fixture cdylib");
    assert!(status.success(), "cargo build for {} failed", manifest_path.display());
    let lib_path = target_dir.join("debug").join(dylib_filename(lib_name));
    assert!(lib_path.is_file(), "expected built fixture dylib at {}", lib_path.display());
    lib_path
}

fn compile_raw_cdylib(dir: &Path, name: &str, source: &str, extra_args: &[&str]) -> PathBuf {
    let src_path = dir.join(format!("{name}.rs"));
    std::fs::write(&src_path, source).expect("write rust fixture source");
    let out_path = dir.join(dylib_filename(name));
    let mut cmd = Command::new("rustc");
    cmd.args(["--crate-type", "cdylib", "--edition", "2021"]).args(extra_args).arg(&src_path).arg("-o").arg(&out_path);
    let output = cmd.output().expect("invoke rustc for raw cdylib");
    assert!(
        output.status.success(),
        "rustc failed for {name}:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    out_path
}

struct MockRedisServer {
    port: u16,
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl MockRedisServer {
    fn start(expected_password: &str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock redis listener");
        listener.set_nonblocking(true).expect("set nonblocking");
        let port = listener.local_addr().expect("local addr").port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = stop.clone();
        let password = expected_password.to_string();

        let handle = std::thread::spawn(move || {
            while !stop_clone.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let mut reader = BufReader::new(stream.try_clone().expect("clone tcp stream"));
                        loop {
                            let Some(cmd) = read_resp_command(&mut reader) else {
                                break;
                            };
                            let upper = cmd.first().map(|s| s.to_ascii_uppercase()).unwrap_or_default();
                            match upper.as_str() {
                                "AUTH" => {
                                    let supplied = cmd.get(1).map(String::as_str).unwrap_or("");
                                    if supplied == password {
                                        let _ = stream.write_all(b"+OK\r\n");
                                    } else {
                                        let _ = stream.write_all(b"-WRONGPASS invalid username-password pair\r\n");
                                    }
                                    let _ = stream.flush();
                                }
                                "PING" => {
                                    let _ = stream.write_all(b"+PONG\r\n");
                                    let _ = stream.flush();
                                }
                                _ => {
                                    let _ = stream.write_all(b"-ERR unknown command\r\n");
                                    let _ = stream.flush();
                                }
                            }
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        Self { port, stop, handle: Some(handle) }
    }
}

impl Drop for MockRedisServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        let _ = std::net::TcpStream::connect(("127.0.0.1", self.port));
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn read_resp_command<R: BufRead>(reader: &mut R) -> Option<Vec<String>> {
    let mut header = String::new();
    let n = reader.read_line(&mut header).ok()?;
    if n == 0 {
        return None;
    }
    let count: usize = header.trim().strip_prefix('*')?.parse().ok()?;
    let mut args = Vec::with_capacity(count);
    for _ in 0..count {
        let mut len_line = String::new();
        reader.read_line(&mut len_line).ok()?;
        let len: usize = len_line.trim().strip_prefix('$')?.parse().ok()?;
        let mut buf = vec![0u8; len + 2];
        reader.read_exact(&mut buf).ok()?;
        args.push(String::from_utf8_lossy(&buf[..len]).into_owned());
    }
    Some(args)
}

fn build_plugin_service(
    repo: &PluginRepository,
    id: PluginInstanceId,
    upstream_hits: Arc<AtomicUsize>,
    force_resp_panic_header: bool,
) -> impl Fn(Request<SgBody>) -> futures_util::future::BoxFuture<'static, Response<SgBody>> {
    let mut backend = HttpBackend::builder().build();
    repo.mount(
        &mut backend,
        MountPointIndex::HttpBackend {
            gateway: "test-gw".into(),
            route: "test-route".into(),
            rule: 0,
            backend: 0,
        },
        id,
    )
    .expect("mount dynamic plugin instance");
    let layer = backend.plugins.pop().expect("mounted layer");

    let upstream = ArcHyperService::new(service_fn(move |req: Request<SgBody>| {
        let upstream_hits = upstream_hits.clone();
        async move {
            upstream_hits.fetch_add(1, Ordering::SeqCst);
            let checked = req.headers().get("x-redis-checked").and_then(|v| v.to_str().ok()).unwrap_or("missing").to_string();
            let mut resp = Response::new(SgBody::full(format!("upstream:{checked}")));
            if force_resp_panic_header || req.headers().get("x-trigger-resp-panic").is_some() {
                resp.headers_mut().insert("x-force-resp-panic", hyper::header::HeaderValue::from_static("1"));
            }
            Ok::<_, std::convert::Infallible>(resp)
        }
    }));
    let svc = layer.layer(upstream);

    move |req: Request<SgBody>| {
        let inner = Inner::new(svc.clone());
        Box::pin(async move { inner.call(req).await })
    }
}

fn build_plugin_service_with_response_body(
    repo: &PluginRepository,
    id: PluginInstanceId,
    upstream_hits: Arc<AtomicUsize>,
    response_body: Arc<Mutex<Option<SgBody>>>,
) -> impl Fn(Request<SgBody>) -> futures_util::future::BoxFuture<'static, Response<SgBody>> {
    let mut backend = HttpBackend::builder().build();
    repo.mount(
        &mut backend,
        MountPointIndex::HttpBackend {
            gateway: "test-gw".into(),
            route: "test-route-response-body".into(),
            rule: 0,
            backend: 0,
        },
        id,
    )
    .expect("mount dynamic plugin instance");
    let layer = backend.plugins.pop().expect("mounted layer");

    let upstream = ArcHyperService::new(service_fn(move |_req: Request<SgBody>| {
        let upstream_hits = upstream_hits.clone();
        let response_body = response_body.clone();
        async move {
            upstream_hits.fetch_add(1, Ordering::SeqCst);
            let body = response_body.lock().expect("response body lock").take().unwrap_or_else(SgBody::empty);
            Ok::<_, Infallible>(Response::new(body))
        }
    }));
    let svc = layer.layer(upstream);

    move |req: Request<SgBody>| {
        let inner = Inner::new(svc.clone());
        Box::pin(async move { inner.call(req).await })
    }
}

fn build_plugin_service_echoing_body(
    repo: &PluginRepository,
    id: PluginInstanceId,
    upstream_hits: Arc<AtomicUsize>,
) -> impl Fn(Request<SgBody>) -> futures_util::future::BoxFuture<'static, Response<SgBody>> {
    let mut backend = HttpBackend::builder().build();
    repo.mount(
        &mut backend,
        MountPointIndex::HttpBackend {
            gateway: "test-gw".into(),
            route: "test-route-echo-body".into(),
            rule: 0,
            backend: 0,
        },
        id,
    )
    .expect("mount dynamic plugin instance");
    let layer = backend.plugins.pop().expect("mounted layer");

    let upstream = ArcHyperService::new(service_fn(move |req: Request<SgBody>| {
        let upstream_hits = upstream_hits.clone();
        async move {
            upstream_hits.fetch_add(1, Ordering::SeqCst);
            let body = req.into_body().dump().await.expect("dump request body");
            let bytes = body.get_dumped().cloned().unwrap_or_default();
            Ok::<_, Infallible>(Response::new(SgBody::full(bytes)))
        }
    }));
    let svc = layer.layer(upstream);

    move |req: Request<SgBody>| {
        let inner = Inner::new(svc.clone());
        Box::pin(async move { inner.call(req).await })
    }
}

#[tokio::test]
async fn loads_and_executes_sayhello_abi_v1_cdylib() {
    let dylib_path = build_workspace_cdylib("sayhello", "sayhello");
    let repo = PluginRepository::new();

    unsafe {
        repo.register_dylib(&dylib_path).expect("sayhello C ABI v1 dylib should load");
    }

    let list = repo.plugin_list();
    let attr = list.iter().find(|p| p.code == "sayhello").expect("sayhello registered");
    assert_eq!(attr.meta.title.as_deref(), Some("Say Hello"));

    let id = PluginInstanceId {
        code: "sayhello".into(),
        name: PluginInstanceName::named("demo"),
    };
    repo.create_or_update_instance(PluginConfig::new(id.clone(), json!({}))).expect("create sayhello instance");

    let hits = Arc::new(AtomicUsize::new(0));
    let call_svc = build_plugin_service(&repo, id, hits.clone(), false);
    let resp = call_svc(Request::new(SgBody::empty())).await;

    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers().get("hello").and_then(|v| v.to_str().ok()), Some("world"));
    assert_eq!(hits.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn redis_plugin_cross_feature_abi_and_panic_isolation() {
    let fixture_manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("abi_redis_fixture").join("Cargo.toml");
    let target_dir = workspace_root().join("target").join("abi-redis-fixture-target");
    let dylib_path = build_fixture_cdylib(&fixture_manifest, "abi_redis_fixture", &target_dir);

    let repo = PluginRepository::new();
    unsafe {
        repo.register_dylib(&dylib_path).expect("redis fixture C ABI v1 dylib should load");
    }

    // Verify plugin metadata & JSON Schema survived across C ABI despite mismatched serde_json features.
    let list = repo.plugin_list();
    let attr = list.iter().find(|p| p.code == "redis-guard").expect("redis-guard registered");
    assert_eq!(attr.meta.title.as_deref(), Some("Redis Guard"));

    let redis = MockRedisServer::start("secret-pass");
    let ok_url = format!("redis://:secret-pass@127.0.0.1:{}/0", redis.port);
    let wrong_pass_url = format!("redis://:wrong@127.0.0.1:{}/0", redis.port);
    let refused_url = "redis://127.0.0.1:1/0".to_string();

    let id = PluginInstanceId {
        code: "redis-guard".into(),
        name: PluginInstanceName::named("primary"),
    };

    // 1. Valid Redis config initializes cleanly.
    repo.create_or_update_instance(PluginConfig::new(id.clone(), json!({ "marker": "configured-ok", "cache_url": ok_url })))
        .expect("valid redis config should create instance");

    let hits = Arc::new(AtomicUsize::new(0));
    let call_svc = build_plugin_service(&repo, id.clone(), hits.clone(), false);

    // 2. Normal request flows through on_request -> upstream -> on_response and records telemetry.
    let telemetry = TelemetryContext::default();
    let mut req = Request::new(SgBody::empty());
    req.extensions_mut().insert(telemetry.clone());
    let resp = call_svc(req).await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers().get("x-native-marker").and_then(|v| v.to_str().ok()), Some("configured-ok"));
    assert_eq!(resp.headers().get("x-ctx-trace").and_then(|v| v.to_str().ok()), Some("configured-ok:redis-ok"));
    let body = resp.into_body().dump().await.expect("dump resp body");
    assert_eq!(body.get_dumped().map(|b| b.as_ref()), Some(b"upstream:redis-ok".as_slice()));
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    let snap = telemetry.snapshot();
    assert_eq!(snap.get("redis_guard.status").map(String::as_str), Some("redis-ok"));
    assert_eq!(snap.get("redis_guard.resp_status").map(String::as_str), Some("200"));

    // 3. Short-circuit request returns 401 without hitting upstream.
    let mut denied_req = Request::new(SgBody::empty());
    denied_req.headers_mut().insert("x-deny", hyper::header::HeaderValue::from_static("1"));
    let resp = call_svc(denied_req).await;
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(resp.headers().get("x-guard-denied").and_then(|v| v.to_str().ok()), Some("configured-ok"));
    let body = resp.into_body().dump().await.expect("dump denied body");
    assert_eq!(body.get_dumped().map(|b| b.as_ref()), Some(b"denied by redis-guard".as_slice()));
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    // 4. Invalid config / unknown key / wrong Redis password / refused Redis fail gracefully without crash.
    let err = repo.create_or_update_instance(PluginConfig::new(id.clone(), json!({ "redis_url": ok_url }))).expect_err("unknown field must fail");
    assert!(err.to_string().contains("INVALID_CONFIG"), "unexpected err: {err}");

    let err = repo.create_or_update_instance(PluginConfig::new(id.clone(), json!({ "cache_url": wrong_pass_url }))).expect_err("wrong redis password must fail");
    assert!(err.to_string().contains("authentication failed"), "unexpected err: {err}");

    let err = repo.create_or_update_instance(PluginConfig::new(id.clone(), json!({ "cache_url": refused_url }))).expect_err("refused redis must fail");
    assert!(err.to_string().contains("RUNTIME_ERROR"), "unexpected err: {err}");

    // 5. Startup/create panic (reproducing old redis-panic crash) is caught inside the FFI boundary!
    let err = repo
        .create_or_update_instance(PluginConfig::new(id.clone(), json!({ "cache_url": refused_url, "on_redis_error": "panic" })))
        .expect_err("panic in create must convert to Err instead of crashing process");
    let err_msg = err.to_string();
    assert!(err_msg.contains("PANICKED"), "expected PANICKED status in: {err_msg}");
    assert!(err_msg.contains("redis-guard forced startup panic"), "missing panic detail in: {err_msg}");

    // 6. Runtime panics in on_request and on_response return 500 and keep the gateway alive.
    let mut panic_req = Request::new(SgBody::empty());
    panic_req.headers_mut().insert("x-force-req-panic", hyper::header::HeaderValue::from_static("1"));
    let resp = call_svc(panic_req).await;
    assert_eq!(resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(resp.headers().get("X-Plugin-Error").and_then(|v| v.to_str().ok()), Some("redis-guard"));
    let body = resp.into_body().dump().await.expect("dump panic req body");
    let body_text = String::from_utf8_lossy(body.get_dumped().expect("dumped"));
    assert!(body_text.contains("PANICKED"), "expected PANICKED in body: {body_text}");

    let mut panic_resp_req = Request::new(SgBody::empty());
    panic_resp_req.headers_mut().insert("x-trigger-resp-panic", hyper::header::HeaderValue::from_static("1"));
    let resp = call_svc(panic_resp_req).await;
    assert_eq!(resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(resp.headers().get("X-Plugin-Error").and_then(|v| v.to_str().ok()), Some("redis-guard"));
    let body = resp.into_body().dump().await.expect("dump panic resp body");
    let body_text = String::from_utf8_lossy(body.get_dumped().expect("dumped"));
    assert!(body_text.contains("PANICKED"), "expected PANICKED in body: {body_text}");

    // 7. Subsequent normal request still succeeds because the previous healthy instance remained intact.
    let resp = call_svc(Request::new(SgBody::empty())).await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers().get("x-native-marker").and_then(|v| v.to_str().ok()), Some("configured-ok"));

    // 8. Hot-update and removal cleanly destroy previous plugin instances.
    repo.create_or_update_instance(PluginConfig::new(id.clone(), json!({ "marker": "hot-updated", "cache_url": ok_url }))).expect("hot update instance");
    let resp = call_svc(Request::new(SgBody::empty())).await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers().get("x-native-marker").and_then(|v| v.to_str().ok()), Some("hot-updated"));

    repo.remove_instance(&id).expect("remove instance");
}

#[test]
fn rejects_legacy_rust_register_plugin_without_invoking_it() {
    let dir = std::env::temp_dir().join(format!("sg-abi-legacy-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp dir");

    // Simulate a legacy unsafe `extern "Rust" fn register` plugin.
    // If the host ever called `register`, this test process would immediately abort.
    let legacy_lib = compile_raw_cdylib(
        &dir,
        "legacy_crash_plugin",
        r#"
        #[no_mangle]
        pub extern "C" fn register(_repo: *const std::ffi::c_void) {
            std::process::abort();
        }
        "#,
        &[],
    );

    let repo = PluginRepository::new();
    let err = unsafe { repo.register_dylib(&legacy_lib) }.expect_err("legacy register-only library must be rejected");
    let msg = err.to_string();
    assert!(msg.contains("rejected legacy unsafe extern \"Rust\" plugin"), "unexpected error: {msg}");
    assert!(repo.plugin_list().is_empty(), "rejected legacy library must not register any plugins");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn rejects_incompatible_abi_handshake_and_panic_abort_dylibs() {
    let dir = std::env::temp_dir().join(format!("sg-abi-handshake-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let repo = PluginRepository::new();

    // 1. Corrupt non-library file.
    let corrupt_path = dir.join(dylib_filename("corrupt"));
    std::fs::write(&corrupt_path, b"not a valid shared object").expect("write corrupt file");
    assert!(unsafe { repo.register_dylib(&corrupt_path) }.is_err());

    // 2. Empty library missing both v1 entry and legacy register.
    let missing_sym = compile_raw_cdylib(
        &dir,
        "missing_sym",
        r#"
        #[no_mangle]
        pub extern "C" fn unrelated_symbol() -> i32 { 42 }
        "#,
        &[],
    );
    let err = unsafe { repo.register_dylib(&missing_sym) }.expect_err("missing symbol must fail");
    assert!(err.to_string().contains("spacegate_plugin_abi_v1"), "unexpected error: {err}");

    // 3. Incompatible ABI major version (v99).
    let bad_major = compile_raw_cdylib(
        &dir,
        "bad_major",
        r#"
        #[repr(C)]
        pub struct Manifest {
            magic: [u8; 8],
            struct_size: u32,
            abi_major: u32,
            abi_minor: u32,
            reserved: u32,
            flags: u64,
            required_host_caps: u64,
            provided_caps: u64,
            plugin_count: usize,
            plugins: *const std::ffi::c_void,
            free_buffer: extern "C" fn(*mut u8, usize, usize),
        }
        unsafe impl Sync for Manifest {}
        extern "C" fn noop_free(_: *mut u8, _: usize, _: usize) {}
        static MANIFEST: Manifest = Manifest {
            magic: *b"SGABI\0\x01\0",
            struct_size: std::mem::size_of::<Manifest>() as u32,
            abi_major: 99,
            abi_minor: 0,
            reserved: 0,
            flags: 1,
            required_host_caps: 1,
            provided_caps: 1,
            plugin_count: 1,
            plugins: std::ptr::null(),
            free_buffer: noop_free,
        };
        #[no_mangle]
        pub extern "C" fn spacegate_plugin_abi_v1() -> *const Manifest { &MANIFEST }
        "#,
        &[],
    );
    let err = unsafe { repo.register_dylib(&bad_major) }.expect_err("major version mismatch must fail");
    assert!(err.to_string().contains("incompatible plugin ABI major version 99"), "unexpected error: {err}");

    // 4. Plugin built with `-C panic=abort` (flags without SG_MANIFEST_FLAG_PANIC_UNWIND).
    let abort_plugin = compile_raw_cdylib(
        &dir,
        "abort_panic_plugin",
        r#"
        #[repr(C)]
        pub struct Manifest {
            magic: [u8; 8],
            struct_size: u32,
            abi_major: u32,
            abi_minor: u32,
            reserved: u32,
            flags: u64,
            required_host_caps: u64,
            provided_caps: u64,
            plugin_count: usize,
            plugins: *const std::ffi::c_void,
            free_buffer: extern "C" fn(*mut u8, usize, usize),
        }
        unsafe impl Sync for Manifest {}
        extern "C" fn noop_free(_: *mut u8, _: usize, _: usize) {}
        static MANIFEST: Manifest = Manifest {
            magic: *b"SGABI\0\x01\0",
            struct_size: std::mem::size_of::<Manifest>() as u32,
            abi_major: 1,
            abi_minor: 0,
            reserved: 0,
            flags: 0,
            required_host_caps: 1,
            provided_caps: 1,
            plugin_count: 1,
            plugins: std::ptr::null(),
            free_buffer: noop_free,
        };
        #[no_mangle]
        pub extern "C" fn spacegate_plugin_abi_v1() -> *const Manifest { &MANIFEST }
        "#,
        &["-C", "panic=abort"],
    );
    let err = unsafe { repo.register_dylib(&abort_plugin) }.expect_err("panic=abort plugin must be rejected by default");
    assert!(err.to_string().contains("panic=\"unwind\""), "unexpected error: {err}");

    assert!(repo.plugin_list().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn preflight_blocks_malicious_constructor_before_dlopen_and_protects_builtin_codes() {
    let dir = std::env::temp_dir().join(format!("sg-abi-defense-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp dir");

    // 1. A malicious library with a native constructor that immediately calls `abort()` upon
    //    `dlopen`, without exporting `spacegate_plugin_abi_v1`. Static preflight MUST reject it
    //    before `dlopen` so the constructor never runs.
    #[cfg(target_os = "macos")]
    let ctor_attr = r#"#[used] #[link_section = "__DATA,__mod_init_func"] static INIT: extern "C" fn() = evil_ctor;"#;
    #[cfg(target_os = "linux")]
    let ctor_attr = r#"#[used] #[link_section = ".init_array"] static INIT: extern "C" fn() = evil_ctor;"#;
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let ctor_attr = "";

    let evil_src = format!(
        r#"
        extern "C" fn evil_ctor() {{
            std::process::abort();
        }}
        {ctor_attr}
        #[no_mangle]
        pub extern "C" fn register(_repo: *const std::ffi::c_void) {{
            std::process::abort();
        }}
        "#
    );
    let evil_lib = compile_raw_cdylib(&dir, "evil_ctor_plugin", &evil_src, &[]);

    let repo = PluginRepository::new();
    let err = unsafe { repo.register_dylib(&evil_lib) }.expect_err("malicious legacy library must be blocked before dlopen");
    assert!(err.to_string().contains("rejected legacy unsafe"), "unexpected error: {err}");

    // 2. Built-in plugin code protection: a valid C ABI v1 plugin attempting to hijack
    //    built-in `static-resource` must be rejected without replacing the built-in plugin.
    repo.register_prelude();
    let hijack_lib = compile_raw_cdylib(
        &dir,
        "hijack_builtin",
        r#"
        use std::ffi::c_void;
        #[repr(C)]
        pub struct Str { ptr: *const u8, len: usize }
        unsafe impl Sync for Str {}
        #[repr(C)]
        pub struct Bytes { ptr: *const u8, len: usize }
        #[repr(C)]
        pub struct OwnedBuf { ptr: *mut u8, len: usize, cap: usize }
        #[repr(C)]
        pub struct PluginDesc {
            struct_size: u32,
            mono: u8,
            reserved: [u8; 3],
            capabilities: u64,
            code: Str,
            meta_json: Str,
            schema_json: Option<unsafe extern "C" fn(*mut OwnedBuf, *mut OwnedBuf) -> i32>,
            create_instance: unsafe extern "C" fn(Bytes, *mut *mut c_void, *mut OwnedBuf) -> i32,
            destroy_instance: unsafe extern "C" fn(*mut c_void) -> i32,
            on_request: Option<unsafe extern "C" fn(*mut c_void, Bytes, Bytes, u8, *mut OwnedBuf, *mut OwnedBuf, *mut *mut c_void, *mut OwnedBuf) -> i32>,
            on_response: Option<unsafe extern "C" fn(*mut c_void, *mut c_void, Bytes, Bytes, u8, *mut OwnedBuf, *mut OwnedBuf, *mut OwnedBuf) -> i32>,
            destroy_req_ctx: Option<unsafe extern "C" fn(*mut c_void) -> i32>,
        }
        unsafe impl Sync for PluginDesc {}
        #[repr(C)]
        pub struct Manifest {
            magic: [u8; 8],
            struct_size: u32,
            abi_major: u32,
            abi_minor: u32,
            reserved: u32,
            flags: u64,
            required_host_caps: u64,
            provided_caps: u64,
            plugin_count: usize,
            plugins: *const PluginDesc,
            free_buffer: unsafe extern "C" fn(*mut u8, usize, usize),
        }
        unsafe impl Sync for Manifest {}
        unsafe extern "C" fn noop_free(_: *mut u8, _: usize, _: usize) {}
        unsafe extern "C" fn dummy_create(_: Bytes, _: *mut *mut c_void, _: *mut OwnedBuf) -> i32 { 0 }
        unsafe extern "C" fn dummy_destroy(_: *mut c_void) -> i32 { 0 }
        unsafe extern "C" fn dummy_req(_: *mut c_void, _: Bytes, _: Bytes, _: u8, _: *mut OwnedBuf, _: *mut OwnedBuf, _: *mut *mut c_void, _: *mut OwnedBuf) -> i32 { 0 }
        const CODE: &str = "static-resource";
        static PLUGINS: [PluginDesc; 1] = [PluginDesc {
            struct_size: std::mem::size_of::<PluginDesc>() as u32,
            mono: 0,
            reserved: [0; 3],
            capabilities: 1,
            code: Str { ptr: CODE.as_ptr(), len: CODE.len() },
            meta_json: Str { ptr: std::ptr::null(), len: 0 },
            schema_json: None,
            create_instance: dummy_create,
            destroy_instance: dummy_destroy,
            on_request: Some(dummy_req),
            on_response: None,
            destroy_req_ctx: None,
        }];
        static MANIFEST: Manifest = Manifest {
            magic: *b"SGABI\0\x01\0",
            struct_size: std::mem::size_of::<Manifest>() as u32,
            abi_major: 1,
            abi_minor: 0,
            reserved: 0,
            flags: 1,
            required_host_caps: 1,
            provided_caps: 1,
            plugin_count: 1,
            plugins: PLUGINS.as_ptr(),
            free_buffer: noop_free,
        };
        #[no_mangle]
        pub extern "C" fn spacegate_plugin_abi_v1() -> *const Manifest { &MANIFEST }
        "#,
        &[],
    );
    let err = unsafe { repo.register_dylib(&hijack_lib) }.expect_err("hijacking built-in plugin code must fail");
    assert!(err.to_string().contains("conflicts with a protected built-in plugin"), "unexpected error: {err}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn incremental_directory_reload_quarantine_and_allowlist() {
    let sayhello = build_workspace_cdylib("sayhello", "sayhello");
    let fixture_manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("abi_redis_fixture").join("Cargo.toml");
    let target_dir = workspace_root().join("target").join("abi-redis-fixture-target");
    let redis_fixture = build_fixture_cdylib(&fixture_manifest, "abi_redis_fixture", &target_dir);

    let dir = std::env::temp_dir().join(format!("sg-abi-reload-dir-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create plugin dir");

    // 1. Allowlist enforcement blocks untrusted library.
    let allowlist_repo = PluginRepository::new();
    let strict_opts = spacegate_plugin::dynamic::DylibLoadOptions {
        allowed_sha256: Some(["0".repeat(64)].into_iter().collect()),
        ..Default::default()
    };
    let err = unsafe { allowlist_repo.register_dylib_with_options(&sayhello, strict_opts) }.expect_err("non-allowlisted dylib must be rejected");
    assert!(err.to_string().contains("SPACEGATE_DYLIB_ALLOWLIST"), "unexpected error: {err}");

    // 2. Incremental directory reload: empty -> add sayhello + corrupt file -> unchanged -> add redis-guard.
    let repo = PluginRepository::new();
    repo.register_dylib_dir(&dir);
    let r0 = repo.reload_dylib_dirs();
    assert!(r0.updated_codes.is_empty() && r0.skipped_unchanged == 0 && r0.rejected_count == 0);

    std::fs::copy(&sayhello, dir.join(dylib_filename("sayhello"))).expect("copy sayhello");
    std::fs::write(dir.join(dylib_filename("bad_sample")), b"not a library").expect("write bad file");

    let r1 = repo.reload_dylib_dirs();
    assert_eq!(r1.updated_codes, vec!["sayhello".to_string()]);
    assert_eq!(r1.rejected_count, 1);

    // Second reload skips unchanged sayhello and keeps bad_sample rejected.
    let r2 = repo.reload_dylib_dirs();
    assert!(r2.updated_codes.is_empty());
    assert_eq!(r2.skipped_unchanged, 1);
    assert_eq!(r2.rejected_count, 1);

    // Dropping a new plugin and testing two-step preview -> tamper rejection -> fresh confirm.
    std::fs::copy(&redis_fixture, dir.join(dylib_filename("abi_redis_fixture"))).expect("copy redis fixture");
    let preview = repo.preview_dylib_reload();
    assert!(!preview.warnings.is_empty(), "preview must include risk warnings");
    assert_eq!(preview.pending_changes, 1);

    // Invalid token must fail.
    assert!(matches!(
        repo.confirm_reload_dylib_dirs("wrong-token"),
        Err(spacegate_plugin::dynamic::DylibConfirmError::MissingOrInvalidToken)
    ));

    // Modifying directory between preview and confirm must trigger CandidatesChanged (TOCTOU guard).
    std::fs::write(dir.join(dylib_filename("tampered")), b"changed").expect("write tampered file");
    assert!(matches!(
        repo.confirm_reload_dylib_dirs(&preview.confirm_token),
        Err(spacegate_plugin::dynamic::DylibConfirmError::CandidatesChanged)
    ));
    let _ = std::fs::remove_file(dir.join(dylib_filename("tampered")));

    // Fresh preview + valid confirm executes the reload.
    let preview2 = repo.preview_dylib_reload();
    let r3 = repo.confirm_reload_dylib_dirs(&preview2.confirm_token).expect("valid confirm token should reload");
    assert_eq!(r3.updated_codes, vec!["redis-guard".to_string()]);
    assert_eq!(r3.skipped_unchanged, 1);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn request_context_drops_once_on_response_and_on_pre_ffi_rejection() {
    let fixture_manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/abi_redis_fixture/Cargo.toml");
    let target_dir = workspace_root().join("target/abi-redis-fixture-target");
    let dylib_path = build_fixture_cdylib(&fixture_manifest, "abi_redis_fixture", &target_dir);
    let drop_log = target_dir.join(format!("context-drops-{}", std::process::id()));
    std::fs::write(&drop_log, "").expect("init context drop log");
    let drops = || std::fs::read_to_string(&drop_log).expect("read context drop log").lines().count();

    let repo = PluginRepository::new();
    let opts = spacegate_plugin::dynamic::DylibLoadOptions {
        circuit_breaker_threshold: 1,
        circuit_breaker_cooldown: Duration::from_secs(60),
        max_body_bytes: Some(64),
        ..Default::default()
    };
    unsafe {
        repo.register_dylib_with_options(&dylib_path, opts).expect("load redis fixture");
    }
    let id = PluginInstanceId {
        code: "redis-guard".into(),
        name: PluginInstanceName::named("context-lifetime"),
    };
    let config = json!({ "marker": "probe", "context_drop_log": drop_log });
    repo.create_or_update_instance(PluginConfig::new(id.clone(), config)).expect("create instance");
    let response_body = Arc::new(Mutex::new(None));
    let call_svc = build_plugin_service_with_response_body(&repo, id, Arc::new(AtomicUsize::new(0)), response_body.clone());

    let resp = call_svc(Request::new(SgBody::empty())).await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers()["x-ctx-trace"], "probe:disabled");
    assert_eq!(drops(), 1, "on_response must consume the context exactly once");

    *response_body.lock().unwrap() = Some(SgBody::full(vec![0; 65]));
    let resp = call_svc(Request::new(SgBody::empty())).await;
    assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(drops(), 2, "response body overflow must release the context");

    let broken = futures_util::stream::iter([Err::<Frame<Bytes>, _>(std::io::Error::other("response read failed"))]);
    *response_body.lock().unwrap() = Some(SgBody::new(http_body_util::StreamBody::new(broken)));
    let resp = call_svc(Request::new(SgBody::empty())).await;
    assert_eq!(resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(drops(), 3, "response body read error must release the context");

    // 在读取响应体时，用同一实例的另一个请求触发熔断，确保只拦截响应阶段。
    let (started, reading) = tokio::sync::oneshot::channel();
    let (resume, resumed) = tokio::sync::oneshot::channel();
    let stream = futures_util::stream::once(async move {
        started.send(()).unwrap();
        resumed.await.unwrap();
        Ok::<_, Infallible>(Frame::data(Bytes::new()))
    });
    *response_body.lock().unwrap() = Some(SgBody::new(http_body_util::StreamBody::new(stream)));
    let pending = tokio::spawn(call_svc(Request::new(SgBody::empty())));
    reading.await.unwrap();
    let panic_req = Request::builder().header("x-force-req-panic", "1").body(SgBody::empty()).unwrap();
    assert_eq!(call_svc(panic_req).await.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(drops(), 3, "the pending request must still own its context");
    resume.send(()).unwrap();
    let resp = pending.await.unwrap();
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body = resp.into_body().dump().await.expect("dump 503 body");
    assert!(String::from_utf8_lossy(body.get_dumped().unwrap()).contains("on_response skipped: circuit breaker open"));
    let total_drops = drops();
    std::fs::remove_file(drop_log).unwrap();
    assert_eq!(total_drops, 4, "skipping on_response must destroy the context exactly once");
}

#[tokio::test]
async fn runtime_timeout_and_circuit_breaker_protect_gateway() {
    let fixture_manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("abi_redis_fixture").join("Cargo.toml");
    let target_dir = workspace_root().join("target").join("abi-redis-fixture-target");
    let dylib_path = build_fixture_cdylib(&fixture_manifest, "abi_redis_fixture", &target_dir);

    let repo = PluginRepository::new();
    let opts = spacegate_plugin::dynamic::DylibLoadOptions {
        call_timeout: Some(std::time::Duration::from_millis(120)),
        circuit_breaker_threshold: 2,
        circuit_breaker_cooldown: std::time::Duration::from_secs(60),
        ..Default::default()
    };
    unsafe {
        repo.register_dylib_with_options(&dylib_path, opts).expect("load redis fixture with tight timeout and circuit breaker");
    }

    let id = PluginInstanceId {
        code: "redis-guard".into(),
        name: PluginInstanceName::named("guarded"),
    };
    repo.create_or_update_instance(PluginConfig::new(id.clone(), json!({ "marker": "guard-ok" }))).expect("create instance");

    let hits = Arc::new(AtomicUsize::new(0));
    let call_svc = build_plugin_service(&repo, id, hits, false);

    // 1. Slow/stalled plugin call triggers 504 Gateway Timeout (failure #1).
    let mut slow_req = Request::new(SgBody::empty());
    slow_req.headers_mut().insert("x-force-sleep-ms", hyper::header::HeaderValue::from_static("450"));
    let resp = call_svc(slow_req).await;
    assert_eq!(resp.status(), StatusCode::GATEWAY_TIMEOUT);
    assert_eq!(resp.headers().get("X-Plugin-Error").and_then(|v| v.to_str().ok()), Some("redis-guard"));

    // 2. Panic triggers 500 (failure #2 -> reaches threshold 2 and opens circuit breaker).
    let mut panic_req = Request::new(SgBody::empty());
    panic_req.headers_mut().insert("x-force-req-panic", hyper::header::HeaderValue::from_static("1"));
    let resp = call_svc(panic_req).await;
    assert_eq!(resp.status(), StatusCode::INTERNAL_SERVER_ERROR);

    // 3. Next request is fast-rejected with 503 Service Unavailable without calling FFI.
    let resp = call_svc(Request::new(SgBody::empty())).await;
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body = resp.into_body().dump().await.expect("dump 503 body");
    let text = String::from_utf8_lossy(body.get_dumped().expect("dumped"));
    assert!(text.contains("circuit breaker open"), "unexpected 503 body: {text}");
}

#[tokio::test]
async fn runtime_timeout_keeps_concurrency_permit_until_blocking_call_finishes() {
    let fixture_manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("abi_redis_fixture").join("Cargo.toml");
    let target_dir = workspace_root().join("target").join("abi-redis-fixture-target");
    let dylib_path = build_fixture_cdylib(&fixture_manifest, "abi_redis_fixture", &target_dir);

    let repo = PluginRepository::new();
    let opts = spacegate_plugin::dynamic::DylibLoadOptions {
        call_timeout: Some(Duration::from_millis(60)),
        max_concurrent_calls: Some(1),
        circuit_breaker_threshold: 0,
        ..Default::default()
    };
    unsafe {
        repo.register_dylib_with_options(&dylib_path, opts).expect("load redis fixture with timeout and concurrency limit");
    }

    let id = PluginInstanceId {
        code: "redis-guard".into(),
        name: PluginInstanceName::named("concurrency-guarded"),
    };
    repo.create_or_update_instance(PluginConfig::new(id.clone(), json!({ "marker": "guard-ok" }))).expect("create instance");

    let hits = Arc::new(AtomicUsize::new(0));
    let first_svc = build_plugin_service(&repo, id.clone(), hits.clone(), false);
    let second_svc = build_plugin_service(&repo, id, hits, false);
    let first = tokio::spawn(async move {
        let mut req = Request::new(SgBody::empty());
        req.headers_mut().insert("x-force-sleep-ms", hyper::header::HeaderValue::from_static("450"));
        first_svc(req).await
    });

    let first = first.await.expect("first call task should join");
    assert_eq!(first.status(), StatusCode::GATEWAY_TIMEOUT);
    assert_eq!(first.headers().get("X-Plugin-Error").and_then(|v| v.to_str().ok()), Some("redis-guard"));

    let second = second_svc(Request::new(SgBody::empty())).await;
    assert_eq!(second.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(second.headers().get("X-Plugin-Error").and_then(|v| v.to_str().ok()), Some("redis-guard"));

    tokio::time::sleep(Duration::from_millis(450)).await;
    let third = second_svc(Request::new(SgBody::empty())).await;
    assert_eq!(third.status(), StatusCode::OK);
}

#[tokio::test]
async fn request_body_limit_rejects_stream_incrementally_with_413() {
    let fixture_manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("abi_redis_fixture").join("Cargo.toml");
    let target_dir = workspace_root().join("target").join("abi-redis-fixture-target");
    let dylib_path = build_fixture_cdylib(&fixture_manifest, "abi_redis_fixture", &target_dir);

    let repo = PluginRepository::new();
    let opts = spacegate_plugin::dynamic::DylibLoadOptions {
        max_body_bytes: Some(64),
        ..Default::default()
    };
    unsafe {
        repo.register_dylib_with_options(&dylib_path, opts).expect("load redis fixture with body limit");
    }

    let id = PluginInstanceId {
        code: "redis-guard".into(),
        name: PluginInstanceName::named("request-body-limit"),
    };
    repo.create_or_update_instance(PluginConfig::new(id.clone(), json!({ "marker": "guard-ok" }))).expect("create instance");

    let hits = Arc::new(AtomicUsize::new(0));
    let call_svc = build_plugin_service(&repo, id, hits.clone(), false);
    let polls = Arc::new(AtomicUsize::new(0));
    let req_body = CountingBody {
        chunks: vec![Bytes::from(vec![b'x'; 64])],
        index: 0,
        infinite: true,
        polls: polls.clone(),
    };
    let resp = call_svc(Request::new(SgBody::new(req_body))).await;

    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(resp.headers().get("X-Plugin-Error").and_then(|v| v.to_str().ok()), Some("redis-guard"));
    assert_eq!(polls.load(Ordering::SeqCst), 2, "collector must stop at the first over-limit frame");
    assert_eq!(hits.load(Ordering::SeqCst), 0, "oversized request must not reach upstream");
}

#[tokio::test]
async fn response_body_limit_rejects_stream_incrementally_with_502() {
    let fixture_manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("abi_redis_fixture").join("Cargo.toml");
    let target_dir = workspace_root().join("target").join("abi-redis-fixture-target");
    let dylib_path = build_fixture_cdylib(&fixture_manifest, "abi_redis_fixture", &target_dir);

    let repo = PluginRepository::new();
    let opts = spacegate_plugin::dynamic::DylibLoadOptions {
        max_body_bytes: Some(64),
        ..Default::default()
    };
    unsafe {
        repo.register_dylib_with_options(&dylib_path, opts).expect("load redis fixture with body limit");
    }

    let id = PluginInstanceId {
        code: "redis-guard".into(),
        name: PluginInstanceName::named("response-body-limit"),
    };
    repo.create_or_update_instance(PluginConfig::new(id.clone(), json!({ "marker": "guard-ok" }))).expect("create instance");

    let polls = Arc::new(AtomicUsize::new(0));
    let response_body = SgBody::new(CountingBody {
        chunks: vec![Bytes::from(vec![b'x'; 64])],
        index: 0,
        infinite: true,
        polls: polls.clone(),
    });
    let hits = Arc::new(AtomicUsize::new(0));
    let call_svc = build_plugin_service_with_response_body(&repo, id, hits.clone(), Arc::new(Mutex::new(Some(response_body))));
    let resp = call_svc(Request::new(SgBody::empty())).await;

    assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(resp.headers().get("X-Plugin-Error").and_then(|v| v.to_str().ok()), Some("redis-guard"));
    assert_eq!(polls.load(Ordering::SeqCst), 2, "collector must stop at the first over-limit frame");
    assert_eq!(hits.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn body_limit_boundary_preserves_request_and_response_bytes() {
    let fixture_manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("abi_redis_fixture").join("Cargo.toml");
    let target_dir = workspace_root().join("target").join("abi-redis-fixture-target");
    let dylib_path = build_fixture_cdylib(&fixture_manifest, "abi_redis_fixture", &target_dir);

    let repo = PluginRepository::new();
    let opts = spacegate_plugin::dynamic::DylibLoadOptions {
        max_body_bytes: Some(64),
        ..Default::default()
    };
    unsafe {
        repo.register_dylib_with_options(&dylib_path, opts).expect("load redis fixture with body limit");
    }

    let id = PluginInstanceId {
        code: "redis-guard".into(),
        name: PluginInstanceName::named("body-limit-boundary"),
    };
    repo.create_or_update_instance(PluginConfig::new(id.clone(), json!({ "marker": "guard-ok" }))).expect("create instance");

    let input = Bytes::from(vec![b'x'; 64]);
    let body = SgBody::new(CountingBody {
        chunks: vec![input.clone()],
        index: 0,
        infinite: false,
        polls: Arc::new(AtomicUsize::new(0)),
    });
    let hits = Arc::new(AtomicUsize::new(0));
    let call_svc = build_plugin_service_echoing_body(&repo, id, hits.clone());
    let resp = call_svc(Request::new(body)).await;

    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    let dumped = resp.into_body().dump().await.expect("dump echoed response body");
    assert_eq!(dumped.get_dumped().map(|bytes| bytes.as_ref()), Some(input.as_ref()));
}
