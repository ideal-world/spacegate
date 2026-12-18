# spacegate-admin

## 简介

前后端分离工程，API 与 Web、移动端、桌面端共享接口类型和管理界面，可按实际业务调整。

## 核心功能清单

- API 服务、共享界面与按需生成的客户端。
- 用户管理、角色、审计和个人设置示例。
- 登录、主题、语言、新手引导和帮助中心。
- 合并管理后台 Dockerfile，以及可选 API/Web 独立镜像。

## 使用入门

### 工程结构

- `packages/spacegate-admin-contract`：前后端共享 API 契约、Zod Schema 与类型
- `packages/spacegate-admin-serv`：后端 API Service（通过 `@h-ai/serv` 暴露最小 HTTP App 抽象，不直接暴露 Hono）
- `packages/spacegate-admin-shared`：跨端共享 Shell、主题、语言切换、API client 与共享 messages
- `apps/spacegate-admin-web`：Web 前端
- `apps/spacegate-admin-app`：移动端 App/H5 前端
- `apps/spacegate-admin-desktop`：桌面端前端
- `apps/spacegate-admin-miniapp`：微信原生 TypeScript/WXML 小程序，共享 contract 类型、i18n 与独立 token 通道
- `deploy/`：合并后台评估栈、可选拆分栈、环境变量示例与切换说明

已启用前端：Web / App / Miniapp / Desktop

### SpaceGate 管理面迁移

本工程是既有 SpaceGate 管理面的新控制面：Hai service 负责 IAM、contract 和 typed procedures，
通过服务端上游适配器调用既有 Rust `admin-server` 与 AI Gateway；Rust 数据平面、插件 ABI、
文件/Kubernetes 配置和并发版本语义保持不变。本工程的合并镜像已接管 Rust 管理服务。
旧 Vue 工程不参与当前构建。

- API 前缀：主通道 `/api/v1`（SM2 transport）；小程序 `/api/miniapp/v1`（仅显式启用、HTTPS 反代）。
- 服务身份：`HAI_SPACEGATE_ADMINBASEURL` / `HAI_SPACEGATE_ADMINAK` / `HAI_SPACEGATE_ADMINSK`；
  AI Gateway：`HAI_SPACEGATE_AIGATEWAYBASEURL`。凭据只放服务端环境。
- 管理写操作要求 IAM `admin` 角色；LDAP 默认关闭，公开注册默认关闭。
- 独立启动、容器评估栈与反向代理：见 [deploy/README.md](./deploy/README.md)。

### 页面布局与路由

网关编辑页的“可观测性”只读展示各运行节点首次初始化后报告的 OTLP 配置及本地导出器状态，通过已有节点发现链路读取，不展示 `parameters.observability` 保存值。需要同时更新网关与 Admin；旧版节点、未加载当前网关或不可达时显示明确提示。当前仍由网关进程全局配置和 `SPACEGATE_OTEL_*` 环境变量控制，修改后需重启网关；导出器初始化成功不等于 Collector 连通或数据已入库。

Web/App/Desktop 共享 AppShell 的 header/footer。新增页面放 shared/src/lib/pages/**/*.svelte，由 HashRouter 自动发现并按需加载；菜单只维护入口。地址使用 #/页面路径，支持刷新、查询串与浏览器前进后退；API 权限仍由服务端校验。

### 插件管理交互

原生插件沿“目录 → 插件详情与实例列表 → 创建或编辑实例”操作。创建入口固定插件代码，普通插件创建 named 实例，单例插件使用 mono；实例表单只维护该插件的配置，保存后再由网关、路由、规则或后端引用。

Wasm 扩展页只维护插件中心定义，资源绑定生成的专属配置不进入该列表。“添加自定义插件”和编辑定义共用插件定义、默认配置、匹配规则、高级参数、OCI 认证、HTTP(S) 认证六个页签；具名 ID 创建后不变。每次保存根据默认配置和匹配规则统一重建运行时 `plugin_config`，同时保留已有未知字段。修改定义后同步绑定实例的模块来源，保留绑定自身的运行时配置；保存后应核验目标实例与实际请求，必要时在实例页重载。

插件卡片的“启用”将插件绑定到当前网关，首次创建网关专属实例并复制定义的默认配置，与网关编辑器采用相同模型。旧的直接引用和独立实例引用都显示为已启用；“停用”仅移除当前网关上该定义的全部关联，不删除实例。再次启用复用已有专属配置。新绑定使用包含网关、层级、资源名称和定义名称的 `bind-v2-*` ID；旧 ID 通过父资源实际引用继续编辑。新建网关生成独立绑定后锁定名称，先移除绑定才能改名。

绑定表单的“复制默认配置”是独立快照；以后修改定义默认值不会覆盖绑定配置，只有显式“重新复制默认配置”才更新当前草稿。路由内保存实例后仍须保存路由引用；放弃路由草稿保留已保存实例。网关卡片先保存实例、再保存网关引用，后者失败会弹窗说明，可刷新后重试并复用实例。定义排序优先级仅影响插件目录；绑定优先级控制该位置的插件执行顺序；路由匹配优先级决定请求选择哪条路由。

路由内保存插件实例后继续保留全部类型的实例索引，避免其他绑定被误报丢失。路由与插件编辑中的操作失败、校验错误和放弃修改均由当前编辑器的居中弹窗说明，底层页面不重复显示消息；无效配置也可确认放弃退出。路由错误注明规则、后端和字段，后端端口允许留空使用协议默认值。放弃路由草稿不会删除已经单独保存的插件实例。

### 默认管理功能

以下描述可运行示例的初始业务，可按实际需求调整或移除，并同步代码、数据、鉴权、界面、测试和文档。

默认启用 IAM、reldb、cache、audit、storage 和 crypto。初始管理员可以管理用户（新增、编辑、禁用、删除、角色分配、头像上传）、查看 admin/user 角色及人数、维护角色说明、分页筛选审计日志；初始普通用户进入个人资料、头像、语言、主题和密码设置。默认密码修改后全部会话失效，需要重新登录；角色模型、访问范围和会话策略由业务需求决定。

