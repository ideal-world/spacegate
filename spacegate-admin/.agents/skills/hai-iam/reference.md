# hai-iam — 详细用法

用户的 `checkPermission(userId, code)` / `getUserAuthorization` 仅查询主体授权，不含请求的 API Key scope；受保护请求使用 `iam.auth.verifyToken` 的已收敛会话权限。API Key 的完整配置、交集示例和撤销流程见对应小节。

角色成员数使用 `getRoleUserCounts(roleIds)`，一次聚合返回 `HaiResult<Map<string, number>>`；成功时无关联为 0，失败必须展示错误，不能伪造零值。

角色资料和权限必须通过 `createRole({ ..., permissionIds })` / `updateRole(id, { ..., permissionIds })` 一次事务保存，禁止在应用层并行增删权限模拟替换。空数组清空、未传保持、未知权限失败、重复 ID 去重；并发以最后提交的完整集合为准。自管事务提交后同步会话，外部事务由调用方提交后同步。

管理界面自动创建角色时使用 `role_${core.id.generate()}` 生成 code，显示名称独立保存；不要通过移除中文、表情或折叠大小写生成标识。重命名不重建 code。

> `@h-ai/iam` 是统一的身份与访问管理模块，支持多种认证策略（密码/OTP/LDAP/OAuth2/API Key）、Bearer Token 管理和 RBAC 授权。

## 运行环境

> ⚠️ **服务端模块（Node.js only）。** 浏览器端通过 `@h-ai/api-client` 的 typed client 调用 IAM API，例如 `apiClient.iam.auth.login()`。HTTP 契约统一来自 `@h-ai/api-contract`。

## 依赖

| 依赖 | 用途 | 何时需要 | 接入顺序 |
| --- | --- | --- | --- |
| `@h-ai/reldb` | 保存账号、角色和权限。 | 必需。 | 在 `iam.init()` 前初始化。 |
| `@h-ai/cache` | 管理会话、一次性验证码和票据。 | 必需。 | 在 `iam.init()` 前初始化。 |
| `@h-ai/core`、`zod` | 提供日志和上下文，校验配置和输入。 | 随 IAM 安装。 | 应用使用自定义日志或共享配置时先配置 Core。 |
| `@h-ai/crypto` | 提供密码哈希等加密能力。 | 随 IAM 安装。 | `iam.init()` 复用已就绪的 Crypto，并在需要时自行初始化。 |
| `@h-ai/credential` | 读取 LDAP 绑定账号或 OAuth2 客户端凭证。 | 随 IAM 安装，使用 `credentialRef` 时配置[服务端密钥环](../hai-credential/SKILL.md)。 | IAM 可复用已初始化的模块，或在密钥环非空时自行初始化和关闭。 |
| `@h-ai/audit` | 采集 IAM 安全事件。 | 随 IAM 安装。应用启用审计采集时使用。 | 先启动 Audit 并启用 `capture`，再启动 IAM。关闭时先停 IAM。 |
| `@h-ai/reach` | 用标准模板发送验证码和密码通知。 | 使用 Reach 发送时安装。应用也可提供发送回调。 | 先初始化 Reach，再传给 `iam.init({ ...config, reach })`。 |
| LDAP 目录与 `ldapts` | 连接目录以执行 LDAP 登录。 | 开启 LDAP 登录时需要目录。选用默认客户端时安装 `ldapts`。 | 向 IAM 提供目录配置。自定义客户端通过 `ldapClientFactory` 注入。 |
| `altcha` | 生成和验证人机挑战。 | 随 IAM 安装。开启人机验证时使用。 | IAM 按配置调用。 |

## 适用场景

- 用户注册与登录（密码/OTP/LDAP/OAuth2/API Key）
- Bearer Token 认证与管理（TokenPair: accessToken + refreshToken）
- Token 刷新（rotation 策略）与吊销
- RBAC 角色/权限的创建、分配与检查
- API Key 管理（创建、吊销、验证）
- 密码重置流程
- 与 kit 集成的认证守卫
- 通过 `@h-ai/api-contract` 暴露 IAM HTTP contract

## 使用步骤

### 1. 配置

向 Core 注册 `IamConfigSchema` 后读取 `core.config.getOrThrow<IamConfigSettingsInput>('iam')`，仅在顶层补运行时依赖。再次解析会改变 `externalProviders` 的引用，导致 IAM 无法订阅文件更新。无效的替换配置会保留原实例。

```yaml
# config/_iam.yml
password:
  minLength: 8
  requireUppercase: true
  requireNumber: true
session:
  maxAge: 86400
  refreshTokenMaxAge: 604800 # 7 天
  sliding: true
  singleDevice: false
login:
  password: true
  otp: false
register:
  enabled: true
security:
  maxLoginAttempts: 5
  lockoutDuration: 900
rbac:
  defaultRole: user
  superAdminRole: super_admin
```

约定环境变量优先于 YAML，例如 `HAI_IAM_PASSWORD_MINLENGTH`、
`HAI_IAM_SESSION_MAXAGE`、`HAI_IAM_SECURITY_MAXLOGINATTEMPTS`。

### 2. 初始化

```typescript
import { cache } from '@h-ai/cache'
import { core } from '@h-ai/core'
import { IamConfigSchema, iam } from '@h-ai/iam'
import { reldb } from '@h-ai/reldb'

// 以下为单机开发配置。宿主统一管理三个模块，借用的依赖由原所有者关闭。
core.init({ configDir: './config', configSchemas: { iam: IamConfigSchema } })
const runtime = core.module.createRuntime([
  {
    name: 'reldb',
    start: () => reldb.init({ type: 'sqlite', database: './data.db' }),
    close: () => reldb.close(),
  },
  {
    name: 'cache',
    start: () => cache.init({ type: 'memory' }),
    close: () => cache.close(),
  },
  {
    name: 'iam',
    start() {
      const config = core.config.validate('iam', IamConfigSchema)
      return config.success ? iam.init(config.data) : config
    },
    close: () => iam.close(),
  },
])

// 缓存或 IAM 启动失败时，runtime 自动反序清理。
const started = await runtime.start()
if (!started.success)
  throw new Error(started.error.message, { cause: started.error })
try {
  // 在此处理请求，等待服务停止。
}
finally {
  const closed = await runtime.close()
  if (!closed.success)
    throw new Error(closed.error.message, { cause: closed.error })
}
```

用服务端 iam.providers.list() 读取配置，浏览器只消费 await iam.getPublicConfig() 的白名单。

`iam.init` 创建五张账号与授权表、外部身份绑定表 `hai_iam_external_identities` 和提供方配置表 `hai_iam_auth_providers`。启用 API Key 登录时另建 `hai_iam_api_keys`。

Token 和 OTP 存储在 cache 中（不落库）。session/refresh/index 位于同一用户分区版本文档，通过单键 CAS 提交。

