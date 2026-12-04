# SpaceGate 原生动态库插件开发与加载指南（C ABI v1）

本目录是 SpaceGate **原生动态库插件**（Linux `.so` / macOS `.dylib` / Windows `.dll`）的最小示例。插件基于版本化 C ABI 契约 crate [`spacegate-plugin-abi`](../../crates/plugin-abi/src/lib.rs) 构建，与网关内部 Rust crate 版本、编译器版本和 Cargo features（如 `serde_json/preserve_order`、`schema`）完全解耦。

> **选型提示**：原生动态库在网关**同一进程内**执行，无操作系统级内存隔离，仅适用于**受信插件**（性能敏感、需要直接调用本地库或特定协议）。若面向第三方扩展、多租户隔离或希望频繁免重启热插拔，请优先使用 [WASM（Proxy-Wasm）插件](../wasm-hello/README.md)。

---

## 1. 插件开发规范

### 1.1 Crate 与依赖规范
- 在 `Cargo.toml` 中设置 `crate-type = ["cdylib"]`：
  ```toml
  [lib]
  name = "sayhello"
  crate-type = ["cdylib"]

  [dependencies]
  spacegate-plugin-abi = { path = "../../crates/plugin-abi" }
  ```
- **不要依赖 `spacegate-plugin` / `spacegate-kernel` / `hyper`**：跨动态库传递 Rust 内部结构体会导致 ABI 布局耦合。只依赖 `spacegate-plugin-abi` 和插件自身业务库（如 `serde`、`redis` 等）。
- **必须保持 `panic = "unwind"`**：宿主握手阶段会校验 `SG_MANIFEST_FLAG_PANIC_UNWIND` 标志；若使用 `panic = "abort"` 编译，默认会被宿主直接拒绝，以防运行时 panic 无法被捕获而终止进程。

### 1.2 入口导出规范
- 实现 `spacegate_plugin_abi::DynamicPlugin` trait，并通过 `export_dynamic_plugins!` 宏导出唯一 C 符号 `spacegate_plugin_abi_v1`。
- **禁止使用已废弃的 `dynamic_lib!`（`extern "Rust" fn register`）**：新版网关在加载前会直接拒绝仅导出 `register` 的旧版 `.so`，防止内存布局错位引发 `SIGSEGV`。
- 单个 `.so` 可同时导出多个插件：`export_dynamic_plugins! { PluginA, PluginB }`，但同一 `.so` 内 `CODE` 不可重复。

### 1.3 命名与防冲突规范
- `Plugin::CODE` 推荐使用小写 `kebab-case`（如 `vendor-rate-limit`、`redis-guard`），兼容 K8s 资源命名。
- **禁止与网关内置静态插件重名**（如 `auth`、`hai-auth`、`hai-quota`、`limit`、`static-resource`、`wasm` 等），宿主会直接拒绝覆盖内置插件（`ProtectedPluginCodeConflict`）。

### 1.4 能力声明与性能规范（`CAPABILITIES`）
按需组合声明能力位图（未声明的阶段不会触发 FFI 调用）：
- `SG_CAP_REQUEST_PHASE`：启用 `on_request`（请求头/URI 修改、本地短路响应）
- `SG_CAP_RESPONSE_PHASE`：启用 `on_response`（响应状态码/响应头修改）
- `SG_CAP_REQUEST_BODY` / `SG_CAP_RESPONSE_BODY`：向插件传递物化后的请求体 / 响应体
- `SG_CAP_SCHEMA_JSON`：实现 `schema_json()`，供 Admin UI 自动生成配置表单
- `SG_CAP_TELEMETRY`：允许在返回值中附带遥测字段，写入网关 `TelemetryContext`

> **流式/SSE 关键原则**：如果插件不需要读取或改写正文，**不要声明** `SG_CAP_REQUEST_BODY` / `SG_CAP_RESPONSE_BODY`。未声明时宿主不会物化 `SgBody`，AI 流式（SSE）和大文件响应可零缓冲透传。

### 1.5 并发、IO 与错误处理规范
- 插件结构体须满足 `Send + Sync + 'static`（多请求并发共享只读 `&self`）；单请求内从请求阶段传给响应阶段的状态应放在 `type RequestContext: Send + 'static` 中。
- 宿主在 `tokio::task::spawn_blocking` 中调用 `on_request` / `on_response`，避免同步 IO 阻塞异步 worker；若插件内访问 Redis / HTTP / DB，**务必自行设置连接和读写超时**。
- 配置错误返回 `Err(AbiError::invalid_config(...))`，运行时错误返回 `Err(AbiError::runtime(...))`。插件内若意外触发 `panic!`，导出宏的 `catch_unwind` 会捕获并转为 `SG_STATUS_PANICKED`（请求阶段返回 HTTP 500 + `X-Plugin-Error: <code>`，网关进程不退出）。