首次启动前，在未受 Git 跟踪的 `.env.local` 或运行环境中设置目标环境独有的 `HAI_ADMIN_DEFAULT_PASSWORD`，用 `admin` 与该密码登录。密码须满足 `_iam.yml` 策略。已有用户时不会重复创建管理员或重设密码。启动会确保 `admin` / `user` 两个角色存在，但只在空用户库创建 `admin` 账号；普通用户账号由管理员另行创建。

本地开发默认 `PUBLIC_API_BASE=http://127.0.0.1:3000`，Vite 使用同源代理；部署时改为实际公网 API Origin，Android 模拟器访问宿主机时使用 `http://10.0.2.2:3000`。不要将密钥放入任何 `PUBLIC_` 或 `VITE_` 变量。

服务端在运行时不生成传输密钥环。按 [部署说明](./deploy/README.md) 准备私有配置，通过 `HAI_CRYPTO_TRANSPORT_SERVERKEYRING` 注入；部署时向所有节点分发同一受管密钥环，配合共享 registry。私钥不进入公开配置、PUBLIC_/VITE_ 或日志。

客户端传输公钥默认有效 24 小时，可通过 `HAI_CRYPTO_TRANSPORT_CLIENTKEYTTLSECONDS` 配置。活跃读取按 TTL 的四分之一、最多五分钟的间隔滑动续期；失效公钥不会被重新激活，续期写库失败不阻断当前有效请求。共享客户端每 45 分钟在下一次请求前主动换钥；遇到传输层明文 400 时共享一次重新握手并最多重试一次，已加密的业务错误不重试。换钥保留在途请求所需密钥，取消当前请求不取消其他请求共享的握手，关闭客户端后不再发送等待中的业务请求。

所有业务 JSON 请求和响应默认通过 `@h-ai/crypto` transport 双向加密（含登录、刷新、头像上传）；前端统一使用共享 typed API client。Web 访问令牌仅存内存、刷新令牌由 HttpOnly Cookie 保存；受信原生端使用平台安全存储或内存。头像为随机路径只读图片资源，支持 PNG/JPEG/WebP，最大 512 KiB。健康检查和只读头像图片可直接访问。

应用显示名称、版本、环境、默认语言和日志设置来自后端 `config/_core.yml`，前端通过 `app.info` 获取安全元信息。源码模板开发默认仍为 SQLite、本地存储与内存缓存；本项目部署及本地 Hub 联调均显式注入现有 PostgreSQL、Redis 与 S3，不依赖模板默认值。生产启动也要求共享 Provider。传输必须在所有节点注入相同受管版本化密钥环与共享 registry，无需会话粘性；重启读取原 ring，轮换先分发新旧版本再切 activeKeyId。生产需显式配置允许的 CORS Origin。业务提交后的审计写入采用最大努力，失败记录结构化错误日志，保留已完成业务的原始结果。

### 原生排队限流控制台

Web、App、Desktop 的「AI 限流」页管理当前网关实际绑定的原生 `hai-quota` 插件。选择配置实例和运行实例后，可查看资源组的等待数、执行槽、Body 账本与最近请求，按池/阶段筛选或按任务 ID、请求 ID 字面部分匹配（不区分大小写，每批最多扫描 10 页，保留下一扫描页继续搜索），并提交取消、暂停与恢复操作。配置页通过已有插件编辑器保存，沿用配置版本保护；全局插件实例未绑定当前网关时不会出现在此页。Miniapp 当前仍使用旧队列页面，不支持此原生控制台。

### 通用插件 Schema 配置

其他原生插件不需要复制 `hai-quota` 编辑器。插件只需通过 Schema 提供字段类型、默认值、说明和可选的 `x-ui` 元数据：`order` 控制顺序，`section: "advanced"` 或 `advanced: true` 放入高级区，`hidden` 隐藏表单字段但保留 JSON，`readonly` 锁定表单编辑。编辑器显示默认值但只保存用户显式覆盖，JSON 模式仍保留未知字段。跨字段约束无法由 Schema 表达时，再通过插件扩展注册业务编辑器和校验。

配置变量的推荐形态是：Rust 默认值负责运行时回退，Schema `default` 负责页面提示，用户填写的值才进入插件 JSON。固定实现能力可以标记为只读或隐藏，不应伪装成可调参数。

`hai-quota` 在原插件编辑入口内使用专用表单：资源排队开关置顶，基础配置、资源池、有序规则与折叠高级配置分组展示。默认值由当前网关 Schema 提供，查看或切换编辑模式不会把默认值写入 JSON；只有用户覆盖的字段写入草稿，“恢复默认”仅移除对应覆盖，保留其他显式值和未知字段。新建资源池需明确容量，规则按首个完整匹配生效，引用中的池不能直接删除。

请求体存储需明确选择仅内存或 S3；内存模式同步大小上限、转存阈值与压力转存约束，S3 模式要求部署信息但不会写入凭据或自动配置存储生命周期。流式请求用并发/等待容量控制；可选 QPS 只控制请求启动速率。固定能力及尚未接入运行的参数不提供普通调节控件，原始 JSON 仍保留；保存仍需通过插件加载校验并核对实际实例状态。

高级配置中的“请求记录保留时间（秒）”对应 `spec.queue.management.request_retention_secs`，可省略，默认 `600`（10 分钟），接受 `1..=4294967295` 的整数秒。仅对已结束且正文清理完成或无需清理的请求记录设置过期时间；活跃、失联和待清理记录不会按此时间自动删除。修改并重载后用于后续发布的记录，已有 Redis 过期时间不会批量重写；恢复默认只移除显式配置。该项不改变资源池额度、请求等待时限、S3 对象清理策略或管理命令幂等回执的保留时间。

Admin 服务端在私有环境中配置运行实例白名单，例如：

```dotenv
HAI_SPACEGATE_NATIVEQUEUETARGETS='[{"id":"local-hai-hub","gateway":"hai-hub","runtimeGateway":"hai-hub-dev","baseUrl":"http://127.0.0.1:8888","tokenEnv":"HAI_QUEUE_ADMIN_TOKEN"}]'
```

