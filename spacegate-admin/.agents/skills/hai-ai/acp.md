# ACP 智能体、工作区和会话

ACP 把宿主应用接到能操作工程的智能体。`ai.llm` 负责模型调用，`ai.acp` 负责智能体进程、协议、工程目录和会话；SDD、代码评审规则、预览页面、验收和业务部署仍由应用实现。仅在 Node 服务端使用，浏览器经应用自己鉴权的 API 接收事件。

## 选择接入方式

| mode | 用途 | 模型和文件 |
| --- | --- | --- |
| `embedded` | 启动本机安装的原生 ACP 程序 | 引用 Hai `llm.models`；使用 directory 工作区 |
| `builtin-service` | 使用已构建镜像启动专属容器 | 引用 Hai 模型；workspace volume 挂 `/workspace`，状态卷挂 `/state` |
| `custom-service` | 已有原生 HTTP/WS ACP 服务 | 远端自行维护模型；传远端可见的 cwd；框架不操作远端 Git |

Codex 用 `adapter: 'codex'`，DeepSeek Harness 用 `adapter: 'deepseek-harness'`，Goose 用 `adapter: 'goose'`。其他已配置模型的 ACP 程序用 `adapter: 'generic'` 和 `command/args`。需生成其他原生配置时，向 `ai.init(config, { acpAdapters })` 提供可信服务端适配器。适配器返回 command、args、env 和写到隔离状态目录的可选 files。`environmentRefs` 保存目标变量名到宿主环境变量名的映射。

内置 Codex、DSH 和 Goose 通过原生 stdio 接入。HTTP/WS 是锁定 SDK 2.2.0 的官方实验传输，服务必须实现相同的 ACP 传输版本。自定义服务必须声明 `supportedTransports`，协议不匹配返回错误。

