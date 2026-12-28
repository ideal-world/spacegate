# hai-api-client 参考

`@h-ai/api-client` 用共享 HTTP 契约提供带类型的调用。默认客户端包含 IAM、Storage 和 AI；应用可从与 Serv 或 Kit 共用的契约创建独立客户端。

## 使用步骤

### 1. 确定 API 地址和客户端所有者

`baseUrl` 包含部署时启用的 API 前缀。浏览器同源部署可用 `/api/v1`，Node.js 和没有浏览器来源的设备使用完整的 HTTP(S) 地址。业务和刷新路径相对 `baseUrl`；密钥交换从其 Origin 解析站点根绝对路径。地址中省略凭据、查询和片段。应用通过 `init(config)` 传入公开设置。

浏览器布局可复用默认客户端。多用户 SSR 按请求使用 `apiClient.create(contract)`。在初始化成功后调用业务接口，所属请求、应用或布局结束时调用 `close()` 释放实例。并发初始化同一未就绪实例共享当前工作；已就绪或正在关闭时初始化返回 `CONFIG_ERROR`。 `client.config` 返回生效的绝对 `baseUrl` 和脱敏快照。

### 2. 从共享契约创建客户端

把服务端已挂载的契约节点传给工厂。应用已有共享契约包时，从该包的公开入口导入。下例直接用 `@h-ai/api-contract` 的 IAM 契约，按需添加该依赖。只使用标准 IAM 操作时，也可初始化默认客户端。

```ts
import { apiClient } from '@h-ai/api-client'
import { apiContract } from '@h-ai/api-contract'

export async function loadAuthPolicy(baseUrl: string) {
  // Serv 或 Kit 已在该地址下挂载标准 IAM 路由。得到单独的客户端后再初始化。
  const client = apiClient.create({ iam: apiContract.iam })
  const ready = await client.init({ baseUrl })
  if (!ready.success)
    return ready

  try {
    // 公开路由无输入。成功数据为认证策略或 null，失败返回公开错误。
    return await client.iam.auth.publicConfig()
  }
  finally {
    await client.close()
  }
}
```

### 3. 控制单次请求并判断结果

操作的第一个参数按契约传业务输入。没有业务输入时，可用 `undefined` 占位后传 `options`。使用 `options.signal` 取消本次调用，`options.context.autoRefresh: false` 跳过本次调用的自动刷新。 `context.keepalive` 设置 Fetch 离页选项；浏览器仍可限制大小及发送时机。敏感操作传 `context.reauthentication`，允许重试时可用 `context.reauthorize` 提供新票据，返回 `null` 取消重试。

`apiClient.sse(url, options)` 可独立使用，返回异步迭代器。认证和取消由调用方通过 headers 和 signal 提供，不自动读登录状态、刷新令牌或跟随重定向。只连接可信地址。按事件的 id 保存进度，用 cursor 恢复。默认发送 Last-Event-ID，cursorParam 指定查询参数名，勿把凭据放进游标。data 始终为文本。

默认 45 秒无完整帧或注释心跳会断开重试。网络中断、提前结束和 5xx 默认最多额外尝试 3 次，从 500 毫秒开始指数退避并加随机抖动，最长 30 秒。204、取消或退出循环正常结束。4xx（包括 410）、格式错误、单帧超限或耗尽次数会抛错。可检查 code 和 HTTP status。410 时先重新读取快照。用 heartbeatTimeoutMs、maxRetries、retryDelayMs、maxFrameBytes 调整，单帧上限默认 256 KiB。原有契约流调用不变。

标准业务结果先判断 `success`。自定义裸 JSON 或 SSE 成功时返回值或异步迭代器，调用或建立流失败时返回 `HaiResult<never>` 的失败分支。数字用 `typeof result === 'number'` 区分，流用 `Symbol.asyncIterator in result` 判断。流建立后的错误通过迭代抛出。可转换为 JSON Schema 的 Zod 输出按线上 JSON 校验，失败返回 `VALIDATION_FAILED`。