### 可选 LDAP 与通知

LDAP 默认关闭，Reach 不属于 IAM 的启动前置依赖。`ldapts` 和 `@h-ai/reach` 是可选 peer dependency，基础密码/RBAC 无需安装这两个包。

- 使用默认 LDAP 客户端时，在服务端安装 `ldapts`。按目录 ID 在 `externalProviders` 下设置 `kind`、`label`、`url`、`searchBase` 和 `credentialRef`。`searchFilter` 默认 `(uid={{username}})`。AD 可配置 `(sAMAccountName={{username}})`、对应的 `usernameAttribute` 和 `identityAttribute: objectGUID`。`ldaps://` 使用 TLS，`ldap://` + `useTls: true` 使用 StartTLS。`ldapClientFactory` 可注入返回 `bind/search/unbind` 和 HaiResult 的客户端，此时无需安装 `ldapts`。
- Reach 自动发送。先初始化 `@h-ai/reach`，在 `iam.init({ ...settings, reach })` 中注入。`otp_email` 和 `otp_sms` 使用 `{code}`。`password_reset` 和 `password_reset_sms` 使用 `{token}`、`{expiresAt}`、`{resetUrl}`，也用于初始设密邀请。这几类通知均传 `ignoreDnd: true` 和 `sensitive: true`，让历史只保留投递元数据。`passwordReset.mode` 选择 `email` 或 `phone`。直连阿里云时用 `templateCodes` 关联审核通过的编码。
- 自定义发送：直接传 `onOtpSendEmail(email, code, context)`、`onOtpSendSms(phone, code, context)`、`onPasswordResetRequest(user, token, context)`，均返回 `Promise<void>`；context 包含 expiresAt/idempotencyKey，发送服务按该稳定键持久化去重，异常表示结果未知，不自动重发。可以只实现选用通道或与 Reach 混用，显式回调优先。检查发送服务结果，投递失败在回调内抛错；IAM 捕获并返回业务错误，不要吞掉发送失败。
- `otp` 必须有配置并开启所需通道；缺少回调或标准模板时 `iam.publicConfig` 不公布该入口。Reach 由应用管理生命周期，IAM 不负责初始化或关闭。Console 仅记录元数据。

协议以 Modal 显示，关闭后保留输入。URL 方式必须为 HTTP(S) 且页面允许 iframe 嵌入；脚本被隔离禁用。`LoginForm/RegisterForm` 提供 `header/extraFields/footer`；`AuthPanel` 提供 `loginHeader/loginFields/loginFooter`、`registerHeader/registerFields/registerFooter`。额外字段由应用绑定状态，在自己的动作中处理，IAM 不接收未经定义的字段。

密码登录接收 identifier/password，以及启用时的单用 captcha 证明；AuthPanel 将 LoginForm 的 username 映射为 identifier。会话期限来自服务端 session.maxAge/refreshTokenMaxAge，不增加未实现的登录偏好字段或持久会话选择框。


`captcha.enabled` 默认关闭；开启后共享 Cache 保存自托管 ALTCHA 的签名秘密/用途/相对TTL，iam.auth.createCaptcha({operation}) 只返回 {id,challenge}。标准 AuthPanel/createAuthActions 自动求解并通过 captcha 字段提交；自定义表单用 altcha/lib 求解。login/register/sendOtp/passwordReset/renewPassword 严格用途绑定，验证后原子单用，失败也需新挑战；API Key 机器鉴别和管理员创建/邀请不额外加人机交互。sendOtp(identifier,{captcha})、requestPasswordReset(identifier,{captcha}) 第二参数不能在审计/HTTP包装层丢失。TTL默认120秒、cost5000、maxCounter100，可按设备设置；计算工作量不保证是真人。Cache 故障拒绝，重初始化不延期，证明不持久化在浏览器或进入日志。标准 Kit 须导出 POST /api/auth/captcha，Serv 已提供；公开配置只含 captcha.enabled。错误030/031/032/033分别需验证/无效已用过期/关闭/不可用。

## 核心 API

### 认证 — `iam.auth`

| 方法               | 签名                                                           | 说明                                             |
| ------------------ | -------------------------------------------------------------- | ------------------------------------------------ |
| `login`            | `({ identifier, password }) => Promise<HaiResult<AuthResult>>` | 密码登录（用户名/邮箱/手机号）                   |
| `loginWithOtp`     | `({ identifier, code }) => Promise<HaiResult<AuthResult>>`     | OTP 验证码登录                                   |
| `loginWithLdap` | `({ providerId?, username, password }) => Promise<HaiResult<ExternalLoginResult>>` | 多目录时指定提供方，返回会话或待绑定结果 |
| `startOAuth2` | `({ providerId }) => Promise<HaiResult<{ url, verifier }>>` | 发起 OAuth2 授权 |
| `loginWithOAuth2` | `({ code, state, verifier, iss? }) => Promise<HaiResult<ExternalLoginResult>>` | 处理回调，返回会话或待绑定结果 |
| `bindExternal` | `({ ticket, password }) => Promise<HaiResult<AuthResult>>` | 校验同名账号的本地密码并绑定 |
| `loginWithApiKey`  | `({ key }) => Promise<HaiResult<AuthResult>>`                  | API Key 登录                                     |
| `sendOtp`          | `(identifier) => Promise<HaiResult<{ expiresAt }>>`            | 发送 OTP 验证码                                  |
| `verifyToken`      | `(token) => Promise<HaiResult<Session>>`                       | 验证会话并读取当前用户状态及授权；必要状态读取失败拒绝 |
| `logout`           | `(token) => Promise<HaiResult<void>>`                          | 登出                                             |
| `registerAndLogin` | `(options: RegisterOptions) => Promise<HaiResult<AuthResult>>` | 注册并登录（一站式）                             |

**AuthResult**（已改造为 TokenPair）：

```typescript
interface AuthResult {
  user: User
  tokens: TokenPair
  roles: string[]
  permissions: string[]
  agreements?: AgreementDisplay
}

interface TokenPair {
  accessToken: string
  refreshToken: string
  expiresIn: number
  tokenType: 'Bearer'
}
```

### 外部登录

在 `_iam.yml` 的 `externalProviders` 下按 ID 配置入口，服务账号按[服务凭证](../hai-credential/SKILL.md)设置。向 `iam.init` 传入 Core 加载的 `externalProviders` 原对象即可监听文件更新。校验失败时保留上次有效配置。

| 调用入口 | 作用 |
| --- | --- |
| `iam.providers.list()` | 获取文件与数据库合并后的配置，管理端使用。登录页读取 `iam.getPublicConfig()`。 |
| `iam.providers.save('staff', { enabled: false })` | 替换数据库中的覆盖对象，停用文件定义的 `staff`。各节点下次读取时生效。 |
| `iam.providers.remove('staff')` | 删除数据库设置。有文件配置时恢复文件值，否则移除入口。 |

