**Preview version, will not guarantee the stability of the API!
Do NOT use in production environment!**

---

**A library-first, lightweight, high-performance, cloud-native supported API gateway🪐**

---

[![Build Status](https://github.com/ideal-world/spacegate/actions/workflows/cicd.yml/badge.svg)](https://github.com/ideal-world/spacegate/actions/workflows/cicd.yml)
[![License](https://img.shields.io/github/license/ideal-world/spacegate)](https://github.com/ideal-world/spacegate/blob/master/LICENSE)

> SpaceGate("Spacegates are Stargates suspended in space, or in planetary orbit") From "Stargate".

## Repository layout

- **SpaceGate gateway** (repository root): pure generic Rust L7 gateway workspace; see [Usage](#usage).
- [**SpaceGate Admin**](spacegate-admin/README.md): pure generic management UI and API base, with its own pnpm and Rust workspaces.

**定位说明**：`SpaceGate`（网关内核）和 `spacegate-admin`（管理台）都是纯通用底座，不放任何具体业务代码。各业务线只需在自己仓库里写网关插件和对应的 `spacegate-admin` 管理台插件来扩展——网关插件与管理台插件一一对应，只管网关本身，不承接其他独立服务的管理。

Build and run each project separately. Example configurations do not supply deployment credentials.

# 💖 Core functions
* Tiny: based on rust, the executable file only takes 6MB.
* Cloud Native: Implemented the [Kubernetes Gateway API](https://gateway-api.sigs.k8s.io/api-types/gatewayclass/) specification.
* Easy to extent: Build your own plugin with rust in just two function.
* Easy to extent: Build your own plugin with rust in just two function.
* High performance
* Low resource usage

# Usage

## Use spacegate in k8s
### Install for kubernetes
```shell
kubectl apply -f https://github.com/ideal-world/spacegate/releases/download/0.2.0-alpha.4/spacegate-0.2.0-alpha.4.yaml
```
### Open spacegate admin web,and enjoy!


## Use spacegate as an executable binary

### Build and Install
Build and install on your own linux machine.
#### Install spacegate
```shell
sh resource/install/install.sh
```
#### Install spacegate-admin manage tool (Optional)
This official manage tool will provide you a web interface to edit gateway's config.
```shell
sh resource/install/install-admin.sh
```
#### Configure your gateway
Visit localhost:9991 if you installed spacegate-admin manage tool.
```shell
firefox localhost:9991
```
Or visit config folder
```shell
ls /etc/spacegate
```

After you edited config, use systemctl to reload config.
```shell
sudo systemctl reload spacegate
```
#### Install plugin
Check the plugin folder:
```shell
ls /lib/spacegate/plugins
```
Just and put the `.so` file under the plugin folder and configure it.
## Use spacegate as a rust lib
You can use `spacegate-kernel` or `spacegate-shell`. The The former one is relatively low-level, while the latter integrates plugins and configuration systems.
### Use `spacegate-shell`
```toml
spacegate-shell = { git="https://github.com/ideal-world/spacegate" }
```
Start up by a config change listener
```rust
async fn main() {
    let listener = todo!("create a listener!");
    spacegate_shell::startup(listener).await;
}
```

or just using build-in listeners
```rust
// file config
spacegate_shell::startup_file("/etc/spacegate").await;
// k8s resource
spacegate_shell::startup_k8s(Some("spacegate-namespace")).await;
// fetch from redis
spacegate_shell::startup_redis("redis://my-redis").await;
```

### Use `spacegate-kernel`
```toml
spacegate-kernel = { git="https://github.com/ideal-world/spacegate" }
```
Create a listener and a gateway service
```rust
let cancel = CancellationToken::default();
// create a gateway service
let gateway = gateway::Gateway::builder("test_gateway")
    .http_routers([(
        "test_gateway".to_string(),
        HttpRoute::builder()
            .rule(
                HttpRouteRule::builder()
                    .match_item(HttpPathMatchRewrite::prefix("/baidu"))
                    .backend(HttpBackend::builder().schema("https").host("www.baidu.com").port(443).build())
                    .build(),
            )
            .build(),
    )])
    .build();
let addr = SocketAddr::from_str("[::]:9002")?;
// create a listener
let listener = SgListen::new(
    addr,
    gateway.as_service(),
    cancel.child_token(),
);
// start listen
listener.listen().await?;
```

## Create your own plugins in rust
All you need to do is to implements a `Plugin` trait
```rust
use spacegate_plugin::{SgResponse, SgRequest, Inner, BoxError, PluginConfig, Plugin};

pub struct ServerHeaderPlugin {
    header_value: String,
}

impl Plugin for ServerHeaderPlugin {
    // an unique code for this plugin
    const CODE: &'static str = "server-header";
    // this will be called when request passthrough this plugin
    async fn call(&self, req: SgRequest, inner: Inner) -> Result<SgResponse, BoxError> {
        // pre-request process

        // call inner to pass this request into inner layers
        let mut resp = inner.call(req).await;    

        // post-request process
        resp.headers_mut().insert("server", self.header_value.parse()?);

        // return the result
        Ok(resp)
    }

    // create a plugin instance from config
    fn create(plugin_config: PluginConfig) -> Result<Self, BoxError> {
        let Some(header_value) = plugin_config.spec.get("header_value") else {
            return Err("missing header_value".into())
        };
        Ok(Self {
           header_value: header_value.as_str().unwrap_or("spacegate").to_string(),
        })
    }
}
```
### Use the plugin as a static lib
In your application program.
```rust
// register the plugin into global plugin repository
spacegate_plugin::PluginRepository::global().register::<ServerHeaderPlugin>()
```

### Use the plugin as a dynamic linked lib (C ABI v1)
Native dynamic plugins (`.so` / `.dylib` / `.dll`) must implement `spacegate_plugin_abi::DynamicPlugin`, export the versioned C ABI v1 symbol with `export_dynamic_plugins!`, and build as `cdylib` with `panic = "unwind"`:

```toml
[lib]
crate-type = ["cdylib"]

[dependencies]
spacegate-plugin-abi = { path = "../../crates/plugin-abi" }
```

```rust
use spacegate_plugin_abi::export_dynamic_plugins;
export_dynamic_plugins! { SayHelloPlugin }
```

For full development rules, build commands, and gateway loading instructions (startup & two-step `POST /control/reload_dylibs`), see [Native C ABI Plugin Guide](./examples/sayhello/README.md).

### Use Proxy-Wasm plugins
For sandboxed, cross-platform, hot-reloadable plugins (recommended for third-party extensions), see [Proxy-Wasm Plugin Guide](./examples/wasm-hello/README.md) and [Wasm Plugins Workspace](./plugins/wasm/README.md).

# Why create this project

There are a lot of API gateway products out there, but they are mostly in the form of standalone services. The customization ability is relatively poor, and the cost of using and deploying is relatively high.

This project is based on the ``Rust`` language and uses ``hyper`` as the base network library. The goal is to: **provide a library-first, lightweight, high-performance, cloud-native supported API gateway** .

# Examples

- [MITM Proxy](./examples/mitm-proxy/): Modify the proxied request.
- [Socks5 Proxy](./examples/socks5-proxy/): Handle other tcp protocol like socks5.
- [SayHello Native Plugin (C ABI v1)](./examples/sayhello/README.md): Minimal native dynamic library plugin (`.so`/`.dylib`/`.dll`) guide and example.
- [Wasm Hello Plugin (Proxy-Wasm)](./examples/wasm-hello/README.md): Minimal Proxy-Wasm plugin (`.wasm`) guide and example (see also [Wasm Plugins Workspace](./plugins/wasm/README.md)).
- [Simple Gateway](./examples/local-simple/): A simple gateway based on spacegate-shell.

## Configuration synchronization diagnostics

With the `ext-axum` feature, `GET /control/config-status` returns the process's
current configuration synchronization state. `GET /health` retains its boolean
response for existing callers. The status response includes:

- `degraded`, `last_error`, and `retry_pending` for reload failures and retries.
- `listener.connected`, `last_error`, `reconnect_count` (connection attempts),
  `last_sync_at` (Unix seconds), and `resync_pending` for Redis synchronization.
- `gateways.<name>.routes`, containing each failed route's `route`, `error`, and
  `using_lkg`; gateway storage failures also expose `last_error` and `retry_pending`.
- `plugins`, mapping plugin identities to decode or construction errors.

Redis subscribes before reading its startup snapshot. Lost subscriptions reconnect
with delays capped at five seconds and request a full resync after subscribing.
Reload storage failures preserve the running route table and retry automatically.
Valid routes continue updating when an individual route fails validation or plugin
mounting. That route retains its previous compiled service and plugin chain, or is
skipped if it has no healthy previous version. A successful reload clears repaired
items from the diagnostics. Full resync reads configuration before replacing live
gateways.

Configuration writes validate identities, plugin spec object shape, and route
match syntax before persistence. Plugin-specific constructors run in the runtime
plugin repository; their failures use the same route fallback and diagnostics.
Generic storage backends can report per-item failures through `RouteLoadReport`
and `PluginLoadReport`; storage and I/O failures remain errors rather than partial
successful reads.

# 📦 Components

| Crate                         | Type | Description                                                                        | 
|-------------------------------|------|------------------------------------------------------------------------------------|
| **spacegate-kernel** [![Crate](https://img.shields.io/crates/v/spacegate-kernel.svg)](https://crates.io/crates/spacegate-kernel) [![Docs](https://docs.rs/spacegate-kernel/badge.svg)](https://docs.rs/spacegate-kernel) | rust-lib  | Kernel functions for creating a gateway service |
| **spacegate-ext-redis** [![Crate](https://img.shields.io/crates/v/spacegate-ext-redis.svg)](https://crates.io/crates/spacegate-ext-redis) [![Docs](https://docs.rs/spacegate-ext-redis/badge.svg)](https://docs.rs/spacegate-ext-redis) | rust-lib  | Redis features extension |
| **spacegate-ext-axum** [![Crate](https://img.shields.io/crates/v/spacegate-ext-axum.svg)](https://crates.io/crates/spacegate-ext-axum) [![Docs](https://docs.rs/spacegate-ext-axum/badge.svg)](https://docs.rs/spacegate-ext-axum) | rust-lib  | Axum web-server features extension |
| **spacegate-shell** [![Crate](https://img.shields.io/crates/v/spacegate-shell.svg)](https://crates.io/crates/spacegate-shell) [![Docs](https://docs.rs/spacegate-shell/badge.svg)](https://docs.rs/spacegate-shell) | rust-lib  | Integrated collection including a plugin system, config listeners and a easy-to-use program entrance. |
| **spacegate-plugin** [![Crate](https://img.shields.io/crates/v/spacegate-plugin.svg)](https://crates.io/crates/spacegate-plugin) [![Docs](https://docs.rs/spacegate-plugin/badge.svg)](https://docs.rs/spacegate-plugin) | rust-lib  | A plugin system implementation for  spacegate-shell. |
| **spacegate-model** [![Crate](https://img.shields.io/crates/v/spacegate-model.svg)](https://crates.io/crates/spacegate-model) [![Docs](https://docs.rs/spacegate-model/badge.svg)](https://docs.rs/spacegate-model) | rust-lib  | Common data structures in spacegate project. |
| **spacegate-config** [![Crate](https://img.shields.io/crates/v/spacegate-config.svg)](https://crates.io/crates/spacegate-config) [![Docs](https://docs.rs/spacegate-config/badge.svg)](https://docs.rs/spacegate-config) | rust-lib  | Config listener interface and implementations. |
| **spacegate** | bin  | An out-of-box executable based on spacegate-shell. |
| **spacegate-admin** | bin  | Spacegate admin application backend service. |
| **spacegate-admin-client** [![NPM Version](https://img.shields.io/npm/v/spacegate-admin-client)](https://www.npmjs.com/package/spacegate-admin-client) | js-lib  | JavaScript/TypeScript sdk for spacegate-admin. |
| **spacegate-admin-fe** | web  | Spacegate admin front end. |
## Project Structure
![Crates](./.readme/dep.svg)


## 🔖 Releases
> Release binary naming method: {crate}-{arch}{OS}{abi}-{version}
> [download here](https://github.com/ideal-world/spacegate/releases/latest)

| OS          | Arch                   | abi           | Remark                                       |
|-------------|------------------------|---------------|----------------------------------------------|
| **linux**   | **x86_64**,**aarch64** | **gnu,musl**  | If you need static linking please use `musl` |
<!-- | **macos**   | **x86_64**,**aarch64** | **Libsystem** |                                              |
| **windows** | **x86_64**             | **msvc**      |                                              | -->