`timeout` 默认 30000 毫秒，覆盖等待响应头、完整 JSON 和失败响应正文。请求期限到达时返回 `TIMEOUT`，调用方中止时返回 `CANCELLED`。观察器用 `errorCode` 区分。自定义 `fetch` 仍应响应信号以释放资源，客户端停止等待后底层操作可能仍在执行。用调用方的 `signal` 停止读取已经建立的流。超时发生在写入操作时，先查询服务端结果再决定是否重试。

### 调用按需发布的契约

服务端发布 `apiContract.extensions` 中的操作后，用对应的项目契约调用 `apiClient.create(contract)`。流式聊天 `client.ai.chats.streamCompletion({ messages }, { signal })` 成功返回异步可迭代对象，建立失败返回 `HaiResult`，收到 `type: 'done'` 表示完整结束。上传传入 `File`，图像生成、语音合成和文件下载成功返回 `File`。调用为 SSE 或文件明确配置的 HTTPS 端点时，使用对应的 HTTPS 客户端配置。

## Token Storage 适配器

| 工厂调用 | 存储位置 | 适用场景 |
| --- | --- | --- |
| `apiClient.tokenStorage.httpOnlyCookie()` | 实例内存保存访问令牌，浏览器保存服务端写入的刷新 Cookie | 启用 `auth` 且省略 `auth.storage` 时的默认值。服务端同步启用 Cookie 刷新。 |
| `apiClient.tokenStorage.memory()` | 新建的进程内存保存访问和刷新令牌 | SSR 或 Node.js 测试，按请求或用例隔离。 |
| `capacitor.createTokenStorage()` | Capacitor 的原生安全存储 | Android 或 iOS 应用显式注入。安装对应的原生插件。 |

浏览器 Cookie 模式自动发送 `credentials: 'include'`。跨域服务端允许指定的页面 Origin 和凭据，Cookie 属性应与部署域名匹配。使用 Serv 的后端在 `serv.createApp` 选项中提供 `auth: { iam }` 和 `refreshCookie: {}`，浏览器调用配置中的刷新路径。Node.js SSR 的全局 Fetch 不带浏览器的 Cookie jar，入站身份由应用按请求注入。

同一 Serv 同时服务浏览器和原生应用时，两端沿用项目的 `refreshCookie.nativeTokenTransport` 约定。独立 `mobile-app` 配合 `api` 使用 `clientName: 'hai-mobile-app'`，Fullstack 移动端使用 `<项目名>-app`。仅在原生宿主设置 `headers: { 'x-hai-token-transport': 'body' }` 和 `auth.storage: capacitor.createTokenStorage()`。服务端同时核对请求标记、客户端名称和允许的原生 Origin。`auth.terminalType` 只设置 `x-hai-terminal`，不能单独切换刷新方式。浏览器保留 Cookie 流程。原生应用安装对应的安全存储插件，分别验证登录、重启后刷新和退出。

跨域接入时按独立 `api` 模板合并 CORS 请求头。在 YAML 的允许列表上补齐 `x-request-client`、`x-hai-terminal`、`x-hai-token-transport` 和 `x-hai-reauthentication`，保留授权、内容类型和自定义头。Web 配置明确的页面 Origin 并允许凭据，原生来源填入 `cors.nativeOrigins`。分别检查 OPTIONS、登录、重启后刷新和退出。Web 的刷新凭据仅由浏览器 Cookie 管理，原生应用从安全存储读取并通过请求体续期。Serv 刷新 Cookie 使用 `SameSite=Strict`。Web 页面与 API 应同站部署，例如同协议同主机的不同端口。跨站部署可通过站内反向代理转发 API。