管理端保存时先核对现有 `override`。只改启停时，将 `enabled` 合入现有覆盖对象再调用 `save`，避免覆盖其余改动。数据库的 `kind`、`label`、`enabled` 和 `credential_ref` 是独立列，`settings` 只存协议参数。`enabled` 为 `NULL` 时继承文件，`0` 禁用，`1` 启用。禁用后拒绝新登录、回调和绑定，保留已有会话和绑定。管理查询返回 `createdAt`、`createdBy`、`updatedAt`、`updatedBy`，纯文件配置的四项均为 `null`。

OAuth2 使用授权码与 PKCE。OIDC 配置 `jwksUri`，普通 OAuth2 指定 `userInfoEndpoint` 和稳定的 `subjectAttribute`。在当前标签页暂存 `verifier`，回调时取出并清除它和授权参数。

先检查 `success`，再区分会话和 `bindingRequired`。按提供方 ID、身份域摘要和稳定主体匹配绑定，无重名时创建本地账号。并发首登只复用完全匹配的已提交绑定。同名未绑定时，用五分钟内有效的单次 `ticket` 和原账号的本地密码调用 `iam.auth.bindExternal`。收到完整会话后才写入 Cookie 或令牌。同一提供方下已有的绑定不能被其他身份覆盖。

`User.localPasswordPending` 为 `true` 时，用户在绑定的外部登录后五分钟内可首次设置本地密码。后续改密验证本地旧密码。设置与重置只更新本地账号。

### 会话管理 — `iam.session`

| 方法                | 签名                                                                    | 说明                                     |
| ------------------- | ----------------------------------------------------------------------- | ---------------------------------------- |
| `create`            | `({ userId, username, roles, source? }) => Promise<HaiResult<Session>>` | 创建会话（返回含 TokenPair 的 session）  |
| `get`               | `(token) => Promise<HaiResult<Session \| null>>`                        | 获取会话（滑动续期自动延长）             |
| `verifyToken`       | `(token) => Promise<HaiResult<Session>>`                                | 验证令牌                                 |
| `update`            | `(token, data, expectedVersion) => Promise<HaiResult<void>>`            | 更新会话字段（浅合并 data）              |
| `delete`            | `(token) => Promise<HaiResult<void>>`                                   | 删除会话                                 |
| `deleteByUserId`    | `(userId) => Promise<HaiResult<number>>`                                | 删除用户所有会话（返回删除数量）         |
| `refresh`           | `(refreshToken) => Promise<HaiResult<TokenPair>>`                       | 刷新 Token（rotation：旧 Token 失效）    |
| `revokeRefresh`     | `(refreshToken) => Promise<HaiResult<void>>`                            | 吊销 refreshToken                        |
| `patchUserSessions` | `(userId, updates: SessionFieldUpdates) => Promise<HaiResult<void>>`    | 批量更新用户所有会话的 roles/permissions |

**Token 刷新（rotation 策略）**：

- `refresh()` 会删除旧的 accessToken + refreshToken
- 创建全新的 session，返回新的 TokenPair
- 旧 refreshToken 立即失效，防止重放攻击

### 一次性票据 — `iam.ticket`

短期、一次性能力票据，用于无法携带 Bearer Token 的通道（如 WebSocket URL 或下载链接）。新签发票据以 SHA-256 摘要作为缓存键，用途和时效核验通过才原子消费。应用仍需核验资源的当前权限。

| 方法      | 签名                                                                                    | 说明                               |
| --------- | --------------------------------------------------------------------------------------- | ---------------------------------- |
| `issue`   | `({ subjectId, purpose, grant?, ttlMs? }) => Promise<HaiResult<{ ticket, expiresAt }>>` | 签发（默认 30s）                   |
| `consume` | `(ticket, { purpose? }?) => Promise<HaiResult<{ subjectId, purpose, grant }>>`          | 原子消费（单次有效，用途不符拒绝且保留票据） |

```ts
// 为已认证用户 user-1 签发 ai-audio 的 transcribe 票据。成功 data 含票据字符串及到期毫秒值。
const issued = await iam.ticket.issue({ subjectId: 'user-1', purpose: 'ai-audio', grant: { operation: 'transcribe' } })
if (!issued.success) throw new Error(issued.error.message)
// 用签发结果中的 ticket 按 ai-audio 用途消费。成功 data 含 subjectId、purpose 和 grant。
// 并发消费只有一次成功，过期或用途不符时返回失败。
const consumed = await iam.ticket.consume(issued.data.ticket, { purpose: 'ai-audio' })
```

错误码：`TICKET_INVALID`(hai:iam:110) / `TICKET_EXPIRED`(hai:iam:111) / `TICKET_ISSUE_FAILED`(hai:iam:112)。

### 用户管理 — `iam.user`

用户、权限和 API Key 列表的 `search` 都按字面查找子串。例如 `50%_off!` 中的 `%`、`_` 和 `!` 都匹配字符本身。大小写规则取决于数据库和列的排序规则。

| 方法                        | 签名                                                                        | 说明                                                              |
| --------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `register`                  | `(input) => Promise<HaiResult<RegisterResult>>`                             | 在同一事务中创建账号并分配默认角色                                 |
| `createUser`                | `(input, { roleIds? }?) => Promise<HaiResult<RegisterResult>>`               | 管理端创建账号并分配角色                                           |
| `inviteUser`                | `(input, { roleIds? }?) => Promise<HaiResult<RegisterResult>>`               | 管理端创建账号和角色，提交后发送单次设密邀请                       |
| `getUser`                   | `(id, options?) => Promise<HaiResult<User \| null>>`                        | 获取用户（可选 include: ['roles']）                               |
| `getCurrentUser`            | `(token) => Promise<HaiResult<User>>`                                       | 通过令牌获取当前用户                                              |
| `updateCurrentUser`         | `(token, data: UpdateCurrentUserInput) => Promise<HaiResult<User>>`         | 当前用户修改个人资料（白名单字段）                                |
| `getUsers`                  | `(ids, options?) => Promise<HaiResult<User[]>>`                             | 批量公开用户，上限 1000；去重输入顺序、缺失省略、可 include roles |
| `listUsers`                 | `(options?: ListUsersOptions) => Promise<HaiResult<PaginatedResult<User>>>` | 用户列表（搜索、角色与认证来源筛选、白名单排序、分页）        |
| `updateUser`                | `(id, data) => Promise<HaiResult<User>>`                                    | 更新用户信息                                                      |
| `updateUserWithRoles`       | `(id, { profile?, roleIds?, resetPassword? }) => Promise<HaiResult<User>>`                  | 同一事务提交账号、角色和可选的新密码。省略 roleIds 保留角色，[] 清空 |
| `deleteUser`                | `(id) => Promise<HaiResult<void>>`                                          | 删除用户（自动清除会话）                                          |
| `changePassword`            | `(id, old, new) => Promise<HaiResult<void>>`                                | 修改密码（自动清除会话）                                          |
| `changeCurrentUserPassword` | `(token, old, new) => Promise<HaiResult<void>>`                             | 当前用户修改密码（通过令牌识别）                                  |
| `requestPasswordReset`      | `(email) => Promise<HaiResult<void>>`                                       | 请求密码重置（防枚举）                                            |
| `confirmPasswordReset`      | `(token, newPassword) => Promise<HaiResult<void>>`                          | 确认密码重置（自动清除会话）                                      |
| `adminResetPassword`        | `(userId, newPassword) => Promise<HaiResult<void>>`                         | 管理员直接重置密码                                                |
| `validatePassword`          | `(password) => HaiResult<void>`                                             | 验证密码强度（**同步方法**）                                      |

