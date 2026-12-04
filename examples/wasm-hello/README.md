# SpaceGate WASM 插件开发与加载指南（Proxy-Wasm v0.2.1）

本目录是 SpaceGate **WASM（Proxy-Wasm）插件**的最小示例。SpaceGate 基于 `wasmtime` 实现了 [proxy-wasm ABI v0.2.1](https://github.com/proxy-wasm/spec) 宿主（见 [`crates/plugin-wasm`](../../crates/plugin-wasm/src/lib.rs)），支持内存与执行预算隔离、跨平台可移植以及**免重启热更新**。

> **选型提示**：对于第三方扩展、需要安全沙箱隔离、跨 OS/架构交付或频繁热更新的业务插件，**优先选择 WASM 插件**；仅在需要极致原生性能或直接调用特定本地库时再考虑 [原生 C ABI 动态库插件](../sayhello/README.md)。

---

## 1. 插件开发规范

### 1.1 Crate 与编译配置规范
- 使用独立 `[workspace]`（与宿主 SpaceGate workspace 隔离，因为编译目标为 `wasm32-wasip1`）。
- 设置 `crate-type = ["cdylib"]`，依赖 `proxy-wasm = "0.2"`。
- Release Profile 推荐开启体积极致优化与 `panic = "abort"`（与原生 `.so` 相反：WASM 内的 panic/trap 会由 `wasmtime` 沙箱安全捕获，不会影响宿主进程，且可显著减小 `.wasm` 体积）：
  ```toml
  [workspace]

  [lib]
  crate-type = ["cdylib"]

  [dependencies]
  proxy-wasm = "0.2"

  [profile.release]
  codegen-units = 1
  opt-level = "z"
  lto = "fat"
  strip = true
  panic = "abort"
  ```

### 1.2 入口与生命周期规范
- 使用 `proxy_wasm::main!` 注册 `RootContext`（插件实例级，负责初始化配置、定时任务和创建 `HttpContext`）与 `HttpContext`（单请求级）：
  - 启动初始化：`on_vm_start` → `on_configure`（读取宿主传入的 `plugin_config`）
  - 请求处理：`on_http_request_headers` →（可选）`on_http_request_body` → 上游转发 → `on_http_response_headers` →（可选）`on_http_response_body` → `on_log`
  - 定时任务：在 `on_configure` 中调用 `set_tick_period(...)`，宿主每 50ms 粒度驱动 `on_tick`
- **关键行为约束**：
  - **本地短路响应**：调用 `self.send_http_response(...)` 后必须返回 `Action::Pause`，否则宿主会继续转发请求到上游。
  - **异步外部 HTTP 调用**：调用 `self.dispatch_http_call(...)` 后返回 `Action::Pause`，在 `on_http_call_response` 回调中处理结果并调用 `self.resume_http_request()`（或 `send_http_response` 短路）。
  - **宿主能力范围**：SpaceGate 当前为 HTTP-only 网关，不支持 TCP 流和 gRPC 回调；支持 HTTP Header/Body/Trailers、`proxy_http_call`、Shared KV（含 CAS）、Shared Queue、Metrics、Properties、Logging 和 Clocks。

---

## 2. 示例说明

### 2.1 最小示例：`examples/wasm-hello`
[src/lib.rs](src/lib.rs) 演示了完整的最小 Proxy-Wasm 插件：
- `HelloRoot`：在 `on_vm_start` 和 `on_configure` 中通过 `hostcalls::log` 输出启动与配置日志，并为每个 HTTP 请求创建 `HelloHttp`。
- `HelloHttp`：在 `on_http_request_headers` 中：
  - 给所有请求注入请求头 `x-wasm-hello: hello-world`；
  - 当请求路径为 `/hello-world` 时，调用 `send_http_response(200, ...)` 直接短路返回 `hello world\n` 并返回 `Action::Pause`；
  - 其他路径返回 `Action::Continue` 继续转发。

### 2.2 进阶多插件工作区：`plugins/wasm`
如需参考更复杂的业务插件（含配置解析、`dispatch_http_call`、队列与限流等），请查看 [`../../plugins/wasm/`](../../plugins/wasm/README.md)（包含 `hello-world` 和生产级 `ai-gateway-queue`）。

---

## 3. 如何构建

1. 首次安装 WASI 编译目标：
   ```bash
   rustup target add wasm32-wasip1
   ```
2. 编译 release `.wasm` 制品：
   ```bash
   cd examples/wasm-hello
   cargo build --release --target wasm32-wasip1
   ```
   产物位于：`examples/wasm-hello/target/wasm32-wasip1/release/spacegate_wasm_hello.wasm`。
3. 计算 SHA-256 摘要（推荐在插件配置中固定校验）：
   ```bash
   shasum -a 256 examples/wasm-hello/target/wasm32-wasip1/release/spacegate_wasm_hello.wasm
   ```
4. 若运行仓库自带的本地 demo，将产物复制到 `resource/wasm/` 并同步更新 `resource/wasm-hello-demo/plugin/wasm.hello-world.json` 中的 `sha256`：
   ```bash
   cp examples/wasm-hello/target/wasm32-wasip1/release/spacegate_wasm_hello.wasm \
     ../../resource/wasm/spacegate_wasm_hello.wasm
   ```

---

## 4. 现有网关的加载与使用方式

SpaceGate 启动时（启用 `wasm` feature；HAI 网关镜像默认内置启用）会自动注册内置插件类型 `code = "wasm"`。**新增、修改或升级 `.wasm` 插件均无需重启网关**，只需创建/更新 `wasm` 插件实例并绑定到网关或路由即可热生效。

### 4.1 支持的三种制品来源（`spec.url`）

1. **本地文件（`file://`）**：适合本地开发或容器挂载卷（容器默认外部 Wasm 挂载目录为 `/plugins`）：
   ```json
   {
     "url": "file:///plugins/spacegate_wasm_hello.wasm",
     "sha256": "sha256:<64位十六进制摘要>",
     "plugin_config": {}
   }
   ```
2. **远程 HTTP(S)（`http://` / `https://`）**：支持对象存储或制品库拉取，可配置自定义认证头：
   ```json
   {
     "url": "https://example.com/plugins/spacegate_wasm_hello.wasm",
     "http_headers": {
       "Authorization": "Bearer <token>"
     },
     "sha256": "sha256:<64位十六进制摘要>",
     "module_cache_key": "spacegate-wasm-hello:v1",
     "use_cache": true
   }
   ```
3. **OCI 镜像制品（`oci://`）**：适合 K8s 生产分发，兼容 Higress `WasmPlugin` 与 `oci_auth`（如 `username`/`password` 或 `bearer_token`）：
   ```json
   {
     "url": "oci://registry.example.com/spacegate/plugins/hello-world:v1",
     "oci_auth": {
       "registry": "registry.example.com",
       "username": "<user>",
       "password": "<pass>"
     }
   }
   ```

### 4.2 完整插件实例配置示例（含沙箱限额与并发池）
```json
{
  "url": "file:///plugins/spacegate_wasm_hello.wasm",
  "sha256": "sha256:<64位十六进制摘要>",
  "use_cache": true,
  "fail_strategy": "fail_open",
  "vm_pool_size": 4,
  "plugin_config": {
    "greeting": "hello"
  },
  "clusters": {
    "outbound|8080||auth.default.svc.cluster.local": "http://127.0.0.1:8080"
  },
  "limits": {
    "max_memory_pages": 256,
    "fuel_per_call": 5000000,
    "epoch_timeout_millis": 1000,
    "max_body_bytes": 4194304,
    "max_pending_calls": 16
  }
}
```
在网关或路由的 `plugins` 数组中引用实例（或通过 Admin 页面的“插件管理”直接创建并绑定）：
```json
{ "code": "wasm", "kind": "named", "name": "hello-world" }
```

### 4.3 本地一键运行与验证
在 `spacegate` 仓库根目录执行：
```bash
RUST_LOG=info cargo run -p spacegate --features wasm -- -c file:resource/wasm-hello-demo
```
启动日志中应出现：
```text
hello world from spacegate wasm plugin
hello world wasm plugin configured
```
发送测试请求验证短路响应：
```bash
curl -i http://127.0.0.1:18082/hello-world
```

---

## 5. 其他重点与生产最佳实践

1. **沙箱资源限额（`limits`）**：
   - `max_memory_pages`：单 VM 线性内存页上限（1 page = 64 KiB，如 `256` = 16 MiB），防内存膨胀；
   - `fuel_per_call` / `epoch_timeout_millis`：限制单次回调 CPU 预算与超时时间，防死循环卡死请求；
   - `max_body_bytes`：限制宿主物化请求/响应/外呼 Body 的最大字节数；
   - `max_pending_calls`：限制单 VM 同时未完成的 `proxy_http_call` 数量。
2. **故障策略（`fail_strategy`）**：
   - 默认 `fail_open`（插件 trap/超时时放行请求），适合日志、观测、非关键增强类插件；
   - 鉴权、限流、安全风控类插件务必显式配置为 `fail_close`，避免异常时绕过策略。
3. **并发与 VM 池（`vm_pool_size`）**：
   - 默认 `1`（单 VM 串行）；若插件会发起较慢的 `dispatch_http_call`，建议将 `vm_pool_size` 调大（如 `4`~`16`），多 VM 共享同一份编译后 `Module` 并按 try-lock + 轮询分发，避免长请求阻塞后续流量。
   - 单个 VM 触发 trap 或资源超限时，宿主会在原 slot 自动重建干净的 VM，不会影响网关进程。
4. **缓存与热升级**：
   - 宿主默认按 `(url, sha256)` 缓存已编译的 Wasm Module；
   - 生产升级同一 URL 的 `.wasm` 时，更新 `sha256` 或 `module_cache_key` 即可触发无重启热重载；本地调试期间可临时设 `"use_cache": false` 每次更新实例强制重读重编。
5. **与原生 C ABI 插件的配合**：
   - K8s 多副本部署时，若使用 `file:///plugins/...` 需保证各节点文件一致，更推荐直接用 `oci://` 制品配合 `sha256` 校验统一分发。