DSH 直连 DeepSeek Chat 时，把 `llm.models` 条目的 `protocol` 设为 `chat`，`baseUrl` 设为 `https://api.deepseek.com`。框架通过 Harness 的原生兼容选项发送 `system` 角色，并保留工具回合所需的推理字段。使用内部中继时，保留 `deepseek-flash`、`deepseek-v4-pro` 等官方原生模型名即可启用同一设置。凭据由服务端加载，容器网络须能访问对应模型端点。 [DeepSeek Chat API](https://api-docs.deepseek.com/api/create-chat-completion/)

Agent 镜像按任务选择 `minimal`、`documents`、`office`、`browser` 或 `developer`。将构建后的镜像 ID 或仓库清单 digest 登记到 Runner 环境。无需在任务内安装工具链。需要直接处理文件时，也可使用具备相应权限的独立工具作业。

Codex 需要在 ACP 任务内启动容器测试时，登记 `podman` 变体的固定镜像与 `runtimeProfile: 'nested-rootless-podman'`。可信服务按主体、Agent、环境和项目实现 `ACPPlatformPolicy.allowNestedPodman`，显式选择 `execution: { mode: 'task', environmentId }` 和 `workspace` 权限。使用 `ai.acp.scoped(subject).run()` 等待结果，或用 `scoped.sessions.create(request, { singleTurn: true, idempotencyKey })` 创建单轮会话，再使用带幂等键的 `session.submit(request)` 取得回执。任务直接使用 `PODMAN_TASK_URL` 或使用镜像内的 `docker compose` 访问专属内层 Rootless Podman。

使用 `session.changeExecution({ mode: 'task', acceptNewSession: true, historySummary })` 切换到任务独占容器时，可带入当前用户确认过的历史摘要。摘要最多 8 KiB UTF-8，作为新会话首次请求的历史文本发送一次。会话工具和资料仍按当前授权重新核验。

受管请求可传 `workspaceId`。应用用 `acpPolicy.allowWorkspace` 核验主体，用 `resolveWorkspace` 在执行节点提供文件名到 `Uint8Array` 的映射。快照最多 8 个平铺文件、合计不超过 16 MiB 和环境 `scratchMiB`，仅挂载到独占任务的只读 `/input`。临时副本写入 `/workspace`，会话结束后回收。

Linux 上运行 embedded Codex 前，按 [Codex 沙箱前置](https://learn.chatgpt.com/docs/sandboxing) 准备 bubblewrap 和所需的 AppArmor profile，并用 `codex sandbox` 在临时目录验证读写。沙箱初始化失败应先修复宿主环境，不能通过关闭沙箱或让模型猜测文件内容完成任务。

浏览器工作台用 `scoped.sessions.create(options, { idempotencyKey, historySummary })` 创建会话，并用 `session.submit({ prompt, idempotencyKey, context })` 获取持久回执。用 `tasks.events(taskId, after, limit)` 读序号后的事件，页面断开时保留任务，显式 `tasks.cancel` 才取消。单轮可覆盖授权的资料和记忆，改变所需隔离时先选择合适会话。`session.status()` 可区分活动、显式关闭和空闲回收。

通过 `tasks.findSubmission(sessionId, idempotencyKey)` 核对响应丢失的提交。使用已持久化的原会话和原幂等键。找到后继续按同一 taskId 查询或取消，返回 null 时保留待核对状态。

只有部署方在固定 DeepSeek Harness 0.2.1-rc.5 镜像的登记项开启 `sharedMode: true` 时，内置共享 profile 才可运行。它使用默认启动配置，停用工具。逐轮工具及产物信息保留有界脱敏事件。工程任务的 `resolveProject` 返回 `workspaces.readGitSnapshot` 的完整快照，Runner 根据 `executables` 在私有工作区恢复已提交脚本的执行权限。完成后由 `publishProject` 交付文件内容补丁，容器内的权限变化不随补丁发布。托管任务的推送调用 `workspaces.publishSnapshot`，服务端先重新查验当前 Git 发布权限。

## Goose 的原生接入

受管 Goose 使用 `goose acp`，选择 `adapter: 'goose'`、`mode: 'embedded'` 或 `'builtin-service'`，绑定登记的 Hai 模型。适配器使用独立 Goose 状态目录和逐次工具审批，模型协议支持 Chat Completions、Responses 和 Anthropic。Goose 和 DSH 的每次受管启动只注入本次选中模型的凭据。

Goose 1.57.0 自身提供 `goose serve` 与 `/acp` HTTP/WS，使用 custom-service 接入。先由部署方启动服务、挂载工作区/状态卷，并在 Goose 端维护模型（例如 `GOOSE_PROVIDER=openrouter`、`GOOSE_MODEL`、`OPENROUTER_API_KEY`）；服务独立设置 `GOOSE_SERVER__SECRET_KEY`。Hai 只使用 `X-Secret-Key` 认证，不向服务注入 Hai 模型密钥。

```ts
import { ai } from '@h-ai/ai'

// ai 已初始化，Goose 已运行；HAI_GOOSE_SECRET 为服务端环境变量，值与远端服务密钥一致。
async function connectGoose() {
  // 把下方 Goose 远程服务配置写入注册表，密钥由环境提供；成功含注册版本，同名或配置不合法时失败。
  const registered = await ai.acp.agents.register({
    id: 'goose', name: 'Goose', mode: 'custom-service',
    transport: 'http', url: 'http://127.0.0.1:3284/acp',
    supportedTransports: ['http', 'ws'],
    headerEnv: { 'X-Secret-Key': 'HAI_GOOSE_SECRET' },
  })
  if (!registered.success) return registered
  // 以刚登记的 Goose 在远端可见的 /workspace 建会话，成功返回会话句柄；连接或认证失败返回错误。
  return ai.acp.sessions.create({ agentId: 'goose', cwd: '/workspace' })
}
```

WebSocket 改为 `transport: 'ws'` 和 `ws://` 地址。`cwd` 是远端可见路径；应用负责远程服务和存储的启动、关闭、Git、归属检查及 TLS。缺少或错误服务密钥会被 Goose 拒绝；恢复按握手能力走原生 load/resume，不用历史 prompt 模拟。依据：[Goose 固定版本接入文档](https://github.com/aaif-goose/goose/blob/v1.57.0/documentation/docs/gdk/acp/index.md)。

## 配置和数据库共同维护

`acp.agents`、`acp.workspaces` 可以直接写在配置文件里，也可通过 register 保存到数据库。get/list 返回 `{ value, source, version? }`，配置同 ID 优先且不可修改；数据库支持完整 update 和 remove。模型、MCP 等清单也遵循此规则，见 [资源清单](resources.md)。创建会话可通过 `mcpServerIds` 绑定合并清单里的 MCP。

## 为受管会话绑定第三方工具

先在 `mcp.servers` 登记第三方 Streamable HTTP 服务，设置 `allowedTools` 和上游认证头引用。每个执行节点挂载自己的工具入口，并给 Worker 提供可达的地址。入口只把当前会话的短期 Bearer 传给 Agent，真实上游凭据由服务端解析。建议使用执行节点的内网服务地址和受保护的网络。

```ts
import { createServer } from 'node:http'
import { type ACPPlatformPolicy, type MCPServiceBroker, type MCPServiceBrokerOptions, ai } from '@h-ai/ai'

// 应用传入真实 IAM 检查。该函数复核任务归属、权限及实际工具参数。
function prepareTools(url: string, authorize: MCPServiceBrokerOptions['authorize']) {
  let broker: MCPServiceBroker | undefined
  const http = createServer((req, res) => {
    // Broker 激活后处理宿主的 HTTP 请求与响应，未授权的调用由入口拒绝。
    if (broker) return void broker.handleRequest(req, res)
    res.writeHead(503).end()
  })
  const policy: ACPPlatformPolicy = {
    // 示例只给 manuals 租户的 librarian 账号开放这一个工具。
    allowTools: (scope, _agentId, ids) =>
      scope.tenantId === 'manuals' && scope.userId === 'librarian' && ids.every(id => id === 'manual_search'),
    async bindTools(scope, sessionId, ids, signal) {
      if (!broker || ids.length !== 1 || ids[0] !== 'manual_search')
        throw new Error('Manual tool binding is unavailable')
      // 将主体、会话 ID、信号和 manual_search 工具绑定到同一临时授权，成功返回 servers、signal 和 revoke；校验不通过不发凭据。
      const bound = await broker.bind({
        principal: { tenantId: scope.tenantId, userId: scope.userId },
        taskId: sessionId,
        signal,
        tools: [{
          id: 'manual_search',
          serviceId: 'manual',
          tool: 'search_manual',
          description: 'Search authorized manuals',
          inputSchema: {
            type: 'object', properties: { query: { type: 'string', maxLength: 1000 } },
            required: ['query'], additionalProperties: false,
          },
        }],
      })
      if (!bound.success) throw new Error(bound.error.message)
      return bound.data
    },
  }
  return {
    http, policy,
    activate() {
      // ai.init(config, { runner, acpPolicy: policy }) 成功后，监听 HTTP 端口之前激活。
      // 用宿主部署地址和逐次鉴权回调创建工具入口，成功返回 Broker，地址或设置无效时不发布。
      const created = ai.mcp.services.createBroker({ url, authorize })
      if (created.success) broker = created.data
      return created
    },
    // 不传参数关闭现有 Broker 并撤销其绑定；没有 Broker 时不执行清理。
    close() { broker?.close() },
  }
}
```

创建绑定时，工具入口按工具独立编译输入 Schema，并检查目录白名单。每次调用重新检查业务权限和目录，网络重定向会失败。`bindTools` 收到的是 Worker 生命周期信号。示例直接返回 `bound.data`，其中的 `signal` 会在绑定到期或被撤销时终止；默认有效期为 15 分钟，可通过 `ttlMs` 调整。会话关闭、Worker 失租或服务停止时撤销绑定。凭据在轮次中失效会取消本轮，后续调用返回 `ACP_CLOSED`。要继续使用工具，显式创建新会话，并按需带入用户授权的历史摘要。多个执行节点分别挂载自己的入口，使 Agent 始终访问签发本次凭据的节点。

应用使用 `scoped.approvals.rules(offset, limit)` 分页查看有效规则，使用 `revoke(id)` 撤销。`permissions.ruleIds` 可只启用指定持久规则，切换为 `approval: 'never'` 仍可复用同一执行安全范围的已授权操作。升级后，按旧 Worker 快照保存的规则仍可查看和撤销，继续使用时需重新授权。标准 Store 会在后台限批清理到期规则和已过期审批。

受管会话、任务索引和幂等意图的保留期至少为 7 天。对应 Runner 记录清理后，ACP 执行节点才清理关联数据。仍活动或未核验的 `unknown` 执行受保留保护。自定义关系 Store 通过 `queryKeys` 和 `removeIfUnchanged` 接入后台清理。Runner 的 `retentionMs` 控制执行记录的保留期，应用应单独保存需要长期展示的业务历史。

## 最小本机接入

下面的目录、Git 地址、模型和密钥由部署方提供。首次登记一次，后续用 get/list 读取；重复 register 返回冲突。普通 API 都先检查 `success`。

Windows stdio 需要系统 PowerShell 可用；npm 的 `.cmd` 包装应改用 `command: 'node.exe'` 和实际 JS 入口参数数组。框架跟踪整个进程树，关闭时清理后台子进程；系统策略阻止启动时直接返回错误。

```ts
import { ai } from '@h-ai/ai'

async function run() {
  // 用环境凭据和下方 Responses 模型设置初始化 AI。成功无业务数据，初始化失败时不登记 Agent。
  const initialized = await ai.init({
    llm: { models: [{
      id: 'coding', model: 'your-responses-model', protocol: 'responses',
      apiKey: process.env.MODEL_API_KEY,
      baseUrl: 'https://models.example.com/v1',
      capabilities: { contextWindow: 128000, maxOutputTokens: 16384, inputModalities: ['text'], outputModalities: ['text'], toolCalling: true, reasoning: { supported: false } },
    }] },
  })
  if (!initialized.success) return initialized
  try {
    // 注册使用 coding 模型的嵌入式 Codex Agent，取得版本化记录；重复 ID 时不继续。
    const agent = await ai.acp.agents.register({ id: 'coder', name: 'Codex', mode: 'embedded', adapter: 'codex', modelIds: ['coding'], defaultModelId: 'coding' })
    if (!agent.success) return agent
    // 登记 project 的宿主目录和可信 api/trunk 仓库定义，成功返回登记记录；失败不准备目录。
    const workspace = await ai.acp.workspaces.register({ id: 'project', storage: { type: 'directory', path: '/srv/projects/demo' }, repositories: [{ id: 'api', url: 'https://git.example.com/team/api.git', mainBranch: 'trunk' }] })
    if (!workspace.success) return workspace
    // 根据刚保存的 project 配置准备工作区和仓库，失败不建立会话。
    const ready = await ai.acp.workspaces.prepare('project')
    if (!ready.success) return ready
    // 在 project/api 的独立 Git 工作树为 coder 创建会话。成功返回会话句柄，工作区或启动失败时返回错误。
    const created = await ai.acp.sessions.create({ agentId: 'coder', workspaceId: 'project', repositoryId: 'api', newWorktree: true })
    if (!created.success) return created
    const session = created.data
    // 向刚创建的会话发送指定文本，成功可读取回答 text；会话或执行错误直接返回。
    const response = await session.prompt([{ type: 'text', text: '阅读工程并说明结构' }])
    if (!response.success) return response
    return response.data.text
  }
  // 退出时无参关闭 AI 并等待它拥有的资源清理，不返回业务数据。
  finally { await ai.close() }
}
```

`agents.initialize(id)` 检查模型绑定和原生配置能否生成；真正启动和握手用 `agents.check(id, { workspaceId })`。容器 Agent 的 `image` 必须与 workspace 的 image 一致。注册 volume 时固定实际选中的引擎；`auto` 优先就绪 Podman，再尝试 Docker，显式选定不可用引擎直接失败。

`repositoryId` 选择已登记仓库的根目录，原生 Agent 从该目录启动和恢复，可发现仓库内的 `AGENTS.md` 和技能。省略时使用聚合目录。选择只影响工作目录，worktree 和发布仍覆盖全部登记仓库。远程 `custom-service` 使用对端可见的 `cwd`。

生产环境先初始化共享数据库和网络向量库，或注入 shared AIStoreProvider。Agent/workspace/session 记录和 CAS 占用存入 AI Store，原生历史保存在隔离状态目录。不能把临时内存 Provider 当跨节点锁。

## 容器运行与模型复用

源码仓库提供 `packages/ai/models/agents` Dockerfile 和构建命令：

```sh
pnpm --filter @h-ai/ai agent:build codex-acp
pnpm --filter @h-ai/ai agent:build deepseek-harness --engine=docker --java --rust --go
```

Codex 镜像明确包含 `@agentclientprotocol/codex-acp@2.5.0` 和 `@openai/codex@0.165.0`。所有镜像包含 Git、Node、Python；Java/Rust/Go 按构建选项安装。镜像自行构建、推送和部署；框架启动时不偷偷构建镜像、不挂引擎 socket。Dockerfile 随 npm 包的 models/agents 一起提供。

Agent 改为 `mode: 'builtin-service', image: 'hai-ai/codex-acp:2.5.0', engine: 'auto'`；workspace 改为 `storage: { type: 'volume', name: 'project-code', image: 'hai-ai/codex-acp:2.5.0', engine: 'auto' }`。容器重建继续复用这两个命名卷，Git 和 Agent 在容器内始终看到 `/workspace`，不会混用宿主绝对 worktree 路径。工作区主目录为 `main/`，隔离 session 为 `sessions/<id>/`，上传文件放 `files/`。

Podman 不自动继承远程服务的代理变量。需要代理时，使用 Agent/workspace 的 `environmentRefs` 显式传入容器可达的地址；宿主的回环代理不能直接在容器内使用。

模型能力配置位于 `llm.models[].capabilities`：contextWindow、maxOutputTokens、inputModalities、outputModalities、toolCalling、reasoning.supported/efforts。未知就省略；不能用请求 `maxTokens` 预算推断真实容量。dsh 自定义模型需明确上下文、输出容量、输入模态、工具和推理能力，避免其内部默认值夸大模型能力。dsh 映射 Chat Completions、Responses、Anthropic；Codex 原生要求 Responses。现有 Hai 的 Responses 转换是客户端能力，不是对外反向网关。只有 Chat Completions 的服务不会因配置了 Codex 自动变成 Responses 服务。

模型密钥在启动时重新解析；恢复时模型名、协议、地址、能力发生变化会拒绝，密钥轮换可以继续。自定义 ACP 服务只接受 `headerEnv` 里的认证引用，不接收 Hai 模型配置。

## 工程和 Git

相对 Git 地址固定相对于工作区根目录解析，clone/fetch/push 使用相同目标。协议取消因断连失败后，close 仍尝试核验拥有的进程/容器已退出；无法确认退出时保留锁。删除与同 ID 重建争用同一会话锁，忙碌失败不会建立 opening 记录。

每个 Git 工程必须写明 `mainBranch`，remote 默认为 origin。`prepare` 只克隆缺失工程并校验既有工程；不自动 pull、不重置脏目录。`workspaces.importFiles(id, [{ path, content }])` 添加普通文件，拒绝路径逃逸、链接和覆盖；没有 Git 工程的工作区无需安装 Git。涉及 Git 而命令缺失返回 `ACP_GIT_NOT_FOUND`。

当前托管 Git 面向普通仓库；发现子模块或 Git LFS 属性时返回 `ACP_UNSUPPORTED`，不把未拉取的子模块或 LFS 指针当作完整工程。需要这些能力的应用可自行准备环境并使用低层 `connect`，其 Git 生命周期由应用负责。

创建 session 默认共享 `main/` 路径，框架会阻止另一个共享 session 同时占用它。`newWorktree: true` 从每个工程当前已提交的本地主分支创建同名分支和 worktree，普通文件单独复制；可以指定 `branch`，默认 `acp/<sessionId>`。它不会自动拉远端，也不会导入主目录未提交修改。

`session.info()` 返回的 `workspace` 提供聚合目录、各登记仓库的绝对路径和存储位置。可信预览进程可以直接使用本机目录。卷模式使用返回的实际引擎，把源码卷 `name` 挂到同一 `mountPath`，并以目标仓库的 `path` 为工作目录。关闭 Agent 后预览仍可继续读取。应用先停止预览并保存所需改动，再调用 `ai.acp.sessions.reclaimWorktree(id)`。它拒绝活动、脏或锁定的工作树，可按 ID 重试。开始回收后停止 resume/publish，完成后可删会话记录。分支、普通文件、状态及卷保留，旧记录缺少归属时由运维回收。完整卷和会话信息只交给已授权的可信执行器。

- `session.updateMain()`：停止本 session 的执行环境，再 fetch 各工程的明确主分支并 ff-only 更新本地主目录；不把主分支合入 session，不自动 rebase。共享主目录被其他会话占用时返回 busy。
- `session.publish({ mode: 'push-branch', message, author: { name, email } })`：提交隔离 session 修改并推送其同名分支。
- `session.publish({ mode: 'merge-main', message, author })`：提交后检查、更新登记的主分支，再合并并推送。无 force push，不静默处理冲突。

发布仅允许框架创建的隔离 session，避免将共享目录中别人的修改算入当前任务。操作前停止受管进程/容器，避免背景工具继续写入；要继续编码显式 `sessions.resume(id)`。原生 Agent 自己创建的 worktree 不自动纳入框架发布范围。

私有仓库把 Git 凭据引用写入 workspace 的 `gitEnvironmentRefs`，把 Agent 专用变量写入 agent 的 `environmentRefs`。启用 Git 隔离后，远程克隆、拉取、推送只使用登记的远端地址和可信环境注入，在独立 Git 目录运行；需要的网络代理或 CA 设置也随 Git 引用配置。认证脚本和全局 Git 配置应由可信执行器提供。任务之间的访问权限仍由应用和运行环境隔离。

多个工程不是原子事务。失败时返回 `ACP_PARTIAL_FAILURE`，`error.cause.reports` 列出每个工程 success、phase、commit 和 error；已完成工程不回滚，冲突保留现场。失败于 push 后，排除权限/网络问题可重试；远端结果不明时先核对实际分支。普通文件的修改留在 session 目录，不自动纳入 Git 发布。失败创建的 worktree 也保留，避免删除已有成果。

## 交互、事件和结果

可信宿主可用 `ACPPlatformPolicy.openToolDisplay` 在已授权的独占文字轮次发布应用界面事件。使用回调提供的会话、执行编号和信号绑定工具投递。等 `publish(tool, content)` 成功后再确认工具结果。运行时以 Runner 的正文顺序提交 `tool-display`，结束后关闭本轮投递。

从 `tasks.get(taskId)` 取 `owner.generation`，从 `tasks.eventStatus(taskId)` 取 `executionToken`。调用 `session.steer({ taskId, generation, executionToken, commandId, text })`。同一执行用相同命令号和内容重试即可查询送达状态，改内容会冲突。新回执中的 taskId 对应控制任务，按原主体用 tasks.get 跟踪。执行记录和指纹按 Runner 保留期清理。追加指令的查询索引沿用任务回执策略，满七天后仅在 Runner 确认执行记录已删除时清理。

有原生通道的适配器实现 `steer`，只有确认当前轮已接收才能返回 true。等待时是 `pending_worker_ack`，确认后是 `injected_native`。原生注入需要可用的额外控制槽。未实现该能力的适配器返回 `queued_next_turn`，原轮成功后以新一轮执行；取消或失联会阻止续轮。独占单轮不允许排队追加。

可选的 `execution.nodeId` 只用于顶层 Worker。部署端必须用 `acpPolicy.allowNode(scope, agentId, nodeId)` 批准，默认拒绝，共享模式还要允许共享主体。普通审批和非敏感表单通过 `approvals.respond`、`elicitations.respond` 提交。以数据库时间计，同一主体对同一编号、同一内容在 24 小时内重试得到原 `{ id, acceptedAt }`，不同内容返回 `ACP_CONFLICT`。接收不代表授权生效，执行端还会重新检查权限。消费后只保留归属、摘要和回执时间，过期分批清理。

断线续读用 `scoped.tasks.eventsPage(taskId, after, limit, executionToken)`。保存 `executionToken` 与序号，`cursorExpired` 时重置本地内容并从 0 重读。

受管工作台通过 `scoped.tasks.events(taskId, after, limit)` 按序号读取展示事件。原有流式文本、工具摘要和审批之上，Agent 提供内容时可出现 `thought`、`plan`、`commands`、`config` 和带 `content` 的工具更新。按工具 ID 合并更新。终端日志由可信服务端的 `acpPolicy.readTerminal` 提供，回调需核验当前主体、会话及已存在终端的归属。

内置模式下，需要短期正文续传的可信宿主可设置 `acpPolicy.publishText`。回调收到 `executionId`、Worker `generation`、正整数 `sequence`、正文及取消信号。配置后从专用展示通道读取正文，Runner 仍保存工具、权限和最终结果。返回 `false` 或抛错会停止本轮的展示写入，正文出口不参与结算。内嵌展示使用 `tool-display.textOffset` 指明在完整正文中的字符位置。示例见 [Agent 双 Worker 部署](https://github.com/hai-series/hai-framework/blob/main/apps/agent/deploy/README.md)。

提供响应入口的应用可设置 `acpPolicy.interactiveElicitation: true`。将 `elicitation` 显示为结构化表单或需用户确认的 HTTPS 地址，通过同一认证主体的 `scoped.elicitations.respond(id, response)` 返回接受、拒绝或取消。表单接收受限结构，服务端在转交前重新校验。响应、期限达到或取消后停止接收该请求的输入。

若任一字符串字段带 `writeOnly: true`，整份表单的 `delivery` 为 `memory`。宿主仅向原执行进程提交一次，无法定向时应在展示前拒绝。受理后只保存无答案、无内容摘要的回执。遇到 `ACP_DELIVERY_UNAVAILABLE` 请回原节点或重新发起并填写，禁止自动重发。

对受管会话的原生配置，应用使用 `acpPolicy.allowSessionConfig` 明确授权选项和值。获授权后可在两轮之间调用 `session.setConfigOption(id, value)`，以返回的选项更新界面。共享执行的配置为只读。通用 Svelte 控件由 [Hai UI](https://github.com/hai-series/hai-framework/blob/main/docs/usage/function/ui.md#acp-controls) 提供。

`onEvent` 在创建会话前注册，接收原生 session/update（含 `_meta`）；`session.stream(content, signal)` 提供有界 AsyncIterable，提前退出会取消该轮。prompt 返回 stopReason、text、events；有 messageId 时 text 取最后一条消息，完整消息仍在 events。没有消息边界的 Agent 只能拼接其文本，不能猜测某段是最终答案。

`promptStructured(content, zodSchema, signal)` 只接受 end_turn、完整唯一 JSON（可为完整 JSON fenced block）和通过 Schema 的内容。不提取夹在说明中的任意对象，不自动重试付费请求。需要业务证据、ID 或范围判断时由应用进一步校验。

权限默认取消。通过 `handlers` 提供官方 SDK 类型的 permission/fs/terminal/elicitation 回调，并在 `capabilities` 声明实际实现；terminal 必须提供完整回调组。回调运行在可信服务端，应用需按用户、session 和路径授权。Agent 自带本机工具可能不经过回调，worktree 也不是安全沙箱；只读评审需要操作系统/容器权限隔离。

图片、音频、嵌入资源和远程 MCP 按初始化能力检查。mode/config 通过原生协议操作。取消、握手/任务超时、输出超限会返回明确错误；连接关闭后不会自动重放请求。`sessions.resume` 仅在 Agent 声明 load/resume 时使用原生 ID 和原状态，不用历史 prompt 伪造恢复。`connect` 提供底层连接、认证和原生会话枚举/删除，用于应用已经管理执行环境的情况。

准备阶段中断且首轮尚未发送时，可信服务端可调用 `ai.acp.sessions.resume(id, { restartNative: true })`。调用方须持有任务执行租约，并用该会话的持久化记录确认未派发首轮。框架验证旧执行环境已停止、原隔离 Git 工作树可用且配置兼容，在原工作目录创建新的原生会话，保留框架 ID、分支和文件。首轮已发送或状态不明时使用默认恢复。

`session.close()` / `ai.close()` 等待拥有的进程树或容器停止后释放占用，保留目录和卷。失联或清理失败不会按 TTL 直接抢占；管理员先检查记录里的容器资源和实际执行环境，确认停止后再恢复占用记录。生产部署需监控此类故障。应用仍需负责 API 鉴权、项目归属、外部 Git 凭据及预览/业务发布。

## 配置与错误

`acp` 可省略：requestTimeout=30000ms、promptTimeout=600000ms、cancelTimeout=5000ms、maxContentBytes=8388608、maxPendingEvents=1024。对应 `HAI_AI_ACP_REQUESTTIMEOUT`、`HAI_AI_ACP_PROMPTTIMEOUT` 等环境变量。CLI 的 `_ai.yml` 和 `.env.example` 由公共配置目录生成这些字段；仅取消需要的配置注释不会自动启动 Agent。

`session.cancel()` 等待原生确认。超时后关闭连接，再报告超时或清理错误。`ai.acp.sessions.close(id)` 对仍在启动或由其他节点占用的会话返回 `ACP_BUSY`。清理失败时由执行环境的拥有节点按原 ID 重试；恢复后的工作由新的会话句柄控制。

错误码：070 Git 缺失；071 普通操作失败；072 参数；073 未登记；074 占用；075 不支持；076 取消；077 超时；078 输出无效/超限；079 状态冲突；080 多工程部分失败；081 已关闭；082 运行环境不可用；083 模型不兼容；084 清理失败。统一前缀 `hai:ai:`。错误不包含原始 stderr、凭据或完整命令行。

## 事件与恢复边界

工具成功后，控制事件仍可能写入失败。按任务回执核对终态和已提交事件，再按业务编号查询工具实际写入。对自注册的 Runner 作业，逐次检查 `context.emit()` 的 `success`，缺少完成事件时不能推断业务写入已回滚。同一个幂等键只能在对应记录保留期间用于找回原任务。未确认实际结果前，不要改用新键重放。

按 `executionId` 找到 `Runner event persistence failed`，核对 `phase`、`errorCode` 和 `databaseErrorCode`。有 `traceId` 时用它关联 RelDB 错误。`stage` 是外置事件暂存步骤，先查 `runner.eventStatus(scope, id)`，确认有待交付事件后再考虑补交。

PostgreSQL 上，同一执行的后台续租、事件写入和结算事务按到达顺序写入。外置发布期间仍可续租。遇到 `55P03` 时，用 `pg_blocking_pids` 和 `pg_stat_activity` 核实阻塞方及其提交等待。其他事务持有的锁仍可能超时。扫尾会跳过锁住的执行并保留资源，后续轮询再核对期限。失租后先查 `unknown` 的实际业务结果。

结算短暂遇锁时，Runner 只重试保存原结果。持续争用会记录 `Managed execution finalization still waiting for a lock`，请按执行 ID 排查阻塞事务。若收到 `Managed execution final state could not be committed`，核对协调行、数据库日志和已有追踪编号。先查持久化终态与业务回执，避免重复提交。

### 外置 Runner 事件

- 默认 `eventStorage.mode: internal`。启用 `external` 前，API 和 Worker 均调用 `runner.init(config, { eventSink })`。`RunnerEventSink.id` 标识同一存储和协议，`kinds` 显式列出自注册作业。受管 ACP 自动选择对外通知，内部 `ready` 保留在 Runner。外置时正文只走宿主端口，跳过 `acpPolicy.publishText`。作业可用 `context.emit(value, { internal: true })` 保留内部记录。禁止按载荷里的 `type` 推断权限。
- `publish(event, signal)` 按 `executionToken + sequence` 去重，复核作用域、执行编号和归属代次。宿主原子提交后返回 `committed`，暂不可用返回 `retry`，同键内容不一致返回 `conflict`。受理和回复分开，审批及表单仍走原接口，重连时复查截止时间和任务状态。私密回答不得进入事件。不要把产品序号当成源序号。
- 可按源序号回读时实现 `read`，严格限定 `after < sequence <= through` 和 `limit`。省略时只可按宿主游标续读，`events`、`eventsPage`、`session.stream` 和 `onEvent` 不可用。用 `scoped.tasks.eventStatus(taskId)` 取得执行标识，结合 `tasks.get` 的归属代次调用 `steer`。仅使用已授权任务回执。
- 查看 `runner.stats()` 的 `delivery` 和 `runner.eventStatus(scope, id)`。挂起后核实宿主记录，按原 `executionToken` 调用 `runner.retryDelivery(scope, id, executionToken)`，只补交事件。切回内置时保留原端口和作业声明，直到旧任务交付、回读和保留期结束。

事件保留原生内容。智能体提供 messageId 时，prompt.text 使用最后一条消息；没有 messageId 时合并本轮收到的文本。HTTP 的 session/new 响应与会话事件是独立通道，早期事件可能稍晚到达；需要严格结果时使用 promptStructured，混入说明或不完整 JSON 会返回失败，不自动截取一个看似合法的对象。

DSH 模型需要容量、输入模态、工具能力与推理声明；reasoning.supported 为 true 时需明确 efforts，false 会映射为原生 reasoningEfforts: false。Codex 原生配置会选择 api-key 认证并使用 Hai Responses provider。

会话绑定、定义删除和工作区修改通过共享 CAS 临界区防止悬空引用；工作路径使用独立占用锁。进程或宿主异常中断后，不自动用 TTL 假定执行者已停止：需运维先核验/终止记录中的执行资源，再修复遗留占用；正常 close 后可直接 resume。框架不将 Git worktree 当成安全沙箱。