`iam.user.listUsers({ authSource: 'ldap', include: ['authSource'] })` 先按绑定、角色和状态筛选，再分页。`authSource` 可选 `ldap`、`oauth2` 或 `local`，其中 `local` 表示无外部绑定。成功后从 `data.items` 各行读取 `authSources`，同一类型只出现一次。

管理员先校验目标角色的分配权限，再向 `createUser` 或 `inviteUser` 的第二个参数传入完整角色 ID 集合。省略时用 `rbac.defaultRole`，`[]` 表示不分配角色。角色写入失败时账号一并回滚。邀请投递结果未知时保留已提交的账号和角色。

### RBAC 授权 — `iam.authz`

启用 `seedDefaultData` 时，初始化会批量检查内置角色的默认授权。已有授权跳过写入和会话同步，缺少的关联会在启动时补齐。

| 方法                        | 签名                                                                                    | 说明                                                         |
| --------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `checkPermission`           | `(userId, permission) => Promise<HaiResult<boolean>>`                                   | 检查权限（超管自动通过，支持通配符）                         |
| `getUserAuthorization`      | `(userId) => Promise<HaiResult<{roles: string[], permissions: string[]}>>`              | 与账号状态共用一条缓存，返回当前角色和权限码。缓存缺失或存在未确认写入时查数据库 |
| `getUserPermissions`        | `(userId) => Promise<HaiResult<Permission[]>>`                                          | 获取用户权限列表（通过角色聚合去重）                         |
| `getUserRoles`              | `(userId) => Promise<HaiResult<Role[]>>`                                                | 获取用户角色列表                                             |
| `getUserRolesForMany`       | `(userIds) => Promise<HaiResult<Map<string, Role[]>>>`                                  | 批量获取多用户角色（避免 N+1）                               |
| `assignRole`                | `(userId, roleId, tx?) => Promise<HaiResult<void>>`                                     | 分配角色给用户                                               |
| `removeRole`                | `(userId, roleId, tx?) => Promise<HaiResult<void>>`                                     | 移除用户角色                                                 |
| `syncRoles`                 | `(userId, roleIds, tx?) => Promise<HaiResult<void>>`                                    | 同步用户角色（替换为目标列表）                               |
| `createRole`                | `({ code, name, description? }, tx?) => Promise<HaiResult<Role>>`                       | 创建角色                                                     |
| `getRole`                   | `(roleId) => Promise<HaiResult<Role \| null>>`                                          | 获取角色                                                     |
| `getRoleByCode`             | `(code) => Promise<HaiResult<Role \| null>>`                                            | 根据代码获取角色                                             |
| `getAllRoles`               | `(options?) => Promise<HaiResult<PaginatedResult<Role>>>`                               | 获取所有角色（分页）                                         |
| `updateRole`                | `(roleId, data, tx?) => Promise<HaiResult<Role>>`                                       | 更新角色                                                     |
| `deleteRole`                | `(roleId, tx?) => Promise<HaiResult<void>>`                                             | 删除角色（级联清理关联 + 会话同步）                          |
| `createPermission`          | `({ code, name, type?, resource?, action? }, tx?) => Promise<HaiResult<Permission>>`    | 创建权限                                                     |
| `getPermission`             | `(permissionId) => Promise<HaiResult<Permission \| null>>`                              | 获取权限                                                     |
| `getPermissionByCode`       | `(code) => Promise<HaiResult<Permission \| null>>`                                      | 根据代码获取权限                                             |
| `getAllPermissions`         | `(options?: PermissionQueryOptions) => Promise<HaiResult<PaginatedResult<Permission>>>` | 获取所有权限（分页 + 类型/关键字筛选）                       |
| `deletePermission`          | `(permissionId, tx?) => Promise<HaiResult<void>>`                                       | 删除权限（级联清理关联 + 会话同步）                          |
| `assignPermissionToRole`    | `(roleId, permId, tx?) => Promise<HaiResult<void>>`                                     | 分配权限给角色                                               |
| `removePermissionFromRole`  | `(roleId, permId, tx?) => Promise<HaiResult<void>>`                                     | 移除角色权限                                                 |
| `getRolePermissions`        | `(roleId) => Promise<HaiResult<Permission[]>>`                                          | 获取角色的权限列表                                           |
| `getRolePermissionsForMany` | `(roleIds) => Promise<HaiResult<Map<string, Permission[]>>>`                            | 批量获取多角色权限（避免 N+1）                               |

**通配符规则**：`admin:*` 匹配 `admin:read`、`admin:write` 等。超管角色自动拥有所有权限。

### API Key 管理 — `iam.apiKey`

先在初始化配置中启用 API Key。它是用户的受限凭据，不能独立授予用户未拥有的权限：**有效权限 = 当前主体权限 ∩ scopes**。scopes 是与权限 code 相同的字符串，不是角色名、菜单名称或资源 ID；不会创建权限，也不会替代租户/记录归属校验。

```yaml
# config/_iam.yml
login:
  apikey: true
apikey:
  maxKeysPerUser: 10
  defaultExpirationDays: 30
```

并发签发遵守单账号 `maxKeysPerUser`。达到上限时返回 `INVALID_ARGUMENT`，账号不存在时返回 `USER_NOT_FOUND`。

假设主体拥有 `record:read`、`record:write`、`user:read`，不同 scopes 的结果如下（主体授权改变后重新计算）：

| scopes                         | 有效权限                      | roles        |
| ------------------------------ | ----------------------------- | ------------ |
| 未传或 `[]`                    | 无操作权限，仅可识别身份      | `[]`         |
| `['record:read']`              | `record:read`                 | `[]`         |
| `['record:*']`                 | `record:read`、`record:write` | `[]`         |
| `['record:read', 'user:read']` | 两个指定权限                  | `[]`         |
| `['missing:read']`             | 主体未拥有，因此无权限        | `[]`         |
| `['*']`                        | 主体当前拥有的全部权限        | 保留主体角色 |

