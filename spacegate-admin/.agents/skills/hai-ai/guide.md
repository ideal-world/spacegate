# hai-ai — 详细用法

`@h-ai/ai` 统一提供 LLM、工具、MCP、Embedding、Memory、Retrieval/RAG、Knowledge、Context、File、Rerank、Image、Audio、A2A 与 ACP 能力。工程智能体、工作区和会话见 [ACP 指南](acp.md)，配置与数据库资源合并见 [资源清单](resources.md)。

## 使用边界

- `ai.tools.adapt`、`ai.stream` 是纯函数能力，无需 `ai.init()`。
- `ai.llm`、`ai.embedding`、`ai.memory`、`ai.retrieval`、`ai.rag`、`ai.knowledge`、`ai.context`、`ai.image`、`ai.audio`、`ai.a2a` 需要先 `await ai.init(...)`。
- 开发/显式测试未初始化 reldb/vecdb 时，`ai.init()` 使用临时 Store；关闭/进程退出后丢失。
- `NODE_ENV` 或 `HAI_CORE_ENV=production` 要求共享 Store，内置实现先初始化 PostgreSQL/MySQL 与网络 vecdb；自定义 `AIStoreProvider` 必须如实声明 stateScope=shared，不能把本机后端作为生产共享状态。
- 浏览器端不要直接调用 Node-only 能力；通过 `@h-ai/api-client` 或应用自定义 API/SSE endpoint 代理。
- 公共 API 返回 `HaiResult<T>` 时按 `if (!result.success) return result` 处理；不要用 `try/catch` 包裹正常业务错误。

## 初始化与关闭

`ai.close()` 等待已开始的初始化完成并清理，合并并发关闭；重初始化先清理旧实例，关闭期间不接受新初始化。

```ts
import { ai } from '@h-ai/ai'
import { core } from '@h-ai/core'

// 从 Core 读取已加载的 ai 配置，再据此启用模型。成功无数据；配置或初始化失败时不开始调用。
const init = await ai.init(core.config.get('ai'))
if (!init.success)
  return init

// LLM-only：未初始化 DB 时使用进程内临时 Store
// ... 使用 ai.llm

// 无参关闭 AI 并等待本模块资源释放，包括已接入的自定义 Store。完成时无业务数据。
await ai.close()
```

需要持久化时先校验三份配置，再按依赖顺序初始化。此片段位于应用启动生命周期；应用统一关闭管理器负责释放已获取的依赖，初始化失败时不接收业务请求。

```ts
import { AIConfigSchema, ai } from '@h-ai/ai'
import { core } from '@h-ai/core'
import { ReldbConfigSchema, reldb } from '@h-ai/reldb'
import { VecdbConfigSchema, vecdb } from '@h-ai/vecdb'

// 用 RelDB 的公开 Schema 校验已加载的 db 节点，成功返回可用于 init 的数据库配置。
const databaseConfig = core.config.validate('db', ReldbConfigSchema)
if (!databaseConfig.success)
  return databaseConfig
// 用 VecDB 公开 Schema 校验 vecdb 节点，成功返回校验后的向量配置；失败中止启动。
const vectorConfig = core.config.validate('vecdb', VecdbConfigSchema)
if (!vectorConfig.success)
  return vectorConfig
// 用 AI 公开 Schema 校验 ai 节点，成功返回校验后的 AI 配置；失败不获取依赖连接。
const aiConfig = core.config.validate('ai', AIConfigSchema)
if (!aiConfig.success)
  return aiConfig
// 用第一份校验结果连接关系数据库，成功无数据；失败不启动 VecDB。
const database = await reldb.init(databaseConfig.data)
if (!database.success)
  return database
// 用校验后的 vecdb 配置启动向量数据库，成功无数据；失败不启动 AI。
const vectors = await vecdb.init(vectorConfig.data)
if (!vectors.success)
  return vectors
// 在关系数据库和向量数据库就绪后初始化 AI，成功无数据；模型或 Store 初始化失败原样返回。
return await ai.init(aiConfig.data)
```

应用的关闭生命周期按依赖反序执行。失败时保留下层依赖并报告错误，待修正后重试关闭；业务异常也须进入同一个关闭管理器。

```ts
import { ai } from '@h-ai/ai'
import { reldb } from '@h-ai/reldb'
import { vecdb } from '@h-ai/vecdb'

// 无参关闭 AI 并等待本模块资源释放，包括已接入的自定义 Store。完成时无业务数据。
await ai.close() // AI 按实际 Promise<void> 契约关闭
// AI 结束后无参关闭向量数据库，成功无数据，失败先保留下层 RelDB 供后续清理。
const vectorsClosed = await vecdb.close()
if (!vectorsClosed.success)
  return vectorsClosed
// 向量库已关闭后无参释放关系数据库，返回它独立的清理结果。
return await reldb.close()
```