`client.auth.setTokens(tokens)` 和 `client.auth.clear()` 等待适配器完成，适配器失败时 Promise 拒绝。成功登录和注册可用认证动作自动提交。若直接调用 `client.iam.auth.login(input)`，应用先检查结果，再把 `data.tokens` 交给 `client.auth.setTokens(tokens)`。退出时先请求 IAM 撤销会话并清除 Cookie，再清理客户端的本地凭据。 `close()` 结束运行期、清理订阅和等待在途的凭据操作，宿主保存并按自身策略清理注入的适配器。

`TokenPair` 包含用于 Bearer 请求头的 `accessToken`、内存或原生存储使用的可选 `refreshToken`、以秒为单位的 `expiresIn`，以及固定的 `tokenType: 'Bearer'`。适配器实现 `getAccessToken()`、`setAccessToken(token)`、`getRefreshToken()`、`setRefreshToken(token)`、`clear()`。存储缺值时读取返回 `null`，读写故障拒绝 Promise。替换令牌时管理器先清理旧凭据，再写入新响应实际提供的值。内置 Cookie 适配器由服务端管理 Cookie。

`auth.refreshPath` 默认 `/auth/refresh`，刷新超时默认 10000 毫秒。只有明确的会话认证拒绝才触发刷新或恢复。刷新端点返回 401 时按失效处理，限流、暂时性失败和网络超时保留原凭据。设置 `auth.recoverSession` 时，在恢复期间记录当前用户 ID，用 `expectedUserId` 约束登录，并在新凭据提交后返回 `true`。客户端重新核对身份、取消状态与运行期，再决定是否重试原调用。配合 `ui.createSessionRecovery` 时，退出或卸载可用 `recovery.cancel()` 停止界面恢复流程。

会话明确失效时，可在未启用 `recoverSession` 的客户端配置 `onRefreshFailed` 显示重新登录入口。刷新成功后，用 `auth.onTokenRefreshed` 更新应用会话状态，或在已初始化的客户端上用 `client.auth.onTokenRefreshed(({ expiresIn }) => showLifetime(expiresIn))` 为页面订阅。销毁页面时调用返回的取消函数。应用状态只接收期限等展示字段。

## 核心 API

| API | 用途 |
| --- | --- |
| `apiClient.create(contract)` | 从应用契约创建独立实例。 |
| `client.init(config)`、`client.close()` | 管理该实例的运行期；初始化返回 `HaiResult`。 |
| `client.isInitialized`、`client.config` | 查看就绪状态和脱敏配置。 |
| `client.auth.setTokens(tokens)`、`client.auth.clear()` | 替换或清理当前实例的凭据。 |
| `client.auth.onTokenRefreshed(callback)` | 订阅已提交的刷新，返回取消订阅函数。 |
| `client.observeRequests(observer)` | 每次逻辑调用产生一条诊断摘要，返回取消订阅函数。 |
| `apiClient.createAuthActions(client)` | 为具有标准 IAM 认证契约的客户端生成表单动作。 |

### Transport 配置

| 字段 | 说明 |
| --- | --- |
| `transport.crypto` | 已初始化的 `@h-ai/crypto` 实例。 |
| `transport.keyExchangePath` | 从 `baseUrl` 的源解析的绝对协商路径，默认 `/api/v1/_hai/key-exchange`。 |
| `transport.maxPlaintextBytes` | 可选的明文字节上限；省略时采用握手公布的值，传入后只能收紧。 |

服务端通过 Serv 或 Kit 启用密钥交换和加密路由。服务端管理密钥环和共享的公钥登记。客户端通过 HTTPS 获取握手公钥及版本。启用 `transport` 的实例对业务和刷新使用同一个加密链路。服务端允许普通 HTTPS 的路由可通过普通 `fetch` 或独立未配置 `transport` 的客户端调用。如果同页使用 Kit 的浏览器加密包装，还需将该路由纳入 Kit 的公开 `transport.excludePaths`，并与服务端路径策略一致。客户端关闭后，再由依赖所有者决定是否关闭 Crypto。