`record:*` 匹配冒号后的全部层级，不支持任意正则或 `record:r*` 等中间通配符。主体仅拥有 `record:read` 时，`['record:*']` 仍只得到读取权限；主体持有通配符时，交集保留较窄范围。受限 Key 没有角色入口，使用 permission 守卫；显式 `*` 是宽授权，按实际需要选择。

以下为创建 → Key 登录 → Bearer 会话验证与操作授权 → 列表 → 撤销的服务端示例。先检查所有 HaiResult；每个管理入口还要校验本人归属或管理员权限，IAM 不知道业务的调用者身份。

```ts
import { HaiCommonError, core } from '@h-ai/core'
import { iam } from '@h-ai/iam'

async function createReadKey(userId: string) {
  // 调用前校验管理权限或本人归属；scopes 使用权限 code。
  // 为指定 userId 签发 30 天有效的 record:read 密钥。成功 data 含 Key 资料及只返回一次的 rawKey。
  const created = await iam.apiKey.createApiKey(userId, {
    name: 'Read client',
    expirationDays: 30,
    scopes: ['record:read'],
  })
  if (!created.success)
    return created
  // rawKey 仅本次返回；通过安全渠道展示一次，不写日志。
  return created
}

async function apiKeyLogin(rawKey: string) {
  // 通常由客户端取得 Key 后调用；服务器内部验证并绑定 Key。
  // 把原始 API Key 交给服务端换取 AuthResult，会话权限按 Key 的 scope 限制。失效 Key 返回失败结果。
  return iam.auth.loginWithApiKey({ key: rawKey })
}

async function requireRecordRead(accessToken: string, deniedMessage: string) {
  // deniedMessage 由应用 i18n 提供；先读取当前且已收敛 scope 的会话。
  // 验证客户端提交的 accessToken。成功 data 是当前会话，含权限和 userId。过期或撤销时失败。
  const verified = await iam.auth.verifyToken(accessToken)
  if (!verified.success)
    return verified
  const allowed = verified.data.permissions.some(code =>
    code === '*' || code === 'record:read'
    || (code.endsWith(':*') && 'record:read'.startsWith(code.slice(0, -1))),
  )
  if (!allowed)
    // 用领域拒绝码和应用提供的本地化消息构造失败结果。
    return core.err(HaiCommonError.FORBIDDEN, deniedMessage)
  // 这里只确认操作权限；业务层还须检查具体记录的数据归属。
  // 返回成功的 HaiResult，data.userId 取自已验证且具备权限的会话。
  return core.ok({ userId: verified.data.userId })
}

async function listMyKeys(userId: string) {
  // 读取指定用户启用且匹配 Read 的 Key，取第一页 20 条。成功 data 是分页元数据和 Key 摘要。
  return iam.apiKey.listApiKeys(userId, {
    page: 1,
    pageSize: 20,
    search: 'Read',
    enabled: true,
  })
}

async function revokeKey(keyId: string) {
  // 调用前校验本人归属或管理权限。
  // 撤销已通过归属检查的 keyId。成功 data 为 undefined，该 Key 不能再登录。
  return iam.apiKey.revokeApiKey(keyId)
}
```

签发时保存 `rawKey` 用于程序认证。`apiKey.id` 用于管理，`keyPrefix` 用于显示和检索。`verifyApiKey(rawKey)` 校验 Key 和所属账户，返回 Key 元数据及 `permissions`，有效权限取当前主体授权和 Key scopes 的交集。报表服务用 `permissions` 检查 `orders:read`，再按可信 `userId` 限定数据归属。验证程序凭据无需建立会话。

Key 登录会话绑定 Key ID。刷新使用普通 `iam.session.refresh`，不会丢失该绑定或扩大 scopes。撤销成功后，已有 accessToken 的 get/verify 以及 refreshToken 的 refresh 都会失败；过期、禁用及必要状态读取失败同样拒绝。角色撤权由 `iam.auth.verifyToken` 读取当前授权生效。改 scope 使用创建新 Key 后撤销旧 Key，当前 API 不提供 scope 更新操作。

`expirationDays: 0` 表示不设过期时间，省略时使用 `apikey.defaultExpirationDays`；需要限时访问时显式设置。明文 Key 和 Token 不进入 URL、日志、公开配置或普通 localStorage。

| 方法           | 签名                                                                               | 说明                                 |
| -------------- | ---------------------------------------------------------------------------------- | ------------------------------------ |
| `createApiKey` | `(userId, options: CreateApiKeyOptions) => Promise<HaiResult<CreateApiKeyResult>>` | 创建 API Key（明文密钥仅返回一次）   |
| `listApiKeys`  | `(userId, options?) => Promise<HaiResult<PaginatedResult<ApiKey>>>`                | 分页列出用户的 API Key               |
| `getApiKey`    | `(keyId) => Promise<HaiResult<ApiKey \| null>>`                                    | 获取 API Key 详情                    |
| `revokeApiKey` | `(keyId) => Promise<HaiResult<void>>`                                              | 吊销/删除 API Key                    |
| `verifyApiKey` | `(rawKey) => Promise<HaiResult<VerifiedApiKey>>`                                  | 验证 API Key 和账户，返回 Key 元数据和有效权限 |

## HTTP API 契约

通过 Kit 登录的页面在服务端使用 `kit.auth.logout(cookies, locals.accessToken)` 撤销会话并清理当前配置的 Cookie。检查返回值的 `success`，失败时给出重试或重新登录入口。验收时重新访问受限页面，确认旧身份无法继续进入。

IAM HTTP API 由 `@h-ai/api-contract` 的 `apiContract.iam` 定义，通过 `@h-ai/serv` 的 `serv.createIamProcedures` 绑定到本模块。

```typescript
import { apiClient } from '@h-ai/api-client'

// 按用户提交的用户名和密码调用登录接口。成功 data 是 AuthResult，认证失败查看 error。
const result = await apiClient.iam.auth.login({ identifier: username, password })
```

## 错误码 — `HaiIamError`