使用默认 PostgreSQL Store 首次部署到空库时，各节点可以并发启动。节点自动等待表和索引准备完成，结构事务失败后可修正原因并重试 `ai.init`。查看 [存储初始化边界](reference.md) 了解 PostgreSQL 和 MySQL 的失败行为。

自定义存储：

```ts
// 从 Core 读取已加载的 ai 配置并注入宿主 myProvider；成功启用该 Store，失败时查看 HaiResult.error。
await ai.init(core.config.get('ai'), { storeProvider: myProvider })
// 无参关闭 AI 并等待本模块资源释放，包括已接入的自定义 Store。完成时无业务数据。
await ai.close()
```

## 配置要点

LLM 协议使用 `llm.protocol`、`llm.models[].protocol` 和 `tempModel.protocol`，值为 `chat | responses | anthropic`；环境变量使用 `HAI_AI_LLM_PROTOCOL`、`HAI_AI_LLM_MODELS_0_PROTOCOL` 等。

模型条目的 `maxTokens` 和 `temperature` 可覆盖全局默认值，显式聊天请求参数优先。不支持温度的模型可设 `temperature: null`。Anthropic 使用最终服务的根地址，适配器追加 `/v1/messages` 并拒绝重定向。选模需要读取目录时，读取失败会在发出模型请求前结束调用。

```yaml
llm:
  apiKey: ''
  baseUrl: https://api.openai.com/v1
  model: gpt-4o-mini
  protocol: chat # chat（默认）| responses | anthropic——底层协议，对使用方透明
  timeout: 60000
  tempModelCacheTtl: 600000 # 临时模型客户端缓存 TTL（毫秒，默认 10 分钟）
  models: # 可为单个模型指定协议（responses / anthropic）
    - {id: claude, model: claude-3-5-sonnet-latest, protocol: anthropic}
  scenarios:
    chat: fast
    reasoning: strong
    embedding: embed

embedding:
  dimensions: 1536
  batchSize: 100

knowledge:
  collection: hai_ai_knowledge
  dimension: 1536
  chunkOptions:
    mode: markdown
    maxSize: 1500
    overlap: 200

# 可选：Mem0 数据格式适配；仅支持 Qdrant，生产不允许临时回退
memory:
  provider: mem0
  defaultTopK: 10
  # allowEphemeralFallback: true # 仅开发/明确 E2E，生产禁止实际内存回退
```

约定环境变量优先于 YAML，例如 `HAI_AI_LLM_APIKEY`、
`HAI_AI_LLM_BASEURL`、`HAI_AI_LLM_MODEL`。

`ai.config` 是脱敏快照；`apiKey`、`privateKey`、URL 内嵌凭证会被隐藏。

## 常用 API