启用了 IAM 和 Crypto 的 CLI 独立移动模板默认使用加密。模板用 `PUBLIC_API_TRANSPORT=off` 对应允许普通 HTTPS 的部署，用 `PUBLIC_API_KEY_EXCHANGE_PATH` 覆盖公开的绝对协商路径。握手失败返回错误，由应用处理。加密时间错误映射为 `VALIDATION_FAILED`，`cause.transportCode` 和 `cause.serverTime` 记录底层编号与 Unix 毫秒。容量超限映射为 `PAYLOAD_TOO_LARGE`，原因可包含 `direction`、`stage`、`limitBytes` 和 `actualBytes`。

## 常见模式

- `client.observeRequests(observer)` 按逻辑操作计数，`attempts` 记录实际业务请求次数。请求摘要的路径可能含业务编号。同步观察器做有界收集，页面卸载时取消订阅。
- `ai.chats.createCompletion({ messages, tools, tool_choice })` 返回非流式 JSON。读取 `choices` 中的工具调用；应用自行授权并执行工具，再通过对应的 `tool_call_id` 提交结果。需要流时使用应用自己的流契约。
- 对服务端的有效失败 `HaiResult` 保留业务码和 `traceId`，按实际 HTTP 状态执行公开化处理。界面使用安全消息和可用的追踪编号。验证超时、取消、刷新与退出，并按业务结果确认写入是否完成。
- 动态领域可用 `client.payment?.orders` 访问。 `then` 是保留属性；客户端和领域对象可作为普通值传入 `Promise.resolve`。

## 传输与错误

非 2xx 响应中有效的失败 HaiResult 保留业务码、消息和 traceId，脱敏使用实际 HTTP 状态。测试 409、422、429 和 5xx，另外验证 HTTP 200 业务失败。UI 包装 Error 时通过 cause 保留 HaiError。日志级别与诊断用 [日志与错误诊断](../hai-app-create/logging.md)。

Serv/Kit 对已经验证绑定、签名和 MAC 但超过时窗的请求返回加密 HTTP 400。API Client 将 `TransportTimeError`（`hai:crypto:071`）映射为 `VALIDATION_FAILED`，在 `cause.transportCode` 和 `cause.serverTime` 存入诊断。`serverTime` 是 Unix 毫秒，可提示用户校时。优先保留加密响应里的服务端 `error.traceId`，缺失时沿用请求编号。

## 配置驱动认证页面

初始化时提供 `auth: {}` 启用默认 Cookie 适配器，或显式选择安全适配器。 `apiClient.createAuthActions(client)` 绑定该实例的标准 IAM 路由，然后可把动作交给 `AuthPanel` 或自定义表单。页面先通过 `publicConfig()` 取得允许的登录方式，再发起登录或注册；取得完整会话时动作已提交本地凭据。登录输入使用 `identifier` 和 `password`，`method` 默认为 `password`，也可为 `ldap`、`email` 或 `sms`。验证码模式传 `code`，类型所需的 `password` 可填空字符串。需要交互挑战时先按用途调用 `createCaptcha({ operation })`，再提交求解所得的 `captcha`。敏感操作通过 `reauthenticate(password, operation)` 取得 `data.ticket`。

LDAP 登录用 `actions.login({ method: 'ldap', providerId, identifier, password })`。OAuth2 用 `actions.startOAuth2({ providerId })` 发起授权，回调时用 `actions.loginWithOAuth2` 提交 `code`、`state`、`verifier` 和可选的 `iss`。若返回 `bindingRequired`，用 `actions.bindExternal({ ticket, password })` 提交单次票据和原账号密码。

用 `client.iam.auth.currentUser()` 的 `roles` 和 `permissions` 控制页面显示。Serv 或 Kit 在每次请求按已验证的身份核对路由权限及目标资源。业务调用的 401 需要结合错误码判断会话或再次验证状态，403 提示权限不足并保留登录状态。对敏感操作把用途票据传给该次调用的 `context.reauthentication`。自定义业务继续使用与宿主共享的路由树，例如 `client.reports.exports.create({ reportId, format: 'pdf' })`。此名称和参数取决于应用的契约。