| 错误码                                  | code          | 说明             |
| --------------------------------------- | ------------- | ---------------- |
| `HaiIamError.AUTH_FAILED`               | `hai:iam:001` | 认证失败         |
| `HaiIamError.INVALID_CREDENTIALS`       | `hai:iam:002` | 凭证无效         |
| `HaiIamError.USER_NOT_FOUND`            | `hai:iam:003` | 用户不存在       |
| `HaiIamError.ACCOUNT_UNAVAILABLE`             | `hai:iam:004` | 账号状态或有效期不允许访问       |
| `HaiIamError.USER_LOCKED`               | `hai:iam:005` | 用户已锁定       |
| `HaiIamError.USER_ALREADY_EXISTS`       | `hai:iam:006` | 用户已存在       |
| `HaiIamError.PASSWORD_EXPIRED`          | `hai:iam:007` | 密码已过期       |
| `HaiIamError.PASSWORD_POLICY_VIOLATION` | `hai:iam:008` | 密码不符合策略   |
| `HaiIamError.PASSWORD_REUSE_NOT_ALLOWED` | `hai:iam:034` | 新旧密码相同     |
| `HaiIamError.OTP_INVALID`               | `hai:iam:009` | 验证码无效       |
| `HaiIamError.NOT_INITIALIZED`           | `hai:iam:010` | 未初始化         |
| `HaiIamError.OTP_RESEND_TOO_FAST`       | `hai:iam:011` | 发送过于频繁     |
| `HaiIamError.LOGIN_DISABLED`            | `hai:iam:012` | 登录方式已禁用   |
| `HaiIamError.REGISTER_DISABLED`         | `hai:iam:013` | 注册已禁用       |
| `HaiIamError.STRATEGY_NOT_SUPPORTED`    | `hai:iam:014` | 认证策略不支持   |
| `HaiIamError.APIKEY_INVALID`            | `hai:iam:015` | API Key 无效     |
| `HaiIamError.APIKEY_EXPIRED`            | `hai:iam:016` | API Key 已过期   |
| `HaiIamError.APIKEY_DISABLED`           | `hai:iam:017` | API Key 已禁用   |
| `HaiIamError.APIKEY_NOT_FOUND`          | `hai:iam:018` | API Key 不存在   |
| `HaiIamError.RESET_TOKEN_INVALID`       | `hai:iam:019` | 重置令牌无效     |
| `HaiIamError.RESET_TOKEN_EXPIRED`       | `hai:iam:020` | 重置令牌已过期   |
| `HaiIamError.RESET_TOKEN_MAX_ATTEMPTS`  | `hai:iam:021` | 重置验证次数超限 |
| `HaiIamError.OTP_EXPIRED`               | `hai:iam:022` | 验证码已过期     |
| `HaiIamError.SESSION_NOT_FOUND`         | `hai:iam:101` | 会话不存在       |
| `HaiIamError.SESSION_EXPIRED`           | `hai:iam:102` | 会话已过期       |
| `HaiIamError.SESSION_INVALID`           | `hai:iam:103` | 会话无效         |
| `HaiIamError.SESSION_CREATE_FAILED`     | `hai:iam:104` | 会话创建失败     |
| `HaiIamError.TOKEN_EXPIRED`             | `hai:iam:105` | 令牌已过期       |
| `HaiIamError.TOKEN_INVALID`             | `hai:iam:106` | 令牌无效         |
| `HaiIamError.TOKEN_REFRESH_FAILED`      | `hai:iam:107` | 令牌刷新失败     |
| `HaiIamError.PERMISSION_DENIED`         | `hai:iam:201` | 权限不足         |
| `HaiIamError.ROLE_NOT_FOUND`            | `hai:iam:202` | 角色不存在       |
| `HaiIamError.PERMISSION_NOT_FOUND`      | `hai:iam:203` | 权限不存在       |
| `HaiIamError.ROLE_ALREADY_EXISTS`       | `hai:iam:204` | 角色已存在       |
| `HaiIamError.PERMISSION_ALREADY_EXISTS` | `hai:iam:205` | 权限已存在       |
| `HaiIamError.LDAP_CONNECTION_FAILED`    | `hai:iam:301` | LDAP 连接失败    |
| `HaiIamError.LDAP_BIND_FAILED`          | `hai:iam:302` | LDAP 绑定失败    |
| `HaiIamError.LDAP_SEARCH_FAILED`        | `hai:iam:303` | LDAP 搜索失败    |
| `HaiIamError.REPOSITORY_ERROR`          | `hai:iam:401` | 存储层操作错误   |
| `HaiIamError.NOT_FOUND`                 | `hai:iam:402` | 资源不存在       |
| `HaiIamError.CONFLICT`                  | `hai:iam:403` | 资源冲突         |
| `HaiIamError.FORBIDDEN`                 | `hai:iam:501` | 禁止访问         |
| `HaiIamError.INVALID_ARGUMENT`          | `hai:iam:502` | 参数无效         |
| `HaiIamError.CONFIG_ERROR`              | `hai:iam:901` | 配置错误         |
| `HaiIamError.INTERNAL_ERROR`            | `hai:iam:999` | 内部错误         |

## 常见模式

### 与 kit 集成（hooks.server.ts）

```typescript
import { iam } from '@h-ai/iam'
import { kit } from '@h-ai/kit'

// 应用启动时已成功初始化 IAM。
// 用下方公开路径、保护路径和认证回调构造 SvelteKit 请求钩子。
export const handle = kit.createHandle({
  auth: {
    iam,
    loginUrl: '/auth/login',
    protectedPaths: ['/admin/*', '/api/*'],
    publicPaths: ['/api/auth/*', '/api/public/*'],
  },
})
```

### 客户端认证流程

```typescript
// 登录 → 保存 Token
// 按用户提交的用户名和密码调用登录接口。成功 data 是 AuthResult，认证失败查看 error。
const login = await apiClient.iam.auth.login({ identifier: username, password })
if (login.success) {
  // 持久化登录返回的 token 对并切换会话版本。返回 Promise<void>，存储异常时拒绝。
  await apiClient.auth.setTokens(login.data.tokens)
}

// 获取当前用户
// 无参查询当前会话对应的用户和权限，成功 data 含用户字段及角色、权限。
const me = await apiClient.iam.auth.currentUser()
if (me.success) {
  // 返回 User + 服务端当前会话的 roles/permissions。
  // 身份资料与访问范围可在状态层拆开，但不要持久化权限快照。
  const { roles, permissions, ...user } = me.data
}

// Token 过期时，api-client 自动调用 refreshPath 刷新
// 刷新失败时，清除 Token 并跳转登录页

// 登出：本地清理与服务端撤销确认分别处理，调用方继续检查返回结果。
async function signOut() {
  // 用当前认证状态请求服务端撤销会话，成功无业务数据，失败供调用方核对。
  const result = await apiClient.iam.auth.logout({})
  // 无参清除本地 token 和旧刷新状态。返回 Promise<void>，存储异常时拒绝。
  await apiClient.auth.clear()
  return result
}
```

### 自动会话失效

以下操作自动清除受影响用户的所有活跃会话：

- `deleteUser` / `updateUser({ accountStatus: 'dormant' })` / `changePassword` / `confirmPasswordReset`
- `assignRole` / `removeRole` / `deleteRole` 会同步更新活跃会话中的角色列表

## 配置驱动认证页面

### 配置 Markdown 协议

通过 `agreements.userAgreementMarkdown` 和 `agreements.privacyPolicyMarkdown` 指定协议正文。YAML 的 `|` 保留换行。服务端白名单投影这些字段及 HTTP(S) 协议链接，供认证组件使用。