`baseUrl` 指向网关 `config.json` 中 `api_port` 对应的原生管理端口，不能填旧 Wasm 队列服务或 Rust 配置管理服务的地址。`gateway` 是 Admin 配置键；如果网关配置中的 `gateway.name` 与配置键不同，必须填写 `runtimeGateway`，它用于 SpaceGate 的 Redis registry 查找。容器部署时使用 Admin 容器可访问的地址。同一网关有多个进程时配置多个唯一 `id`，分别核对加载状态；共享 Redis 的资源计数不可相加。

在 Admin 和网关进程环境中注入相同的 `HAI_QUEUE_ADMIN_TOKEN`，长度至少 32 字符；不要放入公开环境变量或插件 JSON。为绑定的插件设置 `queue.enabled=true`，并在 `queue.management` 中设置：

```json
{
  "enabled": true,
  "token_env": "HAI_QUEUE_ADMIN_TOKEN",
  "operator_id": "queue-console",
  "scopes": [{ "namespace": "your-queue-namespace" }]
}
```

`scopes.namespace` 必须等于插件的 `queue.namespace`。其余池、规则和 Body/S3 参数仍按插件 schema 配置。管理目标和 token 只在服务端使用；浏览器通过现有 IAM 管理员权限与加密 typed API 操作，不直接连接 Redis 或获取请求正文。环境变量变更后需重启相应进程；Compose 的 env_file 变更需重新创建容器。

「AI 限流 → 运行目标」显示连接目标的配置模式、实际来源、修订号、最后修改时间和操作者。默认 `HAI_SPACEGATE_NATIVEQUEUETARGETMODE=environment`，保持现有 `HAI_SPACEGATE_NATIVEQUEUETARGETS` 链路并且只读，不创建或查询目标配置表。

需要在页面维护连接目标时，在独立配置副本中设置：

```dotenv
HAI_SPACEGATE_NATIVEQUEUETARGETMODE=database
HAI_SPACEGATE_NATIVEQUEUETARGETALLOWLIST='[{"baseUrl":"http://spacegate:8888","tokenEnvs":["HAI_QUEUE_ADMIN_TOKEN"]}]'
```

可信清单由部署方维护，比较完整规范化基地址（协议、主机、端口和路径），并限定每个地址允许使用的 Secret 引用；代理拒绝 HTTP 重定向。页面只管理 Admin 连接，不创建插件、绑定网关、修改网关管理令牌或重载网关。目标 `gateway` 在保存前须确认为已有配置键；`runtimeGateway` 仍对应运行时 registry 名称。Secret 值只在代理发起请求时从服务端环境读取，不进入目标记录、响应或业务审计。

`database` 模式首次读取会通过已有 `reldb.ddl.createTable(..., IF NOT EXISTS)` 创建 `spacegate_admin_queue_targets` 表；数据库账号需要建表权限。表中没有记录时沿用环境目标，第一次管理员保存才建立覆盖。明确保存 `[]` 表示停用所有网关的目标，不再回退。数据库故障或记录损坏会阻止队列管理并明确报错，不伪装成未配置目标。旧环境目标保留原 ID、数量与地址校验边界；新数据库保存采用更严格的 ID 与 100 项上限。所有管理员共享此完整目标列表；保存使用修订号条件写入，首次创建由固定主键裁决，冲突时保留草稿并要求重新读取。队列发现与快照携带目标修订号，命令校验所见修订号，防止同一 ID 改地址后旧页面操作新实例；数据库覆盖生效后，缺少该修订字段的旧客户端命令会被拒绝，须使用更新后的控制台。一次多页搜索固定同一目标快照。业务提交后的审计复用现有最大努力策略，仅记录操作者、修订号、目标 ID 和网关范围。

切换验收应使用独立数据库和 mock 目标，确认首次回退、空覆盖、冲突、权限与目标可达性后，再按部署流程启用。现有 Hub 测试 Compose 和私有环境无需变更。回滚时将模式切回 `environment` 并按既有流程重启 Admin，立即恢复环境目标；无需删表、删记录或重启网关。恢复 `database` 后会再次使用原有覆盖。若可信清单收紧，已不符合清单的数据库目标停止代理，但管理员仍能在页面读取并移除这些目标。

保存配置后分别核对保存版本、目标实例的配置匹配结果与资源指纹。「匹配」只证明所选进程中存在匹配的活插件登记且共享 runtime 资源指纹一致，不代表所有副本、路由绑定均已完成重载。其他会话修改配置后，快照版本不一致时页面要求重新刷新；命令提交也会在服务端重新比较页面所见版本，避免旧页面操作新 namespace。相同 namespace 的资源参数修改可能与 Redis 持久策略冲突，导致新准入被拒绝；重启不会删除旧策略。应先排空旧请求，再按运维流程迁移 namespace 并初始化新 epoch。页面不会自动 bootstrap、清理 Redis 或执行故障恢复。

计数含义：queued 包含 preparing，executing 包含 granted/running；请求表的阶段投影不等同于租约计数。请求列表按最新优先分页；`queue.management.request_retention_secs` 控制所有阶段管理记录的保留期（默认600秒），活跃记录由心跳续期，终态或停止更新的记录到期删除，正文清理未完成也不阻止管理记录过期。网关每5秒有界巡检旧索引，兼容修复旧版本无TTL记录；正文/S3清理仍使用独立账本，不随管理记录删除。`created_at_ms` 是网关开始管理请求的Unix毫秒时间，旧记录缺失时显示未知；等待毫秒是已上报累计耗时。取消接受回执只表示命令已接收，最终状态需等 owner 上报；请求已到远端时取消不能保证撤销远端执行。管理不可达时保留最后快照并标记陈旧，未知账本显示为未知。

### 配置扩展

服务端 `packages/spacegate-admin-serv/config/` 始终保留 core、serv、db、cache、iam、storage、audit、reach、ai、vecdb、payment、scheduler、deploy 共 13 份 YAML。已用模块保留工作默认值，未启用模块整份注释，可选字段和替代 Provider 按块注释；根 `.env.example` 也保留未启用模块的凭据示例。Reach 默认为开发控制台通知，生产按 `_reach.yml` 注释替换为 SMTP、短信或 API Provider，并保持名称唯一。