| 场景          | 首选 API                                                                                                       | 备注                                                                                                                                                         |
| ------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 非流式对话    | `ai.llm.chat({ messages })`                                                                                    | OpenAI 兼容 Chat Completion                                                                                                                                  |
| 流式对话      | `ai.llm.chatStream({ messages })`                                                                              | 返回 `AsyncIterable`                                                                                                                                         |
| 多协议        | 模型 `protocol: chat/responses/anthropic`                                                                           | 底层走 Chat Completions / Responses / Anthropic，公共形状不变                                                                                                |
| 请求取消      | `ai.llm.chat({ messages, signal })`                                                                            | 传 `AbortSignal`，`abort()` 立即停上游生成                                                                                                                   |
| 临时模型      | `ai.llm.chat({ messages, tempModel })`                                                                         | 单次请求级临时端点，客户端按 TTL 缓存                                                                                                                        |
| 工具定义      | `tools.define(...)`                                                                                         | Zod schema 转 JSON Schema；`handler(input, ctx)` 第二参为执行上下文                                                                                          |
| 工具注册      | `registry.register/replace`                                                                                    | `register` 默认拒绝同名并返回 HaiResult；只有 `replace` 可显式替换                                                                                           |
| 工具执行      | `ai.tools.adapt(registry).execute(tc, options)` / `executeAll(...)` | Registry/单次授权必须同时通过；默认串行，支持取消/超时；只有确认无副作用时才 `parallel: true`                                                                |
| MCP 服务      | `ai.createMcpServer(...)`                                                                                         | 按需连接 HTTP/SSE/Stdio transport                                                                                                                            |
| Embedding     | `ai.embedding.embedText(text)`                                                                                 | 批量用 `embedBatch`                                                                                                                                          |
| 记忆          | `ai.memory.extract/recall/injectMemories`                                                                      | `extract(..., { signal })` 可取消整条提取链；用 `objectId` 做主体隔离，`scope` 做业务作用域隔离；scope 隔离越细，`candidateMultiplier` 调大以防漏召回        |
| 记忆作用域    | `ai.memory.scoped({ objectId, scope })`                                                                        | **多租户推荐入口**：所有操作自动绑定 objectId/scope（含归属校验）；`clear` 仅清作用域内                                                                      |
| 记忆管理      | `ai.memory.admin.clearAll({ confirm: true })`                                                                  | 唯一的全局清空入口（需显式确认）；`ai.memory.clear()` 空过滤会被拒绝，防误清全局                                                                             |
| 角色人格      | `ai.persona.save/get/compose`                                                                                  | 定义 AI 身份（systemPrompt + traits），`compose` 组合系统提示词；按 `objectId` 隔离多租户（不传默认 `system` 平台角色），`scope: { personaId }` 关联长期记忆 |
| Retrieval/RAG | `ai.retrieval.retrieve` / `ai.rag.query`                                                                       | Retrieval source 先注册或由配置预置                                                                                                                          |
| Knowledge     | `ai.knowledge.setup/ingest/ask`                                                                                | 入库前会调用 datapipe 清洗分块                                                                                                                               |
| Context       | `ai.context.createManager`                                                                                     | 编排 LLM + Memory + RAG + 压缩；`manager.consolidate()` 把会话固化为长期记忆                                                                                 |
| Context 并发  | `createManager({ scope, concurrency: 'reject' \| 'queue' })`                                                   | 默认单活动生成防消息乱序；活动生成期间新 chat 返回 `CONTEXT_BUSY`（reject）或排队（queue）                                                                   |
| Context 重置  | `await manager.reset({ preserveSystemPrompt?, cancelActiveTurn?, waitForMemoryTasks? })`                       | 异步：终止活动生成、清空消息/摘要/轮次，默认保留系统提示词                                                                                                   |
| 语音识别      | `ai.audio.transcribe` / `transcribeStream`                                                                     | 完整音频返回 `HaiResult`；持续音频输入用 `AudioInputStream` 流式返回临时文本                                                                                 |
| 语音合成      | `ai.audio.synthesize` / `synthesizeStream`                                                                     | `synthesize` 接收字符串。`synthesizeStream` 接收一个 `{ id, text }` 文本段或这些段的异步流，接 LLM 时先分段并分配 ID。完整结果可用 `ai.serializePlayableAudio` 转为浏览器播放负载                         |
| 图片生成      | `ai.image.generate({ prompt, size?, model?, referenceImages? })`                                               | 可选参考图使用字节 + MIME；Provider 协议和临时 URL 下载由模块内部处理                                                                                        |
| A2A           | `ai.a2a.registerExecutor/createHttpHandler`                                                                        | 注册执行器后，以同一个 HTTP 处理器接入 Serv 或 Kit                                                                                                                                       |

## LLM + 工具调用

```ts
import { tools } from '@h-ai/tools'
import { z } from 'zod'

// 创建空注册表，执行授权采用宿主的 canExecuteTool 并检查可信对象 ID 和工具名。
const registry = tools.createRegistry({
  authorize: ({ toolName, context }) => canExecuteTool(context.objectId, toolName),
})
// 定义接收城市的 get_weather 并注册，成功无数据；定义无效抛错，重名注册返回失败。
const registered = registry.register(tools.define({
  name: 'get_weather',
  description: '获取天气',
  parameters: z.object({ city: z.string() }),
  handler: async ({ city }) => ({ city, temperature: 20 }),
}))
if (!registered.success)
  return registered

// 把刚建立的授权注册表适配为模型目录和工具执行器；适配本身不执行工具。
const modelTools = ai.tools.adapt(registry)
const messages: ChatMessage[] = [{ role: 'user', content: '北京天气？' }]
const objectId = 'user-001'
// 无参取模型可见的工具描述，连同北京天气问题发给默认模型；成功可得到工具调用或文本，模型错误停止处理。
let result = await ai.llm.chat({ messages, tools: modelTools.getDefinitions() })

while (result.success && result.data.choices[0]?.finish_reason === 'tool_calls') {
  const assistant = result.data.choices[0].message
  const toolCalls = assistant.tool_calls ?? []
  messages.push(assistant)

  // 用可信 user-001 执行当前 completion 的工具调用，成功返回关联原调用 ID 的消息；拒绝或失败保留结果。
  const toolMessages = await modelTools.executeAll(toolCalls, { objectId })
  if (!toolMessages.success)
    return toolMessages
  messages.push(...toolMessages.data)

  // 重新取工具目录，把新增的助手调用和工具结果一并交给模型续答；成功读取下一次 completion。
  result = await ai.llm.chat({ messages, tools: modelTools.getDefinitions() })
}
```

## 流式处理

```ts
// 无参创建流式分块处理器，初始不含已累计的消息。
const processor = ai.stream.createProcessor()
// 把调用方准备的 messages 交给默认模型，逐项收到 completion 分块；连接或生成失败从流抛出。
for await (const chunk of ai.llm.chatStream({ messages })) {
  // 用当前模型分块更新累计内容，并返回该块的增量；没有正文的增量不写到终端。
  const delta = processor.process(chunk)
  if (delta?.content)
    process.stdout.write(delta.content)
}
// 无参把已累计文本和工具调用组装成最终 assistant 消息。
const message = processor.toAssistantMessage()
```

