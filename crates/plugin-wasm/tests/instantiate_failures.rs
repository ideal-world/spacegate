use std::{
    fs,
    path::PathBuf,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use spacegate_plugin::{mount::MountPointIndex, Plugin, PluginConfig, PluginInstanceId, PluginInstanceName, PluginRepository};
use spacegate_plugin_wasm::{config::WasmPluginShellConfig, engine::shared_engine, shell::WasmPluginShell, vm::Vm};
use wasmtime::Module;

fn guest_module(configure_result: u32) -> String {
    format!(
        r#"
        (module
          (memory (export "memory") 1)
          (func (export "malloc") (param i32) (result i32) (i32.const 1024))
          (func (export "proxy_on_context_create") (param i32 i32))
          (func (export "proxy_on_configure") (param i32 i32) (result i32) (i32.const {configure_result}))
          (func (export "proxy_on_request_headers") (param i32 i32 i32) (result i32) (i32.const 0))
          (func (export "proxy_on_response_headers") (param i32 i32 i32) (result i32) (i32.const 0))
          (func (export "proxy_on_http_call_response") (param i32 i32 i32 i32 i32))
        )
        "#
    )
}

fn temp_wasm(configure_result: u32, label: &str) -> PathBuf {
    let unique = SystemTime::now().duration_since(UNIX_EPOCH).expect("clock before epoch").as_nanos();
    let path = std::env::temp_dir().join(format!("spacegate-plugin-wasm-{label}-{unique}.wasm"));
    fs::write(&path, guest_module(configure_result)).expect("write guest wasm");
    path
}

fn shell_spec(path: &PathBuf) -> serde_json::Value {
    serde_json::json!({
        "url": format!("file://{}", path.display()),
        "use_cache": false,
        "plugin_name": "configure-regression",
    })
}

#[test]
fn configure_zero_fails_instantiation_and_keeps_existing_repository_instance() {
    let bad_module = Module::new(shared_engine(), guest_module(0)).expect("compile bad guest");
    let bad_cfg = Arc::new(WasmPluginShellConfig {
        url: "file://configure-zero-test".into(),
        ..Default::default()
    });
    let result = Vm::new(&bad_module, bad_cfg);
    match result {
        Err(error) => assert!(error.to_string().contains("on_configure returned 0"), "unexpected error: {error}"),
        Ok(_) => panic!("proxy_on_configure == 0 must reject VM instantiation"),
    }

    let good_path = temp_wasm(1, "good");
    let bad_path = temp_wasm(0, "bad");
    let repo = PluginRepository::global();
    WasmPluginShell::register(repo);
    let id = PluginInstanceId::new(
        WasmPluginShell::CODE,
        PluginInstanceName::named(format!(
            "configure-regression-{}",
            SystemTime::now().duration_since(UNIX_EPOCH).expect("clock before epoch").as_nanos()
        )),
    );
    repo.create_or_update_instance(PluginConfig::new(id.clone(), shell_spec(&good_path))).expect("load healthy wasm instance");

    let mut route = spacegate_kernel::service::http_route::HttpRoute::builder().build();
    repo.mount(
        &mut route,
        MountPointIndex::HttpRoute {
            gateway: "configure-regression".into(),
            route: "healthy".into(),
        },
        id.clone(),
    )
    .expect("healthy instance should mount");
    let healthy = repo.instance_snapshot(id.clone()).expect("healthy instance snapshot");

    let update = repo.create_or_update_instance(PluginConfig::new(id.clone(), shell_spec(&bad_path)));
    assert!(update.is_err(), "failed configure update must be rejected");
    let current = repo.instance_snapshot(id.clone()).expect("previous instance should remain active");
    assert_eq!(current.config.spec, healthy.config.spec, "failed update replaced the healthy configuration");
    assert_eq!(current.mount_points, healthy.mount_points, "failed update dropped the healthy mount");

    repo.remove_instance(&id).expect("remove regression instance");
    fs::remove_file(good_path).expect("remove healthy guest");
    fs::remove_file(bad_path).expect("remove failing guest");
}
