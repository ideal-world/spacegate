# spacegate-admin

纯通用的 SpaceGate 网关管理台底座，只管网关本身的路由、后端、内置插件、账号鉴权和加密传输，不含任何具体业务代码。各业务线在自己仓库里写对应网关插件的管理台插件（注册页面、编辑器、Schema 增强与接口）挂载进来即可，不把其他独立服务的管理界面耦合进网关管理台。

## 包结构

- `packages/spacegate-admin-contract`：基础 contract、Schema 与插件扩展类型。
- `packages/spacegate-admin-serv`：统一 SM2 transport、IAM、CORS、审计和错误处理的 API 服务。
- `packages/spacegate-admin-shared`：跨端 Shell、HashRouter、ManagementStore、typed API client 与 UI 插件插槽。
- `apps/`：Web、App、Desktop 和 Miniapp 宿主。
- `deploy/`：通用部署示例。

## Admin Plugins

服务端和 UI 插件均须提供唯一 `id`、`contractVersion: ADMIN_PLUGIN_CONTRACT_VERSION`（从 `spacegate-admin-contract` 导入，当前为 `1`）。版本不匹配、命名空间重复或占用底座 `app`、`iam`、`admin`、`profile`、`spacegate` 及客户端生命周期成员均拒绝装载。

后端通过 `SpacegateAdminServerPlugin` 注册 `contract` 和 `createProcedures(context)`，两者的顶层命名空间集合必须完全相同。上下文提供 `spacegateClient`、`iam`、`reldb`、`audit`、`core` 和 `requireAdmin(requestContext)`。受保护路由显式使用 `.role('admin')`；额外调用 `requireAdmin` 时必须传入当前请求的 `ServContext`，无会话或缺少管理员角色分别抛出 401、403 鉴权错误。需要业务审计时复用 `spacegate-admin-serv` 的 `recordAudit`，仅记录脱敏信息。`init` 按注册顺序执行，`close` 按逆序执行；Miniapp 必须显式设置 `enableMiniapp: true`。

前端通过 `<AdminWorkspace plugins={plugins} />` 注册 `SpacegateAdminUiPlugin`。`pages[].component` 是返回页面组件或动态导入模块的工厂，页面接收 `AdminUiPluginPageProps`（`store`、`apiClient`、`pluginId`）。`pluginEditors[].component` 接收 `AdminUiPluginEditorProps`（`spec`、`schema`、`store`、`readonly?`、`onchange`、`onvaliditychange`），`validate` 在表单与 JSON 模式保存前执行。`pluginSchemaPatches` 只处理 Schema 副本。以上类型以及 `ManagementStore`、`JsonRecord`、`EditorFeedback`、`PluginEditor`、`SchemaForm` 和布局组件均从 `spacegate-admin-shared` 导入。

使用 `const contract = { reports: reportsContract } satisfies AdminContractExtension` 保留具体路由类型；将它注册到 UI 插件的 `contract`，并在工作区初始化后用同一个路由对象调用 `createPluginApiClient(contract)` 或 `callPluginApi(contract, client => client.reports.list(input))`。先检查结果的 `success` 再读取 `data`。多工作区仅共享配置和路由一致的客户端；每个 `ManagementStore` 只释放自己的引用。手动管理时，使用同一个 `symbol` 调用 `initializeManagementApi(options, owner)` 和 `closeManagementApi(owner)`；无参关闭用于整个宿主退出或测试清理。

## 开发与验证

```bash
pnpm typecheck
pnpm test
pnpm test:browser:otel
pnpm compile
```

所有业务 JSON 请求默认经 `@h-ai/crypto` 双向加密；浏览器 refresh token 使用 HttpOnly Cookie，原生端使用受控安全存储。不要把密钥或令牌放入前端公开变量、插件 Schema、日志或提交记录。