Scheduler 已随 Node 后端启动：共用 Admin 的 PostgreSQL/MySQL，初始化后显式 `start()`；启动失败会阻止 HTTP 服务就绪，关闭时先排空调度任务再关闭业务模块与数据库。首次启动自动建立 `hai_scheduler_tasks`、`hai_scheduler_executions`、`hai_scheduler_logs`，无需手工建表。默认不注册业务任务，也不自动删除用户或审计历史；业务任务应由可信服务端代码通过 `scheduler.register()` 持久注册，重启后从数据库恢复，当前没有调度任务管理 API/页面。

`_scheduler.yml` 支持 `HAI_SCHEDULER_ENABLEDB=true`（只允许 true）、`HAI_SCHEDULER_TICKINTERVAL=1000`（毫秒，至少 100）、`HAI_SCHEDULER_LEASEMS=300000`（毫秒，1000–86400000）、`HAI_SCHEDULER_MAXLOGS=10000`、`HAI_SCHEDULER_RETENTIONDAYS=30`。后两项只在执行日志持久化后清理尝试日志，不删除执行 journal、去重历史或业务审计；节点 ID 默认自动生成，显式配置时每个实例必须独立。该调度器不处理网关 Rust 配额队列的 `recovery_required`。

自动生成的 `.env` 包含已启用模块的环境参数；YAML 显式引用相同变量并保留本地回退。编辑环境参数优先修改对应 `.env`；未启用模块仍保留注释。

扩展时先在服务端 workspace 安装需要的包，在 `src/server/runtime.ts` 按模块公开 Schema 校验配置、初始化并反序关闭，再接入 contract/procedure 和界面。整份注释文件先去掉一层外层注释，可选块继续按需开启；配置文件存在不代表业务功能已接入。`crypto.init()` 无配置参数，datapipe 为纯函数，不生成虚构 YAML。

环境变量只覆盖 YAML 已有路径，注释键须先启用，或用 `HAI_DB` / `HAI_CACHE` 等整体对象覆盖。camelCase 不拆词，例如 `connectTimeout` 对应 `HAI_CACHE_CONNECTTIMEOUT`。修改配置后重启服务；语言列表在各前端/shared 的 `project.inlang/settings.json` 中同步。`**/data/` 忽略任意层级的数据目录及 `.gitkeep`，运行数据不入 Git，运行时自动创建目录。

### 分环境配置