```yaml
agreements:
  showOnRegister: true
  showOnLogin: false
  userAgreementMarkdown: |
    # 用户协议

    **账户使用条款**

    - 请妥善保管账户凭据。
  privacyPolicyMarkdown: |
    # 隐私政策

    注册资料用于账户管理，会话信息用于身份认证。
  # 可选 URL；同主题同时配置 Markdown 和 URL 时，弹窗优先显示 Markdown。
  # userAgreementUrl: https://example.com/terms
  # privacyPolicyUrl: https://example.com/privacy
```

服务端通过 `await iam.getPublicConfig()` 提供包含数据库规则的白名单配置，先检查 `success`；失败不提供伪完整策略，同步 `iam.publicConfig` 只含文件快照，或通过客户端的 `client.iam.auth.publicConfig()` 标准 HTTP contract 获取。只展示已开启且具备依赖的登录方式；LDAP 为可选集成，见上方配置与安装说明。

| 配置                                                                                 | 用途                                                  |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `login.password / otp`、`externalProviders` | 本地方式由开关控制，外部方式由已启用的提供方决定 |
| `otp.email / sms`                                                                    | 独立启用邮件、短信                                    |
| `register.enabled / defaultAccountStatus`                                                  | 自助注册及新账户状态                                  |
| `passwordReset.enabled / mode / resetUrl`                                            | 启用重置、选择 email/phone 渠道、配置重置页面绝对地址 |
| `agreements.showOnRegister / showOnLogin`                                            | 注册/登录协议弹窗显示；链接只接受 HTTP(S)             |
| `ui.variant / title / subtitle / brandTitle / brandText / logoUrl / illustrationUrl` | 卡片/分栏布局、标题、品牌、Logo 和配图                |

选择 Reach 时，在 reldb/cache/Reach 初始化成功后使用 `iam.init({ ...settings, reach })` 自动接入 Reach 的 `otp_email`、`otp_sms`、`password_reset`、`password_reset_sms` 模板。模板绑定对应邮件/短信 Provider；显式发送回调可覆盖默认行为。Console Provider 只记录元数据，实际收信需配置 SMTP、短信或 HTTP 通知服务。发送失败返回错误，不会伪报已发送。

SvelteKit 使用 `kit.auth.createApi(iam)` 导出标准 handler，匿名端点白名单使用 `kit.auth.publicPaths`。客户端通过 `kit.client.createAuthActions()` 连接 Cookie 端点；独立 HTTP 客户端通过 `apiClient.createAuthActions(client)` 连接 IAM contract 并自动保存 Token 到已配置安全存储。将配置及动作直接传入 `AuthPanel`，完成登录、注册、找回及重置；单独使用 `LoginForm` 可传 `methods`、`onsendotp`、`resendInterval`，密码表单可传完整 `passwordPolicy`。

界面用 `@h-ai/ui/i18n` 的 `ui.authErrorMessage(error)` 显示登录错误。账号不存在、口令错误和账号停用共用提示。创建账号时传入 IAM 公开配置的 `password` 作为 `passwordPolicy`，将规则和具体错误显示在字段旁。

管理员使用 `iam.user.createUser()` 建用户，调用端必须校验管理员权限；关闭自助注册不影响管理端。注册与密码登录开关独立，`registerAndLogin` 在注册完成后创建会话；默认休眠账号不会创建会话；`defaultAccountStatus` 默认 active，可设为 dormant 等待管理员激活。

### 分布式安全与边界

所有节点共享同一数据库和 Redis；Memory 仅用于单进程测试。OTP 的验证码、尝试次数和冷却期保存在同一身份 key，通过 CAS 发布和消费；冲突拒绝旧代，消费/耗尽保留冷却期。密码重置的摘要、有效期、尝试次数和 resetVersion 保存在用户数据库行，策略失败计次，最终一条条件 SQL 同时改密、消费令牌并推进 credentialVersion；新令牌、后续尝试、停用或到期都会阻止迟到提交。发送重置请求只推进 resetVersion，不撤销现有会话；成功改密才推进 credentialVersion。认证策略保存已验证的凭据代际，建立会话/认证/刷新均校验共享代际缓存或安全回源的当前状态；缓存批量清理失败也不能使旧会话有效。通知只在成功发布后调用，第三参数为 { expiresAt, idempotencyKey }，应用及 Reach Provider 必须用该稳定键持久化去重。异常/超时可能已送达，返回结果未知，不自动重发或回滚已发布凭据；没有接收端幂等保障时不能承诺外部副作用恰好一次。

可选字段（如 `externalProviders`）若尚未写入 YAML，请先声明该字段，或通过 `HAI_IAM` 的 JSON 值整体覆盖模块配置；已有字段支持 `HAI_IAM_LOGIN_OTP` 等环境变量覆盖。

标准 HTTP 入口：`GET /auth/config`、`POST /auth/login/ldap`、`POST /auth/login/oauth2/start`、`POST /auth/login/oauth2/callback`、`POST /auth/login/bind`、`POST /auth/password-reset/request`、`POST /auth/password-reset/confirm`；验证码继续使用 `/auth/otp/send` 与 `/auth/login/otp`。安全错误：`SECURITY_BUSY (hai:iam:023)`、`PASSWORD_RESET_DISABLED (hai:iam:024)`。

密码与 API Key 的 SM3 计算共用 Crypto 的后台线程池，已保存的哈希可继续使用。等待队列满时返回 `SECURITY_BUSY`（HTTP 429），登录不累计密码错误次数。

## 相关 Skills