## 临时模型（tempModel）

单次请求级别绕过配置注册模型，直接指定端点与凭据；适用于运行时动态切换模型、多租户各带凭据。
`chat` / `chatStream` / `ask` / `askStream` 均支持。未指定字段回退全局 LLM 配置 / 环境变量；
请求显式 `max_tokens` / `temperature` 优先于 `tempModel.maxTokens` / `temperature`。
临时客户端按 `apiKey+baseUrl+timeout` 缓存，TTL 默认 10 分钟（`llm.tempModelCacheTtl` 毫秒，可配置），与常驻模型客户端隔离。

```ts
// 向下方临时 Claude 模型发送你好，密钥来自环境。成功返回含 choices 的 completion；临时配置或服务失败则返回错误。
const result = await ai.llm.chat({
  messages: [{ role: 'user', content: '你好' }],
  tempModel: {
    model: 'claude-3-5-sonnet',
    apiKey: process.env.TEMP_MODEL_API_KEY,
    baseUrl: 'https://temp.endpoint/v1',
    maxTokens: 2048, // 可选
    temperature: 0.3, // 可选
    timeout: 30000, // 可选
  },
})

// ask 便捷方法同样支持
// 用环境密钥在这次请求中选临时 gpt-4o 处理提示，成功得到文本字符串，失败在 HaiResult.error。
await ai.llm.ask('翻译这段话', { tempModel: { model: 'gpt-4o', apiKey: process.env.TEMP_MODEL_API_KEY } })
```

## MCP 服务器

```ts
import { ai } from '@h-ai/ai'
import { core } from '@h-ai/core'

// 用名称 my-server 和版本 1.0.0 创建 MCP Server，此时尚未连接传输。
const server = ai.createMcpServer({ name: 'my-server', version: '1.0.0' })
// 登记接收字符串 query 的 search 工具，返回调用方传入查询的文本结果；不合法的注册会抛异常。
server.registerTool('search', {
  description: '搜索',
  inputSchema: { query: z.string() },
}, async ({ query }) => ({
  content: [{ type: 'text', text: `Results for ${query}` }],
}))

// 以 Core UUID 工厂生成会话标识并连接 HTTP 传输，成功后可处理请求，失败拒绝 Promise。
await server.connect(new ai.StreamableHTTPServerTransport({ sessionIdGenerator: core.id.uuid }))
```

## 记忆、RAG 与知识库

`ai.memory.scoped({ objectId })` 要求非空且非纯空白的主体 ID，否则工厂立即抛 `TypeError`，不会创建未绑定实例。公共 `clear({ scope: {} })` 等空范围返回失败；跨主体全清必须调用显式管理员入口。原生记忆的访问统计与更新使用版本 CAS，迟到读取不会复活已删除记录；数据库或向量清理失败通过 HaiResult 返回，不能当作成功。 Memory/Persona 的存储故障返回固定本地化文案，具体原因仅写服务端日志；先检查 result.success。

`memory.provider` 默认为 `native`（推荐），复用 vecdb/reldb/LLM/Embedding 并支持 Mem0 式批量合并。`mem0` 是 Mem0 数据格式适配，复用框架提取与 Embedding，通过原生 HTTP 读写 Qdrant，保留 UUID/payload、主体隔离和既有数据；不运行完整上游引擎。生产拒绝实际内存回退，只有开发或显式 E2E 可配置临时回退。两者提供同一组 `ai.memory.*` 操作。

切换 `native` 与 Mem0 数据格式适配不会自动迁移数据。切换前备份关系库和向量集合，并显式迁移/核对每条记忆的 ID、objectId、scope、元数据及 Embedding 模型/维度；不得把一个后端的数据目录或集合名直接配置为另一个后端并当作迁移完成。

Mem0 的 `update` 原地修改文本与元数据，保持 `id` 和创建时间。候选扫描有界：`list` / `listPage` / 条件 `clear` 最多支持每主体 1000 条原始候选（含过期条目），多取一条探测完整性；超限返回 `MEMORY_LIST_INCOMPLETE`（906），不会伪造 total 或执行部分条件删除。候选完整时按 UTC 日期剔除过期项，再按类型/scope 过滤和分页；仅 `objectId` 的清理使用后端过滤删除，不受列表上限限制。公共空条件清理被拒绝；跨主体全清仅限受信管理员显式 `admin.clearAll({ confirm: true })`。