运行参数在 `.env.example` 中逐项说明用途、枚举和范围。`.env` 为公共基础，`.env.dev` / `.env.test` / `.env.prod` 为环境覆盖，均提交 Git；`.env.local` 为本机私有覆盖，不提交 Git。优先级为进程环境 > `.env.local` > 环境文件 > `.env`。YAML 显式引用 `HAI_<配置名>_<路径>` 并保留本地回退，camelCase 不拆词。完整命令、加载优先级和 Provider 切换见 [环境配置](.agents/skills/hai-app-create/development.md#环境配置)。

生产 `.env.prod` 按当前已启用模块选择共享 PostgreSQL（或 MySQL）、Redis、S3，默认使用 Compose 内部服务名 `db/cache/storage`。密码、S3 凭据只由私有环境注入；容器外运行覆盖内部连接地址。生产 Reach 必须注入真实 `HAI_REACH_PROVIDERS` JSON，公共空数组会拒绝启动。当前 `src/server/runtime.ts` 没有初始化 AI/vecdb，无需为管理后台额外部署 Qdrant；以后启用这些模块时再补齐依赖、初始化与凭据。

| 用途 | 命令 |
| --- | --- |
| 本地开发（默认 = serv + web） | `pnpm dev` |
| 按端启动（单独端口） | `pnpm dev:web` / `dev:serv` / `dev:app` / `dev:desktop` / `dev:full` |
| 测试模式 / 生产模式预览（全端） | `pnpm dev:test` / `dev:prod` |
| 类型检查（check 为别名） | `pnpm typecheck` |
| 检查 / 自动修复格式 | `pnpm lint` / `lint:fix` |
| 源码构建 / 镜像构建 | `pnpm build` / `pnpm build --target docker` |
| 单元测试 / 监听 / 浏览器验收 | `pnpm test` / `test:watch` / `test:e2e` |
| Node 服务按环境启动（构建后） | `pnpm start` / `start:test` / `start:prod` |

Vite 客户端使用 `preview` 预览静态产物，Node 服务使用 `start`；纯 contract/shared 库只提供适用的构建和质量命令。API workspace 的环境文件位于 `apps/<name>-service`，fullstack 位于工程根。

### 开发与构建

```bash
pnpm install
pnpm dev        # serv(:3000) + web(:4173)：日常功能开发与 Web 部署验证只需这一条
pnpm typecheck
pnpm build
pnpm test
pnpm test:e2e
pnpm build --target desktop --platform windows # Windows 主机；Linux/macOS 在对应主机构建
```

按端启动：`dev:web` 仅 4173、`dev:serv` 仅 3000、`dev:app` 仅 5175、`dev:desktop` 仅 5176、`dev:full` 四端全开。`dev:web` / `dev:app` / `dev:desktop` 不含后端，需要接口时另开终端跑 `pnpm dev:serv`（或直接用 `pnpm dev`）。

Tauri 需要目标系统的 Rust target、SDK 和打包工具。测试产生的临时工程、截图、报告、容器、镜像与进程应在 finally/teardown 中自动清理，失败也执行。

### 构建与部署

#### 合并管理后台与独立网关

Rust 管理服务位于 [`rust/admin-server`](./rust/admin-server)，Cargo workspace 位于本工程根目录；共享的 `spacegate-config`、`spacegate-plugin-wasm` 从父目录的网关 workspace 引用。

| 交付物 | 构建入口 | 职责 |
| --- | --- | --- |
| 独立网关镜像 | `../resource/docker/spacegate-k8s/Dockerfile` | 路由、转发、插件及运行时配置监听，可以不部署 Admin |
| 合并 Admin 镜像 | [`images/combined.Dockerfile`](./images/combined.Dockerfile) | 新 Web + Node API + Rust admin-server，对外端口 `9080` |
| 可选拆分 API / Web | `images/app.Dockerfile` / `images/web.Dockerfile` | 保留已有独立交付方式，Compose 示例为 `deploy/compose.split.yaml` |

```text
浏览器 → Nginx :9080 ── 页面 → 新 Web
                     └─ /api/v1/* → Node :3000 → Rust :9081 → 配置资源 / 网关运行时
```

Node 与 Rust 仅监听容器 loopback；公网入口不代理 Rust 管理路径。启动脚本配对 `HAI_SPACEGATE_ADMINSK` 与 Rust `SK`，使用 `HAI_RUST_JWT_KEY` 为 Rust 签发 JWT；Node 的上游地址固定为 `http://127.0.0.1:9081`。任一关键进程退出会结束整个容器，`SIGTERM` 清理三个子进程。

新镜像可以承接旧后台的 `9080` 入口，但首次切换还需要新 IAM 的数据配置、受管传输密钥环和 Rust 凭据。保留原 `CONFIG`、K8s ServiceAccount/RBAC 或文件配置卷；旧的 `/api/* → Rust` Nginx 挂载不能沿用。用户首次登录使用 `admin` 与 `HAI_ADMIN_DEFAULT_PASSWORD`，不再使用旧 Vue 的 ak/sk 登录页面。

#### 构建与离线交付

在 `spacegate-admin` 根目录执行，目标机器为 x86_64 时使用 `linux/amd64`，ARM64 使用 `linux/arm64`：

```sh
cd /path/to/spacegate/spacegate-admin
export VERSION="v$(date +%Y.%m.%d)-001"
export ADMIN_IMAGE="spacegate-admin:$VERSION"
docker build --platform linux/amd64 --progress=plain \
  --build-context spacegate_src=.. \
  -f images/combined.Dockerfile -t "$ADMIN_IMAGE" .
mkdir -p ../image-artifacts
docker save "$ADMIN_IMAGE" -o "../image-artifacts/spacegate-admin-${VERSION}.tar"
shasum -a 256 "../image-artifacts/spacegate-admin-${VERSION}.tar"
# 目标机：docker load -i spacegate-admin-<version>.tar
```

构建镜像只编译管理后台，不编译网关、HAI 插件或旧 Vue。首次需要固定版本的 Node/Rust 基础镜像、Cargo/npm 依赖和 SQLite 驱动；后续复用 BuildKit 层、Cargo target 和 pnpm store。需要可信 npm 镜像时传 `--build-arg NPM_REGISTRY=https://registry.npmmirror.com`；SQLite 制品下载源可用 `--build-arg SQLITE_PREBUILD_MIRROR=...`。私有 `.env*`、运行数据和依赖目录不进入构建上下文。

合并镜像的 SQLite 驱动在依赖层安装，应用源码修改不触发重新下载；首次或依赖更新时下载失败最多尝试 3 次，日志显示下载地址及缓存命中情况。持续失败会终止构建，不生成缺少原生驱动的镜像。回归检查：`python3 images/combined/tests/test-sqlite-prebuild.py`。

独立网关使用网关自己的构建入口；已有兼容网关镜像可直接使用，不要求重新编译。旧预编译产物也可用 `spacegate/resource/docker/spacegate-runtime/from-image.Dockerfile` 单独打包为纯网关镜像，需显式指定来源镜像及二进制位置并核验兼容性。原生 `hai-quota` 不依赖旧 Wasm `ai-gateway-service`；该旧服务仅在实际配置仍使用时另外部署。

修改 HAI 插件后使用 `spacegate/resource/docker/spacegate-runtime/hai.Dockerfile` 配合 `--build-context hai_hub=<当前 hai-hub checkout>` 从源码构建纯网关；传入 `--build-arg CARGO_BUILD_JOBS=2` 可限制 Rust 编译并发。此入口不编译 Admin 或旧 Wasm 服务。原 namespace 的 Redis 重启保护需按 HAI 仓库 `docs/hai-quota-controlled-recovery.md` 显式恢复；Admin Node scheduler 启动成功不能证明原生队列已恢复。

#### 本地单实例启动

本地与生产均连接已有外部中间件：独立 PostgreSQL/MySQL 数据库、Redis 和 S3 兼容 bucket。镜像包含数据库驱动，业务数据保存在外部服务中，升级或删除 Admin 容器/镜像不删除数据。本地暂用 `development` 运行开发通知 Provider，不能据此推断已完成生产通知或 LDAP 验收。

```sh
# 先从现有私有配置加载数据库密码与 S3 endpoint/bucket/accessKeyId/secretAccessKey。
# 也可复制 deploy/spacegate-admin.env.example 后填写实际中间件连接。
# 生成器要求 HAI_DB_PASSWORD、HAI_STORAGE_ENDPOINT、HAI_STORAGE_BUCKET、
# HAI_STORAGE_ACCESSKEYID、HAI_STORAGE_SECRETACCESSKEY；存在时拒绝覆盖。
node deploy/prepare-local-env.mjs
export SPACEGATE_CONFIG_DIR=/absolute/path/to/existing/spacegate-config
export GATEWAY_API_URL=http://host.docker.internal:8888
# 网关必须已独立运行，使用同一份配置；CONFIG 的默认值为 file:/etc/spacegate。
docker compose -f deploy/compose.yaml config --quiet
docker compose -f deploy/compose.yaml up -d --build
docker compose -f deploy/compose.yaml ps
curl -fsS http://127.0.0.1:9080/health
curl -fsS http://127.0.0.1:9080/ready
```

浏览器打开 `http://127.0.0.1:9080`；初始密码从生成的 `deploy/spacegate-admin.env` 私有文件读取。文件模式下 `GATEWAY_API_URL` 必须指向 **Admin 容器可达的网关 `api_port`**，如 `http://spacegate:8888`；它用于实例健康、插件目录/schema 和 reload。K8s 模式仍使用 Pod discovery，不覆盖发现到的实例地址。`PUBLIC_API_BASE` 留空时使用浏览器当前 Origin，无需为更换域名重建前端。

Compose 的 `env_file` 注入容器环境，私有文件位置可通过 `SPACEGATE_ADMIN_ENV_FILE` 覆盖；`SPACEGATE_CONFIG_DIR`、`CONFIG`、`GATEWAY_API_URL` 等 Compose 插值从 shell 或 `docker compose --env-file ...` 读取。变更环境后执行 `up -d` 重新创建容器；`restart` 不更新环境。用户、审计、传输 registry 由外部数据库保留，会话/缓存使用外部 Redis，头像存于外部 S3；Admin 不需要本地数据库数据卷。

#### 生产与 Kubernetes

生产设置 `NODE_ENV=production`、`HAI_CORE_ENV=production`，注入受管传输密钥环、`HAI_RUST_JWT_KEY`、Rust 服务凭据、初始管理员密码，以及现成的 PostgreSQL/MySQL、Redis、S3 和真实通知 Provider。当前框架生产守卫拒绝 SQLite/内存/本地文件，尚未增加单实例生产模式。容器入口不自动加载仓库 `.env.prod`，全部通过环境文件或 ConfigMap/Secret 注入。

数据库与账号、目标 bucket 由部署方预先准备；IAM、审计、通知、调度器的表及初始角色/管理员由应用初始化，加密 registry 表在首次使用时建立。数据库账号需有目标 schema 建表/索引及读写权限。已有用户时不会重设管理员密码。当前没有启用 AI/vecdb，无需额外 Qdrant。

已有部署切换数据库时，应用不会自动把原库的数据复制到新库。切到空 PG 会按初始密码创建新管理员，因此迁移时必须先备份并保留原用户 ID、密码哈希、资料、角色关系和审计历史；将 SQLite 的布尔值、毫秒时间及 JSON 转为 PG 对应类型，角色按唯一代码映射，并处理新库已生成的管理员及审计关联。迁移后用原账号密码验证登录、角色和审计列表；会话与传输 registry 根据部署策略重新建立。不要把新空库的初始化成功当作已有账号数据迁移完成。

K8s 管理后台独立 Deployment/Service，`targetPort: 9080`，存活探针 `/health`、就绪探针 `/ready`。`CONFIG=k8s:namespace`、`GATEWAY_CLASS_NAME`、`GATEWAY_INSTANCE` 及原 Rust ServiceAccount/RBAC 随管理后台迁移；网关保持自己的 Deployment/DaemonSet、配置监听与插件部署。公网入口使用 HTTPS；新镜像内置同源 API 代理，Ingress 保留路径，不剥离 `/api`。密钥只注入后台，Web 公开配置仅含 `PUBLIC_API_BASE`。

发布后台时只更新 Admin Deployment，网关不随之重建。发布网关时只更新网关镜像；配置模型/协议有变化时先验证两边版本兼容。`/health`、`/ready` 不证明真实上游管理操作均可用，切换前必须验证登录、插件发现、配置读写、reload 及网关实际请求。保留旧镜像与配置快照用于回滚。

#### 本地 Hub 资产测试链路

`hai-workspace/hai-hub/docker/docker-compose.hub-test.yml` 现在使用 `spacegate:hub-test` 与 `spacegate-admin:hub-test`，优化启动脚本也分别检查这两个镜像。`spacegate` 保留 Hub 的网络别名和 `8080` 资产入口，`spacegate-admin` 承接 `9080` 管理入口；配置目录共享，网关只读、Admin 可写，后台使用独立数据库 `spacegate_admin`、Redis 前缀 `spacegate-admin_` 和 S3 bucket `spacegate-admin-hub-test`。后续分别重建并执行 `docker compose ... up -d --no-deps spacegate` 或 `spacegate-admin`，不需要构建 all-in-one。旧 Wasm 服务保留为 `legacy-ai-gateway` 可选 profile。

按本地维护约定，每次重建目标镜像前先停止并删除对应旧容器、删除旧镜像，保留外部中间件与配置。以只更新 Admin 为例，在 `hai-workspace` 执行：

```sh
docker compose -f hai-hub/docker/docker-compose.hub-test.yml \
  -f docker-compose.hub-test.optimized.yml stop spacegate-admin
docker compose -f hai-hub/docker/docker-compose.hub-test.yml \
  -f docker-compose.hub-test.optimized.yml rm -f spacegate-admin
docker image rm spacegate-admin:hub-test
# 然后在 spacegate-admin 仓库使用前文 Dockerfile 构建同一 tag。
# 构建通过后回到 hai-workspace：
docker compose -f hai-hub/docker/docker-compose.hub-test.yml \
  -f docker-compose.hub-test.optimized.yml up -d --no-build --no-deps spacegate-admin
```

更新网关时对应服务为 `spacegate`、镜像为 `spacegate:hub-test`。网关启用排队时先检查排空状态；Redis 重启导致的 `recovery_required` 不会因为替换镜像自动恢复。当前程序没有恢复已有 epoch 的管理接口，保留异常 namespace 与历史记录，按运维流程另行处理。

本地私有配置为 `hai-hub/docker/.env.spacegate-admin.local`，可用 `node deploy/prepare-local-env.mjs /path/to/hai-hub/docker/.env.spacegate-admin.local` 首次生成，已有文件不覆盖。

#### 环境变量配置表

下表为本工程部署常用参数；完整可选项及约束见 [`.env.example`](./.env.example) 和 [`packages/spacegate-admin-serv/config/`](./packages/spacegate-admin-serv/config/)。表中默认值来自镜像/YAML，Compose 或显式注入可以覆盖。私有 `HAI_*` 只在后台使用，`PUBLIC_API_BASE` 为 Web 公开地址；修改后需重新创建相应容器。

| 变量 | 默认值 / 示例 | 用途与部署要求 |
| --- | --- | --- |
| `PUBLIC_API_BASE` | Web 镜像为空；Compose 默认 `http://127.0.0.1:3000` | 浏览器可达的完整 API Origin，推荐 `https://admin.example.com`，客户端自动追加 `/api/v1`。不能填内网 Service 名或凭据；空值时浏览器使用当前 Origin，但仍需入口 API 代理 |
| `HAI_CORE_ENV` | YAML `development` | `development/test/staging/production`；生产显式设 `production` |
| `HAI_CORE_NAME` / `HAI_CORE_VERSION` / `HAI_CORE_DEFAULTLOCALE` | `spacegate-admin` / `0.1.0` / `zh-CN` | 服务端应用信息，前端通过 `app.info` 获取 |
| `HAI_CORE_LOGGING_LEVEL` / `HAI_CORE_LOGGING_FORMAT` | `info` / `json` | 日志级别与格式；级别可选 `trace/debug/info/warn/error/fatal` |
| `HOST` / `PORT` | 合并镜像固定 `127.0.0.1` / `3000` | 合并镜像由 Nginx `9080` 对外服务；独立 API 镜像可覆盖监听位置，需同步 Service 与探针 |
| `HAI_SERV_SERVER_HOST` / `HAI_SERV_SERVER_PORT` | YAML `127.0.0.1` / `3000` | 合并入口固定为 loopback；独立 API 容器对外服务时设置 `0.0.0.0` |
| `HAI_SERV_CORS_ORIGIN` / `HAI_SERV_CORS_CREDENTIALS` | `*` / `true` | 生产显式列出 Web Origin，启用携带刷新 Cookie；禁止生产沿用通配 Origin |
| `HAI_SERV_HTTP_TRUSTEDPROXIES` | `[]` | JSON 数组，填写受信代理 IP/CIDR；空数组忽略转发来源 IP 头 |
| `HAI_SERV_MINIAPP_PORT` | 未设置 | 可选小程序通道端口 `1–65535`，不能与主通道相同；不设置则不监听，拆分 Compose 示例设为 `3001` |
| `HAI_ADMIN_DEFAULT_PASSWORD` | 无 | 空库首次创建 `admin` 必填；已有用户时不重置密码 |
| `HAI_CRYPTO_TRANSPORT_SERVERKEYRING` | 无 | 必填私有 JSON：`{activeKeyId,keys:{id:{publicKey,privateKey}}}`；所有副本共享同一受管 ring，registry 使用共享数据库；重启不能临时重生成 |
| `HAI_CRYPTO_TRANSPORT_CLIENTKEYTTLSECONDS` | `86400` | 客户端传输公钥 TTL（秒），整数 `1–2147483647`；空值使用默认，非法值阻止启动，活跃读取节流续期 |
| `HAI_SPACEGATE_ADMINBASEURL` | `http://127.0.0.1:9992` | 独立 API 模式使用的 Rust 基地址；合并入口固定为 `http://127.0.0.1:9081` |
| `HAI_SPACEGATE_ADMINAK` / `HAI_SPACEGATE_ADMINSK` | 合并入口 ak 默认 `spacegate-admin`，sk 必填 | Rust 服务凭据；合并启动脚本将 sk 同时装配给 Rust，不等同于用户登录账户 |
| `HAI_RUST_JWT_KEY` | 无 | 合并镜像必填，随机 32 字节后 Base64 编码，供 Rust 签发/验证内部服务 JWT |
| `CONFIG` / `GATEWAY_API_URL` | 按部署注入 | Rust 配置后端与文件模式下独立网关的管理 Origin；后者不允许凭据、路径、query 或 fragment |
| `HAI_SPACEGATE_ALLOWINSECURE` | `false` | 仅本地无认证上游可设 `true`，上游认证失败不会自动降级 |
| `HAI_SPACEGATE_AIGATEWAYBASEURL` | `http://127.0.0.1:18080` | 旧 AI Gateway 管理接口基地址，适配器追加 `/v1/admin/...` |
| `HAI_SPACEGATE_REQUESTTIMEOUTMS` / `HAI_SPACEGATE_TOKENTTLSECONDS` | `10000` 毫秒 / `3000` 秒 | 正整数；上游请求超时与上游 JWT 内存缓存时长 |
| `HAI_SPACEGATE_NATIVEQUEUETARGETS` | `[]` | 原生 `hai-quota` 管理目标 JSON 数组；`baseUrl` 指向网关 `api_port`，详见前文「原生排队限流控制台」；不同于 Rust 和旧 AI Gateway 地址 |
| `HAI_QUEUE_ADMIN_TOKEN` | 无 | 启用原生管理时按目标 `tokenEnv` 注入同名私有 token，Admin 与网关一致且至少 32 字符；不写入目标 JSON 或浏览器配置 |
| `HAI_DB_TYPE` / `HAI_DB_DATABASE` | `sqlite` / `./data/app.db` | 本地联调和生产均显式设为 `postgresql` 或 `mysql`，连接独立管理数据库；保存 IAM、审计、传输 registry 等数据 |
| `HAI_DB_HOST` / `HAI_DB_PORT` / `HAI_DB_USER` / `HAI_DB_PASSWORD` | `localhost` / `5432` / `postgres` / 空 | 网络数据库主机、端口、用户与私有密码 |
| `HAI_DB_URL` / `HAI_DB_SSL` | 空 / `false` | 非空 URL 优先于拆分连接字段；PostgreSQL TLS 可用 `require`，MySQL 使用严格 TLS 对象或 `false` |
| `HAI_CACHE_TYPE` / `HAI_CACHE_HOST` / `HAI_CACHE_PORT` | `memory` / `localhost` / `6379` | 本地联调和生产均显式设为 `redis` 并连接现有 Redis |
| `HAI_CACHE_PASSWORD` / `HAI_CACHE_URL` / `HAI_CACHE_DB` | 空 / 空 / `0` | Redis 凭据、可选连接串与逻辑库 `0–15` |
| `HAI_CACHE_KEYPREFIX` / `HAI_CACHE_TLS` | `hai:` / `false` | 推荐独立前缀 `spacegate-admin_`；按 Redis 部署启用 TLS |
| `HAI_STORAGE_TYPE` / `HAI_STORAGE_ROOT` | `local` / `./data/uploads` | 本地联调和生产均显式设为 `s3`，本地 root 不生效 |
| `HAI_STORAGE_ENDPOINT` / `HAI_STORAGE_BUCKET` / `HAI_STORAGE_REGION` | AWS 端点 / 空 / `us-east-1` | 填写实际共享对象存储端点、已准备的 bucket 与 region |
| `HAI_STORAGE_ACCESSKEYID` / `HAI_STORAGE_SECRETACCESSKEY` / `HAI_STORAGE_FORCEPATHSTYLE` | 空 / 空 / `false` | S3 凭据与寻址方式；MinIO/RustFS 等按部署要求设置 path-style |
| `HAI_REACH_PROVIDERS` | YAML 为 `email/sms` console Provider | JSON 数组整体替换；生产配置真实 Provider，并保留 `_reach.yml` 模板引用的名称 |
| `HAI_IAM_REGISTER_ENABLED` / `HAI_IAM_REGISTER_DEFAULTENABLED` | `false` / `true` | 公开注册开关及新用户默认启用状态；LDAP 同步用户需要后者为 `true` |
| `HAI_IAM_LOGIN_LDAP` / `HAI_IAM_LDAP_BINDPASSWORD` | `false` / 无 | 可选 LDAP；先启用 `_iam.yml` 的 LDAP 配置块或整体注入 `HAI_IAM_LDAP`，绑定密码只由 Secret 注入 |

本地源码命令仍按「分环境配置」加载 dotenv；容器以注入的进程环境为准。`HAI_<配置名>_<字段路径>` 中 camelCase 不拆词，例如 `adminBaseUrl → HAI_SPACEGATE_ADMINBASEURL`。配置值按 YAML 解析；要保留纯数字、布尔字面量或以冒号结尾的字符串，应让实际环境值包含 YAML 引号，例如 dotenv 中 `HAI_CACHE_KEYPREFIX='"spacegate-admin:"'`。仅设置注释掉的可选叶子变量不会自动创建 YAML 配置块，需先启用该块或整体注入父对象。不要整份复制包含未启用模块的 `.env.example` 到生产，也不要向 `PUBLIC_` / `VITE_` 注入任何密钥。


### i18n 与 shared 协同

- shared：`packages/spacegate-admin-shared/project.inlang` + `messages/`，只放跨端共享组件文案。
- web/app/desktop：每个应用都有自己的 `project.inlang` + `messages/`，用于本端页面与产品文案。
- miniapp：原生 TS/WXML 页面，复用 shared 的 contract 类型与翻译基础文案；本地覆盖层在 `apps/spacegate-admin-miniapp/messages/`，`pnpm i18n:compile` 会同步生成物。
- 新增 locale 时，shared 与所有启用前端的 `locales` 必须同步；语言切换器会同时更新 shared runtime 与宿主应用 runtime。
- `pnpm i18n:compile` 会统一编译 shared 与每个启用前端的 Paraglide 输出；各前端也可单独运行 `pnpm --filter spacegate-admin-web paraglide:compile` 等命令。

### 自定义建议

- 改全局 Shell/主题/语言切换：编辑 `packages/spacegate-admin-shared`。
- 改某个前端页面和文案：编辑共享 `packages/spacegate-admin-shared/src/lib/pages`、本端入口与 `apps/spacegate-admin-*/messages`。
- 改主题列表：调整脚手架配置中的 `fullstack.theme.themes`，或直接编辑各端 `src/app.css` 的 daisyUI `themes`。


### AI 辅助开发

从本项目根目录打开所用编码工具，先读取 [AGENTS.md](./AGENTS.md)。Claude Code 通过 [CLAUDE.md](./CLAUDE.md) 加载项目规则；GitHub Copilot 使用 [.github/copilot-instructions.md](./.github/copilot-instructions.md)，OpenCode 使用 AGENTS.md 和 [opencode.json](./opencode.json)。

生成的页面和业务规则是起点，可以按需求调整。把功能、权限和验收条件告诉 AI，再让它读取对应技能与当前安装版本的 API。

普通功能开发使用 [应用开发 Skill](./.agents/skills/hai-app-create/SKILL.md)。需求文档较多时，先用 [文档审查 Skill](./.agents/skills/hai-spec-review/SKILL.md) 找出缺失和矛盾，再用 [文档实施 Skill](./.agents/skills/hai-spec-implement/SKILL.md) 维护 docs/task-list.md 与 docs/tasks/，逐项实现、测试和交付。

已有项目可运行 hai init 补齐缺失的 AI 入口；它保留已有自定义内容。升级框架使用 [框架升级 Skill](./.agents/skills/hai-framework-sync/SKILL.md)，同时核对依赖、配置、代码和技能。

### 文档

- [hai Agent Framework](https://github.com/hai-series/hai-framework)
- [@h-ai/serv](./.agents/skills/hai-serv/SKILL.md)
- [@h-ai/ui](./.agents/skills/hai-ui/SKILL.md)

## 开发测试

```bash
pnpm typecheck
pnpm lint
pnpm build
pnpm test
pnpm test:e2e
```

## 许可证

Apache-2.0

### 旧版请求体残留清理

新版网关保留原对象存储目标，避免更换桶后误删对象。旧版 Body 记录缺少该信息时，网关会报告 `hai_queue_legacy_body_target_unknown`，不会猜测原桶或自动扣减字节。

在 **AI 限流排队 → 队列维护与故障修复 → 旧请求体清理** 中扫描预览，核对服务地址、区域、桶和前缀确实是这些旧对象原来的位置，再填写原因、输入命名空间并勾选确认。每页最多扫描和提交 50 条；活跃、路径不匹配或被其他清理器占用的记录会跳过。只安排当前页可清理项，不重置队列、租约、资源池或请求历史；删除失败仍保留账本并重试。`已安排` 不表示 OBS 已删除，只有原清理器实际删除对象后才释放托管字节。无法确认旧目标或旧目标与当前配置不同的记录不要强行确认，本入口不支持任意指定删除目的地。

该功能需网关与 Admin 镜像同时更新，无新增环境变量，不需手工修改 Redis 或执行数据库迁移；旧版网关不支持此接口。界面复用现有 Hai Modal/Tabs/FormField 和 typed API 管道；操作要求现有管理员与命名空间级管理权限，并写入审计。