- [模块初始化顺序及失败清理](../hai-app-create/reference.md#初始化顺序)（db → cache → iam）
- `hai-kit`：SvelteKit 集成（Bearer Token + 契约处理）
- `hai-api-client`：客户端契约调用
- `hai-reldb`：底层数据存储
- `hai-cache`：会话、OTP 状态和一次性票据
- `hai-crypto`：密码哈希（内部依赖）
- `hai-ui`：IAM 场景组件（LoginForm/RegisterForm 等）

会话与 refresh 消费记录统一保存在 `hai:iam:sessions:{SHA256(userId)}` 版本化文档。会话记录保存首次签发时间和终端分组，刷新时保留两者。登录省略终端时写入 `web`。Bearer token 携带不可作为凭据的分区提示和 256 位随机值；客户端必须视为不透明字符串。`Session.version` 用于轮换提交校验。Memory 仅用于单进程测试，生产所有节点共享 Redis（含 Cluster）。并发冲突从最新文档重试，耗尽返回 CONFLICT；旧 refresh 不会产生第二个后继。若响应丢失后结果不明，调用方按失败关闭并重新登录，不假定旧凭据仍有效；全部会话仍受同一用户状态索引管理。

`iam.session.update(token, patch, expectedVersion)` 必须传入读取到的 Session.version。旧版本返回 CONFLICT，已撤销 token 返回 SESSION_NOT_FOUND；不会将旧内容重新写回或覆盖新会话。仅滑动时间戳更新不改变内容版本，允许正常并行请求。批量权限更新绑定首次读取的 token/版本集合，不将迟到数据应用到后续登录；遇到较新内容版本失败，调用方重新查询授权后再提交。

`create({ maxAge })` 可覆盖配置默认时长（正安全整数秒），该值持久化为 `Session.maxAge`；签发和刷新返回的 `expiresIn` 均使用它。滑动续期按该时长延长 access，返回已成功提交的 `lastActiveAt/expiresAt`；迟到请求只延长时间，不缩短较新续期。显式 `update` 的有效日期补丁完整生效并产生新内容版本。客户端根据本次返回的 `expiresIn` 安排刷新，不能硬编码配置默认值。

Access 与 refresh 各自到期。验票发现 access 过期时，仍可用有效 refresh 轮换。`session.idleTimeout` 和 `absoluteTimeout` 以秒配置，`0` 关闭。启用后两张令牌都受限，刷新保留首次登录时间。成功的 access 认证算活动，后台自动 refresh 仅换票。`maxSessions: 0` 表示不限，否则在用户分区原子限制会话数。单设备可以替换旧会话，也可以用 `singleDeviceMode: 'reject'` 拒绝新登录。主动删除会话、logoutAll 和单设备替换会撤销对应 refresh，`revokeRefresh` 保留仍有效的 access。

滑动开启且闲置期限为 `0` 时，`session.touchMinInterval` 默认按 5 秒合并续期写入，窗口最多为本会话 `maxAge` 的十分之一。返回已提交的活动与到期时间。设为 `0` 恢复逐次推进，启用闲置期限时精确记录活动。

生产首次部署在启动 IAM 前，用包内 `dist/read-cache-maintenance.js --cache <私有 Cache JSON>` 预检。恢复滞留登记时先停相关写入并在数据库主库核实事务都已结束，再执行 `--apply --expect-epoch <预检代次> --writers-drained`。首次预检的代次为 `missing`。核对回执的新代次及 `writers: 0` 后开放写入。确认结束的登记按 ID 重试清理，结果未知时鉴权回源。

账号生命周期使用必填 `accountStatus`（active/dormant/closed）。列表过滤和排序使用同名字段，注册 `defaultAccountStatus` 默认为 `active`，也可设置为 `dormant`。账号默认 `permanent/active`；管理端可配置 `temporary` 与 `accountExpiresAt`，或设 `accountStatus` 为 `dormant/closed`。状态/有效期变化推进持久凭据代际，重新激活不恢复旧会话。`accounts.dormantAfterDays: 0` 关闭自动休眠；启用后按 `scanIntervalSeconds` 扫描最后成功登录/创建时间，也可从可信后台调用 `iam.user.scanInactiveAccounts()`。公开注册不能接受管理字段；`closed` 保留记录，个人数据注销由项目处理。

`password.minCharacterClasses` 支持任意 N 类字符；创建/改密/重置共用服务端强度校验。`expirationDays: 0` 关闭期限；`preventSamePassword` 可独立启用，期限或首次强改时也拒绝旧密码。`requireInitialChange` 只约束管理端初始/重置密码，关闭后不受历史标记约束。首次/过期用户用 `iam.user.renewPassword({identifier,password,newPassword})` 完成原密码验证与换密后重新登录，不能先授予普通会话。AuthPanel 与标准 Kit/Serv 端点提供该流程。

`security.lockoutEnabled` 可关闭失败锁定；`failureWindow` 为首次失败起的固定窗口秒数（默认86400），并用 `maxLoginAttempts/lockoutDuration` 配置阈值/锁定时间。共享 Redis 原子计次，读写失败时拒绝受策略保护的鉴别。生产使用可靠持久化与 `noeviction`。`initialCredentials.enabled` 开启 `iam.user.inviteUser()`，只发送现有 passwordReset 短期单次设密邀请，随机初始秘密不外发；需要重置通知就绪。投递未知保留账号/已发布凭据并返回失败，先核对后恢复，不自动重发或删除账号。

`loginAccess.enabled` 配置 `allowIps/denyIps`（IP/CIDR，拒绝优先）、IANA `timezone` 和 `windows[{days,start,end}]`（周一1至周日7，HH:mm，含起不含止，跨午夜）。登录第二参 `AuthRequestContext` 必须来自可信宿主；不能使用任意转发头/JSON IP。地址规则启用但缺少可信地址时拒绝。`reauthentication.enabled/operations/ttlSeconds` 控制敏感操作证明；`reauthenticate` 验证原密码，`checkSensitiveOperation` 在原有权限/资源检查后原子消费短期单次票据，绑定用户/会话/操作。Serv 标准 IAM 写操作和 admin 守卫用 `x-hai-reauthentication`，Kit 业务用 `kit.guard.requireSensitive`；证明不提升权限且只短暂保存在内存。


会话仓库将缓存读取/提交失败返回为失败 HaiResult，不解释为会话不存在或过期，也不执行清理补偿。用户会话及索引共用一个文档，批量授权更新不再逐 token 调用 get/ttl 或维护第二份索引；只按已确认的绝对期限清理。故障恢复后可重新读取并重试更新/退出，logoutAll 仍覆盖原有全部记录。结构损坏同样失败关闭并保留原值，交由运维处理，禁止用空文档覆盖未知授权状态。

Session.credentialVersion 绑定创建时的数据库凭据代际；CreateSessionOptions.expectedCredentialVersion 仅供已验证策略传入，旧代拒绝。省略它的受信低层 create 仍读取真实、激活且未到期的本地用户并绑定当前代，不能伪造缺少数据库记录的身份。

`iam.auth.logout(accessToken)` 直接按完整不透明令牌在用户分区执行一次 CAS，原子撤销 access 与关联 refresh；access 已到期也不能跳过撤销。非法/不存在的令牌幂等成功，缓存读取或提交故障返回失败，恢复后可用同一令牌重试。HTTP 登出只允许撤销所持令牌，不以 userId 定位他人会话，也不要求该 access 仍通过认证。调用方必须检查 `success`；本地 Cookie/安全存储清理不代表服务端撤销已经确认，失败应显示提示。


### 页面离开会话

`session.endOnPageHide` 默认关闭。SvelteKit 服务端布局从已验证的 `locals.accessToken` 调用 `kit.auth.sessionFingerprint(token)`，只把指纹传给页面，再调用 `kit.client.createAuthActions().bindPageExit({ enabled, sessionFingerprint })`。使用 Bearer 的 typed client 调用 `bindPageExit({ enabled })`。宿主卸载时执行返回的清理函数。

POST `/auth/session/close` 沿用 CSRF 和传输加密。Kit 只在指纹匹配当前 Cookie 令牌时撤销会话，响应不清 Cookie。刷新或整页导航也会触发，BFCache 会跳过。浏览器离开时只能尽力提交，服务端需配置闲置或绝对期限。用户主动退出时调用常规 logout。