`add` / `extract` 的写入回执不含完整业务字段，框架写后读取权威记录再返回；并发提取等待全部在途写入结束。若写入或写后读失败，`error.ext.requiresEffectReconciliation=true`，`memoryIds` 保存已知写入 ID（回执丢失时可能为空）。应按主体核对实际记忆后决定恢复，不能盲目重做 add/extract；框架不自动重放。

```ts
// 从 user-001 的相关记忆选择最多五项加入消息，成功返回新消息数组；检索失败保留错误。
const enriched = await ai.memory.injectMemories(messages, { objectId: 'user-001', topK: 5 })
if (!enriched.success)
  return enriched

// 以混合策略处理上一步消息，预算 4000 token；成功返回压缩结果，策略或模型失败保留 error。
const compressed = await ai.compress.tryCompress(enriched.data, { strategy: 'hybrid', maxTokens: 4000 })
if (!compressed.success)
  return compressed

// 从 docs 取最多五个候选回答核心架构问题，成功含答案与引用；检索源或模型失败返回错误。
const answer = await ai.rag.query('核心架构是什么？', { sources: ['docs'], topK: 5 })
```

`tryCompress` 的成功结果一定满足 `compressedTokens <= maxTokens`。如果永久 system 指令、最近消息或最新 user 输入自身已超过预算，会返回 `HaiAIError.CONTEXT_BUDGET_EXCEEDED`；调用方应停止本次模型请求或提高预算，不能继续发送原始超长消息。

给 Retrieval 或 RAG 登记 Knowledge 集合时，检索只读取当前发布版本。撤销后该来源返回空匹配，清理中的向量不会进入回答。

知识库流程：

```ts
// 无参准备默认集合与文档版本清单，成功无数据，失败时不导入。
const setup = await ai.knowledge.setup()
if (!setup.success)
  return setup

// 用 doc-001 导入应用提供的 Markdown 正文，成功发布版本并报告 cleanupPending。
// 默认保留正文缩进。清洗或分块失败时在生成向量前返回 KNOWLEDGE_INGEST_FAILED。
const ingest = await ai.knowledge.ingest({
  documentId: 'doc-001',
  content: markdownText,
  title: '产品手册',
  enableEntityExtraction: true,
})
if (!ingest.success)
  return ingest
if (ingest.data.cleanupPending) {
  // 从第一项起批量核对最多 100 个清单的过期暂存和旧向量，返回清理进度，失败保留错误。
  const repair = await ai.knowledge.repair({ offset: 0, limit: 100 })
  if (!repair.success)
    return repair
  // 大集合继续分页，并将 repair 全页扫描纳入定期维护。
}

// 在默认知识库检索核心架构并生成答案，成功含文本和引用；检索或生成错误由结果返回。
const answer = await ai.knowledge.ask('核心架构是什么？')
```

## Context 管理器

`scope` 必填；共享 scope 用版本化聚合记录保存消息、摘要、owner、轮次和 pending。所有消息、对外 delta 与提交即时持久化。同步 getters 仅返回本管理器最近一次成功读写的独立快照，读取其他节点修改前调用 `await manager.reload()` 或 `restoreManager()`。`save()` 等待本节点记忆提取、刷新快照并同步目录，不能覆盖远端版本。`markTurnSpeaking` 为异步持久化方法。

共享单活动生成租约为存储端时钟30秒，每10秒续租，最终 CAS 同时检查版本、owner 和截止时间。过期生成仅 interrupted，不自动重放 LLM/工具/记忆；manual pending 持久保存，可跨节点/重启按 turnId 提交。相同终态与真实文本重复提交幂等，内容冲突失败。queue 可取消轮询，不保证FIFO。reset 更换共享纪元，删除保留永久墓碑且 scope 不复用。外部 LLM/工具/本地后台记忆不与上下文跨系统原子提交；崩溃后的未知副作用必须由应用核对。