---

## 2. 示例说明

### 2.1 最小示例：`examples/sayhello`
[src/lib.rs](src/lib.rs) 展示了只参与响应阶段的最小插件（约 25 行代码）：
- 仅声明 `SG_CAP_RESPONSE_PHASE`（跳过请求阶段开销，且不触碰响应体）；
- 通过 `META_JSON` 提供展示标题与描述；
- 在 `on_response` 中用 `AbiHeaderOp::Set` 注入响应头 `hello: world`；
- 通过 `export_dynamic_plugins! { SayHelloPlugin }` 导出 C ABI v1 入口。

### 2.2 进阶综合示例：`abi_redis_fixture`（`redis-guard`）
如需参考完整业务写法，请查看 [`../../crates/plugin/tests/abi_redis_fixture/`](../../crates/plugin/tests/abi_redis_fixture/src/lib.rs)，包含：
- 独立 `[workspace]` 且开启与宿主相反的 `serde_json/preserve_order`；
- `schema_json()` 返回 JSON Schema；
- `create()` 解析 JSON 配置并校验外部 Redis（`AUTH` / `PING`）；
- `on_request` 短路返回 401、修改请求头、通过 `RequestContext` 传参给 `on_response`、写入 Telemetry 字段；
- `create` / `on_request` / `on_response` 的 `panic!` 边界捕获验证。

---

## 3. 如何构建

### 3.1 本机构建（macOS 生成 `.dylib`，Linux 生成 `.so`）
> 注意：SpaceGate 根 `Cargo.toml` 的 `[profile.release]` 默认设置了 `panic = "abort"` 和 `lto = "fat"`。在根 workspace 内编译 release 动态库时，**必须通过环境变量覆写为 `unwind`**；独立 `[workspace]` 的外部插件仓库默认就是 `unwind`，无需覆写。

```bash
# 在 spacegate 仓库根目录执行（构建本示例）
CARGO_PROFILE_RELEASE_PANIC=unwind CARGO_PROFILE_RELEASE_LTO=false \
  cargo build --release -p sayhello

# 产物路径：
# - Linux: target/release/libsayhello.so
# - macOS: target/release/libsayhello.dylib
```

### 3.2 在 macOS 上为 Linux 容器构建 `linux/amd64` `.so`
确保构建基础镜像的 glibc 版本不高于目标运行镜像（SpaceGate / HAI 网关容器基于 `debian:bookworm-slim`，对应 `rust:1.88-bookworm`）：

```bash
docker run --rm --platform linux/amd64 \
  -v "$(pwd)":/app -w /app \
  -e CARGO_PROFILE_RELEASE_PANIC=unwind \
  -e CARGO_PROFILE_RELEASE_LTO=false \
  mirror.gcr.io/library/rust:1.88-bookworm \
  cargo build --release -p sayhello
```

### 3.3 构建后静态自检
```bash
# Linux 检查导出符号（应包含 spacegate_plugin_abi_v1）
readelf --dyn-syms --wide target/release/libsayhello.so | grep spacegate_plugin_abi_v1

# macOS 检查导出符号（应仅见 _spacegate_plugin_abi_v1）
nm -gU target/release/libsayhello.dylib

# 计算 SHA-256（用于交付校验或白名单配置）
shasum -a 256 target/release/libsayhello.so
```

---

## 4. 现有网关的加载与使用方式

### 4.1 方式一：启动加载（推荐生产方式）
将构建并验收通过的 `.so` 放入插件目录，启动网关时自动完成预检、握手与注册：

- **原版 `spacegate`**（需启用 `dylib` feature）：
  ```bash
  cargo run -p spacegate --features build-local,dylib -- \
    -c file:/etc/spacegate \
    -p /var/lib/spacegate/plugins
  # 也可通过环境变量 PLUGINS=/lib/spacegate/plugins,/var/lib/spacegate/plugins 指定（支持逗号分隔）
  ```
- **HAI 网关镜像（Docker / K8s）**：
  - 将 `.so` 挂载到容器 `/var/lib/spacegate/plugins`；
  - 设置环境变量 `PLUGIN_DIR=/var/lib/spacegate/plugins`（单目录）。

### 4.2 方式二：运行期显式加载（两阶段二次确认接口）
为避免上传半成品文件或普通网关配置更新时意外触发 `.so` 加载，网关**不会**在文件变动或普通配置重载时自动扫描 `.so`，而是提供独立的显式两阶段管理接口 `POST /control/reload_dylibs`：

1. **第一阶段（预检 + 风险提示，不调用 `dlopen`）**：
   ```bash
   curl -fsS -X POST http://127.0.0.1:8888/control/reload_dylibs | jq .
   ```
   接口返回 `executed: false`、候选 `.so` 列表（含状态 `new`/`upgrade`/`unchanged`/`rejected` 与 SHA-256）、风险提示 `warnings`，以及 60 秒有效的一次性 `confirm_token`。
2. **第二阶段（二次确认执行）**：
   ```bash
   curl -fsS -X POST http://127.0.0.1:8888/control/reload_dylibs \
     -H 'Content-Type: application/json' \
     -d '{"confirm": true, "confirm_token": "<上一步返回的confirm_token>"}' | jq .
   ```
   服务端会再次核对目录文件指纹未在确认期间被篡改（若有变更返回 `409 Conflict`），校验通过后执行增量加载。

### 4.3 创建实例、绑定与运行时验证
插件注册后，后续**实例配置的增删改与路由绑定均支持实时热生效**，无需重启网关：

- **文件配置示例**：
  - 创建实例文件 `plugin/sayhello.demo.json`：`{}`
  - 在 `gateway/<网关名>/config.json` 的 `gateway.plugins`（或路由的 `plugins`）中绑定：
    ```json
    { "code": "sayhello", "kind": "named", "name": "demo" }
    ```
- **Admin 管理端**：点击“刷新插件目录”即可看到新注册插件（若有 `schema_json()` 会自动渲染配置表单），随后创建实例并绑定。
- **管理 API 验证**：
  ```bash
  curl -fsS http://127.0.0.1:8888/plugin-list | jq '.[] | select(.code == "sayhello")'
  curl -fsS 'http://127.0.0.1:8888/plugin-schema?code=sayhello' | jq .
  curl -fsS http://127.0.0.1:8888/plugin-snapshot/repo | jq '.sayhello'
  ```

---

## 5. 其他重点与运维注意事项

1. **可选安全与资源限流环境变量（默认全部关闭，避免误杀正常插件）**
   | 环境变量 | 默认值 | 说明 |
   | --- | --- | --- |
   | `SPACEGATE_DYLIB_ALLOWLIST` | 未启用 | 逗号分隔的 SHA-256 白名单；生产环境推荐开启，从供应链源头拦截未授权 `.so` |
   | `SPACEGATE_DYLIB_CALL_TIMEOUT_MS` | 不限制 | 单次 FFI 回调超时（毫秒），超限返回 HTTP 504 |
   | `SPACEGATE_DYLIB_MAX_CONCURRENT_CALLS` | 不限制 | 单插件实例最大并发阻塞 FFI 调用数，超限返回 HTTP 503 |
   | `SPACEGATE_DYLIB_CB_THRESHOLD` | `0`（关闭） | 连续 `PANICKED` / 超时次数达到阈值时开启熔断（正常业务错误 `RUNTIME_ERROR` 不计入） |
   | `SPACEGATE_DYLIB_CB_COOLDOWN_MS` | `30000` | 熔断冷却时长（毫秒），仅在 `CB_THRESHOLD > 0` 时生效 |
   | `SPACEGATE_DYLIB_MAX_FILE_BYTES` | 不限制 | 允许加载的单个 `.so` 文件最大字节数 |
   | `SPACEGATE_DYLIB_MAX_BODY_BYTES` | 不限制 | 允许跨 FFI 传递的请求/响应 Body 最大字节数 |
2. **热升级同名 `.so` 的内存说明**：运行期通过 `/control/reload_dylibs` 升级同名 `.so` 时，宿主会先复制到私有临时 staging 路径再 `dlopen` 防止踩踏旧代码页，但旧库映射会驻留至存量实例/进程退出；生产升级仍建议通过受控滚动发布完成。
3. **排查加载日志**：即便宿主在安装全局 `tracing` subscriber 之前扫描 `PLUGIN_DIR`，加载器也会自动将 `[Sg.Plugin.Dylib] INFO/WARN ...` 兜底输出到 `stderr`，可直接通过 `docker logs` 排查拒绝原因。
4. **安全边界**：C ABI v1 解决的是跨版本 ABI 崩溃与普通 Rust `panic!`；同进程 `.so` 无法防住恶意代码调用 `abort()` / `_exit()` 或直接访问进程内存，**严禁加载来源不明的 `.so`**。