自定义 Store 接入遵守[Context 持久化约束](reference.md#context)，包括最终提交时的版本、存储端时钟和截止条件；不能用一次续租或读前检查替代最终原子判断。

```ts
// 用 user-001/sess-001、混合压缩与记忆设置创建管理器，配置错误不建立会话。
const managerResult = ai.context.createManager({
  scope: { objectId: 'user-001', sessionId: 'sess-001' },
  systemPrompt: '你是一个友好的助手。',
  compress: { auto: true, strategy: 'hybrid', maxTokens: 8000 },
  memory: { enable: true, enableExtract: true },
})
if (!managerResult.success)
  return managerResult

// 向已创建会话发送你好，成功返回模型的一轮回复；生成被拒或上游失败时返回错误。
const reply = await managerResult.data.chat('你好')
// 无参把当前会话写入 Store，成功无业务数据；写入失败不视作已保存。
const saved = await managerResult.data.save()
if (!saved.success)
  return saved
```

### 真实对话状态（Conversation Commit Layer）

`turnCommit: 'manual'` 时，`chat` / `chatStream` 不自动写入生成文本，只返回 `turnId`；由调用方提交**实际发生的内容**（TTS 播放、被打断等场景）。`chatStream` 在调用上游模型前就产出 `turn_started`（事件序列 `turn_started → delta* → done`，中途取消 `→ cancelled`），取消时保留 `turnId` 与已生成文本：

```ts
// 为调用方提供的可信 scope 创建手动提交会话，成功返回管理器；失败不开始流式对话。
const manager = ai.context.createManager({ turnCommit: 'manual', scope })
if (!manager.success)
  return manager
const m = manager.data
const controller = new AbortController()
// 发送指定文本与取消信号，消费分块以及 done/cancelled 事件；模型完成和播放结束需要分别判断。
for await (const ev of m.chatStream('展开讲讲', { signal: controller.signal })) {
  if (ev.type === 'delta')
    feedTts(ev.text)
  else if (ev.type === 'done')
    // 用本轮 ID 提交完整生成文本；仅在完整内容已实际表达时采用，失败结果需由调用方检查。
    await m.commitTurn(ev.turnId) // 完整提交
  else if (ev.type === 'cancelled')
    // 用当前轮次 ID 和宿主提供的已播文本保存打断状态，成功无数据，过期或冲突返回失败。
    await m.interruptTurn(ev.turnId, { text: spokenSoFar }) // 只提交播放出去的部分
}
```

- 只有 `committed` 的内容进入上下文与记忆；`getTurns()` 可观测 `generated` / `committed` / `status`。
- 主持人抢话时可在 `turn_started` / 迭代过程中随时 `interruptTurn`；轮次进入终态后即便上游流恰好正常结束，`chatStream` 也**不会再产出 `done`**，业务层不会误判为正常完成。

## 语音（Audio）

`ai.audio` 提供 ASR/TTS，Provider（OpenAI / MiMo / Qwen / 豆包）作为内部实现，凭据未配置时回退平台环境变量。调用方只表达「音频还是文本、完整还是流式」，不感知 WebSocket / SSE / 厂商事件。LLM 与语音模型确认共用凭据时，可显式设置 `inheritLlmApiKey: true`；该选项默认关闭，避免跨供应商误用密钥。

```yaml
# ai.init 配置片段
audio:
  # 仅当语音服务与 LLM 确认共用同一密钥时启用
  inheritLlmApiKey: true
  models:
    - {id: asr, provider: qwen, model: qwen3-asr-flash-realtime, operations: [transcribe]}
    - {id: tts, provider: qwen, model: qwen3-tts-flash-realtime, operations: [synthesize]}
  transcribeModel: asr
  synthesizeModel: tts
```

```ts
// 完整识别 / 合成（HaiResult）
// 把调用方 WAV 字节交给默认模型做中文识别，成功返回转录文字与元数据；输入或服务失败保留错误。
const t = await ai.audio.transcribe({ audio: { data: wavBytes, format: 'wav' }, language: 'zh' })
if (!t.success)
  return t
// 用 Cherry 音色将欢迎合成为 PCM16，成功含字节与格式，不触发播放；失败返回 error。
const s = await ai.audio.synthesize({ text: '欢迎', voice: 'Cherry', format: 'pcm16' })
if (!s.success)
  return s
```

实时识别时，应用提供已初始化的 `ai`、采集器的 `micChunks` 和界面更新函数 `updateTranscript`。

```ts
// 用采集器的 16 kHz PCM16 分块开启识别流，逐项消费事件；不支持连续输入或上游故障时抛出。
for await (const chunk of ai.audio.transcribeStream({ audio: { chunks: micChunks, format: 'pcm16', sampleRate: 16000 } })) {
  // speech_started 和 speech_stopped 只表示说话状态，只有 transcript 带文本和最终标记。
  if (chunk.type === 'transcript')
    updateTranscript(chunk.text, chunk.final)
}
```

```ts
// 分段合成：稳定 ID 关联文本与音频，支持 AbortSignal 打断
const controller = new AbortController()
// 把 seg-1 的文本送给 Cherry 音色并传入取消信号，逐项收到音频和结束状态；连接故障从流抛出。
for await (const event of ai.audio.synthesizeStream({ text: { id: 'seg-1', text: '欢迎。' }, voice: 'Cherry', signal: controller.signal })) {
  if (event.type === 'segment_started')
    prepareDecoder(event.format, event.sampleRate, event.channels) // 真实输出格式来自服务端解析后的 Provider 输出
  else if (event.type === 'audio')
    await player.write(event.data)
}
```

需要通过 API 返回浏览器可播放的 Base64 音频时，调用 `ai.serializePlayableAudio(result.data)`；该函数会将 `pcm16` 封装为 WAV，并透传 WAV/MP3，`opus` 不支持该转换。

```ts
import { ai } from '@h-ai/ai'

// 将访谈欢迎语交给默认合成配置，成功返回语音字节，服务失败时保留错误。
const synthesized = await ai.audio.synthesize({ text: '欢迎参加访谈。' })
if (!synthesized.success)
  return synthesized

// 把刚合成的字节打包成 Base64 播放负载，PCM16 封为 WAV；不支持的音频格式返回失败。
const playable = ai.serializePlayableAudio(synthesized.data)
if (!playable.success)
  return playable
```

- 流式方法是 `AsyncIterable`，迭代期间的连接/协议/上游错误会终止迭代（抛出），不返回 `HaiResult`。
- `segment_started` 携带服务端解析 Provider 后的真实输出参数（`format` / `sampleRate?` / `channels?`）；播放器据此解码，不按请求参数猜测格式。
- 平台不支持的输入方式（如 OpenAI/MiMo 的持续音频输入）会抛 `AUDIO_UNSUPPORTED_INPUT`，不伪装成实时。
- 浏览器经 `@h-ai/serv` 的语音 WebSocket 访问基础语音能力。`ai.createAudioClient({ url, getTicket })` 使用已登录 HTTP 请求获得的短期一次性票据，IAM access token 留在 HTTP 认证流程。完整音频经 `transcribeStream` 产出单条最终识别，异步分片持续传输。浏览器取消抛出 `AUDIO_CANCELLED`，在 `end` 前断连抛出 `AUDIO_CONNECTION_FAILED`。高级选项由应用服务端处理，详见 [WebSocket 客户端契约](reference.md#浏览器端)。

### 本地 CPU 模型服务

hai-framework 源码仓库提供 `pnpm model <name> --device cpu` 与 `pnpm model:run <name>`，默认优先使用 Podman，可构建/启动 `faster-whisper-large-v3`、`indextts-2.5`、`qwen3-4b`。三套权重均优先从清单锁定的 ModelScope revision 下载并复用容器 volume，Hugging Face 只作回退。Whisper/IndexTTS 仍配置为 `audio.models[].baseUrl`，Qwen3-4B 仍配置为 OpenAI-compatible `llm.models[].baseUrl`；部署位置不进入 Provider 名称。离线部署使用准备权重后的 bundled 镜像。

`model:run` 只发布宿主 `127.0.0.1`；宿主设置 `HAI_MODEL_API_KEY` 时通过引擎环境变量名传入，客户端使用匹配 Bearer，Qwen在进程内映射到 `VLLM_API_KEY`，不能在额外参数中填写密钥。IndexTTS构建每轮需从固定HTTPS端点取得源码树元数据，源码文件可按摘要复用；仓库/缓存父目录须可信，离线目标运行预先完成的镜像。对外生产服务另行配置网络、HTTPS、认证和资源限额。

## 文生图（Image）

`ai.image` 只暴露稳定的提示词、模型别名、像素尺寸、可选参考图和图片字节；OpenAI、Google、Qwen、Seedream 与 Pollinations 的请求结构、鉴权、响应解析和临时 URL 下载均封装在内部 Provider。

```yaml
image:
  maxImageBytes: 20971520 # 单张输出/参考图上限；最大100MiB
  maxImages: 4 # 1–16，URL串行下载；模型timeout覆盖整个生成/下载
  models:
    - {id: free, provider: pollinations, model: zimage}
    - {id: openai, provider: openai, model: gpt-image-2}
    - {id: google, provider: google, model: gemini-3.1-flash-image-preview}
    - {id: qwen, provider: qwen, model: qwen-image-2.0-pro}
    - {id: seedream, provider: seedream, model: doubao-seedream-5-0-260128}
  generateModel: free
```

LLM、Audio、Image 的可选密钥统一使用 `OptionalSecretSchema`：配置中的 YAML `null`、空字符串和纯空白字符串均表示未配置。语音密钥优先级为模型条目 → 启用继承后的 LLM 密钥 → 平台环境变量，业务启动代码不应再遍历配置修补 `apiKey`。

```ts
// 用下方水墨提示、1024×1024 尺寸和宿主的 PNG 参考图生成图像；成功得到图像字节与 MIME，能力或服务失败返回错误。
const image = await ai.image.generate({
  prompt: '水墨风格的未来城市，清晨薄雾',
  size: { width: 1024, height: 1024 },
  referenceImages: [{ data: referenceBytes, mimeType: 'image/png' }],
})
if (!image.success)
  return image
await saveImage(image.data.images[0].data, image.data.images[0].mimeType)
```

- `Pollinations` 提供可免费起步的开发额度，但仍需 API key；不要把“免费额度”描述为匿名或无限调用。
- 应用应通过 `core.init({ configDir: './config', configSchemas: { ai: AIConfigSchema } })` 加载 `_core.yml` / `_ai.yml`，并登记其他所用模块的公开 Schema，再以 `core.config.validate('ai', AIConfigSchema)` 校验并传给 `ai.init`；不要在启动代码中重复拼装模型、端点和超时，也不要传入 `logging` 覆盖 `_core.yml`。
- Pollinations 的 HTTP 402 表示账户余额或该 API Key 的预算耗尽；401 是密钥无效，403 是权限或模型访问被拒。诊断日志记录厂商、模型、状态、上游错误码和请求 ID，不记录密钥、提示词或图片内容。
- Qwen 等返回的临时图片 URL 会在 Provider 内立即下载，公共结果不泄漏易过期 URL。
- 参考图统一使用 `{ data: Uint8Array, mimeType: 'image/...' }`；不要把厂商 URL、multipart 或 Base64 结构泄漏到业务层。
- Provider 请求/响应格式变更时，先更新契约测试，再修改实现。

## SvelteKit API 端点模式

```ts
// 把下方 Chat 逻辑包装为 POST 路由，框架负责统一 HTTP 返回与错误处理。
export const POST = kit.handler(async ({ request }) => {
  // 用 ChatSchema 校验路由收到的请求正文，成功得到 messages 等数据，校验失败不问模型。
  const data = await kit.validate.body(request, ChatSchema)
  // 用请求中已校验的消息调用默认模型，成功含 completion，模型失败由下一分支处理。
  const result = await ai.llm.chat({ messages: data.messages })
  if (!result.success)
    // 把模型错误码与消息转换为路由失败响应，不返回完成数据。
    return kit.response.error(result.error.code, result.error.message)
  // 把成功的 completion 放进标准 HTTP 成功响应。
  return kit.response.ok(result.data)
})
```

## 质量与安全检查

- API Key 只从配置 / 环境变量读取，禁止写死。
- 工具 handler 必须校验输入；用户可见错误走 i18n/错误码。
- 模型输出、Prompt 和检索内容均不可信；不要把用户内容拼入不可覆盖的系统规则。Zod 只保证参数形状，高权限工具还必须在 handler 内校验身份、租户、资源归属和配额。
- 只向模型注册允许自动执行的工具；写操作默认要求业务侧确认或幂等键，不能把“模型请求调用”当作授权。
- 批量导入、批量 embedding 用批量 API，避免 await-in-loop。
- 文件解析/OCR 失败按 `HaiAIError.FILE_*` 返回，不抛业务异常。
- HTML 文件按 HTML 结构解析并迭代提取，script/style 不进入结果，正常正文不截断。`data.text` 仍是文本/Markdown，不是可信 HTML；使用文本绑定或 `MarkdownRenderer`，不能直接交给 `{@html}`。
- 对外发布 A2A 时先初始化 AI 与 IAM，注册业务执行器后创建 HTTP 处理器。执行器从 `getCallerIdentity(context)` 读取有效权限并检查业务数据归属。凭据校验失败返回 401 `A2A_AUTH_FAILED`，校验服务故障返回 503 `A2A_AUTH_UNAVAILABLE`。
- 作为客户端调用 `callRemoteAgent` 只需 `ai.init()`。远端使用受信 HTTP(S) 地址并配置出口策略，凭据单独放在请求头。日志应脱敏 token、API Key、私钥、请求头和查询参数。
- A2A 入站日志保存并重验租约后才执行业务，出站日志在已有有界队列内完成后才发布；日志失败产生 failed/interrupted Task，不重放相同 receipt。日志不是交付回执，按 requiresEffectReconciliation 核对可能已执行的效果；listMessages 失败为安全的 A2A_LIST_MESSAGES_FAILED（984）。
- A2A 任务与事件只有共享 journal 一套权威，不装配旧 TaskStore；push notification 配置和 authenticated extended card RPC 返回 SDK 标准不支持/未配置错误。应用通过公开 executor 接口接入，不导入内部 handler/Store 装配类型。

A2A 使用原生 1.0 协议：JSON-RPC 方法为 `SendMessage` / `SendStreamingMessage` / `GetTask` / `CancelTask` / `SubscribeToTask`。请求的消息 role 使用 `ROLE_USER`；执行器通过 `ai.AgentEvent.message(ai.Message.fromJSON(...))` 或 `ai.AgentEvent.task(ai.Task.fromJSON(...))` 发布事件（从 `@h-ai/ai` 导入 `ai`，`Role` 和 `TaskState` 使用具名导入），文本 Part 的 ProtoJSON 为 `{ text: '...' }`，解码后的 SDK Part 从 `content.$case/value` 读取。SDK 的 `Role` / `TaskState` 为数值枚举，远端调用的 `taskState` 同样返回该枚举；直接 HTTP 响应由 `getAgentCard` / `handleRequest` 完成标准 ProtoJSON 编码，无需调用方了解 SDK oneof。远端调用自定义头按大小写不敏感的同名字段覆盖，并拒绝 HTTP 重定向，避免把认证头转发到其它目标。

Qdrant 版本、候选限制与原子更新见 [Memory](reference.md#memory)。
