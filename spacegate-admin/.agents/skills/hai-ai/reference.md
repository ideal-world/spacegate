# @h-ai/ai reference

本文件承载 `SKILL.md` 中不常用但仍需要保留的 API 参考。优先读取 `SKILL.md`；只有当任务需要完整方法清单、错误码或长示例时再读取本文件。

## 初始化与依赖

开发/显式测试未初始化 reldb/vecdb 时使用临时 Store；两者就绪时使用 DB Provider。`NODE_ENV` 或 `HAI_CORE_ENV=production` 要求 stateScope 为 shared，内置实现必须为 PostgreSQL/MySQL + 网络 vecdb；本地后端初始化失败，自定义 Provider 必须兑现存储时钟、CAS 与最终截止条件。

使用默认 PostgreSQL Store 首次部署到空库时，各节点可同时调用 `ai.init`。结构准备由事务级锁串行协调，失败整笔回滚，修正权限或结构后重试。

MySQL 首次初始化允许多个节点并发建索引：仅接受 mysql2 明确的 ER_DUP_KEYNAME/1061，并重新核对列及顺序、非唯一完整列、升序可见 BTREE 和无表达式；已有同名错误结构仍失败。账户需要建表和 INDEX 权限，元数据读取、权限或其他 DDL 错误使 ai.init 返回 CONFIGURATION_ERROR。返回前等待全部已启动 DDL 结束；MySQL DDL 不回滚，失败保留已创建结构，修复权限/结构后再重试。逐步检查初始化结果，失败不接收业务请求，并逆序关闭 AI、vecdb、reldb。

| 能力 | 是否需要 `ai.init()` | 依赖 |
| --- | --- | --- |
| `ai.tools.adapt` | 否 | `@h-ai/tools` 注册器 |
| `ai.stream` | 否 | 无 |
| `ai.llm` | 是 | OpenAI Chat Completions、OpenAI Responses 或 Anthropic Messages 的模型配置 |
| `ai.embedding` | 是 | LLM/Embedding 模型配置 |
| `ai.memory` | 是 | Store + 可选 Embedding |
| `ai.retrieval` / `ai.rag` | 是 | Embedding + Store |
| `ai.knowledge` | 是 | LLM + Embedding + Store + datapipe |
| `ai.context` | 是 | LLM + Store + 可选 Memory/RAG/Reasoning |
| `ai.a2a` | 是 | 接收请求需本地 executor；调用远端无需注册 executor |

使用 `await ai.close()` 停止接单，按顺序释放 A2A、ACP、注册表和存储。任一步骤失败时保留宿主依赖，再次调用 `ai.close()` 或用有效配置初始化，从失败步骤重试。

重初始化先校验新配置和存储要求。校验失败时仍可使用当前实例。

## LLM

当模型的 `protocol` 为 `responses` 时，`chat` 和 `chatStream` 保留用户消息中 URL 或 Base64 Data URL 图片与文本的顺序。图片 `detail` 缺省为 `auto`。`response_format` 的 `json_object` 及带 `schema` 的 `json_schema` 都会转换到 Responses 请求的 `text.format`。

调用中的 `tempModel` 优先。普通调用显式传入 `model` 时优先匹配模型条目 ID。省略后按聊天场景选择模型和协议。Anthropic 和 Responses 流会报告工具调用、完成原因与供应商提供的用量，缺少终态时在迭代中抛错。历史查询与会话列表需要非空主体 ID。

| 方法 | 说明 |
| --- | --- |
| `chat(options)` | 非流式 Chat Completion |
| `chatStream(options)` | 流式 Chat Completion |
| `ask(query, options?)` | 返回纯文本的简易问答 |
| `askStream(query, options?)` | 流式纯文本问答 |
| `listModels()` | 查询可用模型 |
| `getHistory(scope, options?)` | 查询会话历史 |
| `listSessions(objectId)` | 查询主体会话 |

```ts
// 让配置 ID 为 fast 的模型按翻译助手提示处理你好世界。成功从 choices 读取译文，模型或请求失败时读取 error。
const result = await ai.llm.chat({
  model: 'fast',
  messages: [
    { role: 'system', content: '你是一个翻译助手' },
    { role: 'user', content: '你好世界' },
  ],
})
if (result.success) {
  const reply = result.data.choices[0]?.message.content ?? ''
}
```

## Tools

工具通过 `@h-ai/tools` 的 `tools.define/createRegistry` 定义和注册，无需初始化。直接业务调用使用 `registry.execute(name, input, options?)`，返回中立业务结果。

`ai.tools.adapt(registry)` 将同一注册器适配为模型工具定义和调用消息。返回的 `modelTools.getDefinitions()` 用于 LLM 请求，`modelTools.execute(toolCall, options?)` / `executeAll(toolCalls, options?)` 负责 JSON 编解码；业务校验、授权、超时和取消均经过原注册器。适配器不维护第二份工具集合。

另接入 `@h-ai/tools` 时，用已交付的 `hai-tools` 核对注册、权限与多节点边界。

## MCP

### 独立服务器

```ts
// 创建名为 my-server、版本 1.0.0 的 MCP Server，用于登记静态资源。
const mcp = ai.createMcpServer({ name: 'my-server', version: '1.0.0' })
// 把应用配置处理器登记到 config://app；查询该 URI 时返回正文，登记错误抛出。
mcp.registerResource('config', 'config://app', { description: '应用配置' }, async uri => ({
  contents: [{ uri: uri.href, text: '{}' }],
}))
// 创建并连接标准输入输出传输，成功后接收协议消息，连接错误拒绝 Promise。
await mcp.connect(new ai.StdioServerTransport())
```

### `ai.mcp`

这是进程内注册表，不会自动绑定独立 MCP Server 的 transport。工具注册时编译 JSON Schema、调用时校验输入；非法输入不执行 handler。资源必须恰好含 text/blob 之一；提示词必填参数必须是自身字符串属性，输出使用 SDK 消息类型（含 image/audio）。同名注册覆盖，缺失 requestId 自动补 UUID。调用接口类型为 `MCPOperations`。处理器失败时可以在服务端用 `error.cause` 排查原始异常，公开消息使用固定本地化说明。

| 方法 | 说明 |
| --- | --- |
| `registerTool(definition, handler)` | 注册内置工具 |
| `callTool(name, args, context?)` | 调用工具 |
| `registerResource(resource, handler)` | 注册资源 |
| `readResource(uri)` | 读取资源 |
| `registerPrompt(prompt, handler)` | 注册提示词 |
| `getPrompt(name, args)` | 生成提示词消息 |

## Embedding

Embedding OpenAI 客户端按 `apiKey + baseURL + timeout` 缓存；同一 key 指向不同网关时不会复用错误客户端。

| 方法 | 说明 |
| --- | --- |
| `embed(request)` | 支持单条/批量输入 |
| `embedText(text)` | 返回单条向量 |
| `embedBatch(texts)` | 返回向量数组 |

## Memory

| 方法 | 说明 |
| --- | --- |
| `extract(messages, options?)` | 从对话提取记忆并存储；`options.signal` 可取消事实抽取及 native 对账调用 |
| `add(entry)` | 手动添加记忆 |
| `get(memoryId, accessScope?)` / `update(memoryId, updates, accessScope?)` | 读取/更新（传 `accessScope: { objectId, scope? }` 做归属校验，不匹配→ `MEMORY_NOT_FOUND`） |
| `recall(query, options?)` | 检索相关记忆 |
| `injectMemories(messages, options?)` | 注入 system 记忆上下文 |
| `remove(memoryId, accessScope?)` / `clear(options?)` | 删除（`accessScope` 同上） |
| `list(options?)` / `listPage(options?)` | 列表/分页 |

推荐所有记忆操作带 `objectId`，避免不同用户或 Agent 混写。

Memory 后端通过 `memory.provider` 选择：

- `native`（默认）：HAI 原生引擎，复用 vecdb/reldb/LLM/Embedding。`extract` 采用 Mem0 式批量合并（ADD/UPDATE/DELETE/NONE + `category`）；`maxEntriesPerObject`（单主体配额）/`maxEntriesGlobal`（全局上限）/`recencyDecay`/`embeddingEnabled`/`writebackRelatedTopK` 作用于此后端；淘汰按 `objectId` 分区。
- 默认关系数据库 Store 在同一事务提交原生记忆和待同步操作。`add`、`update`、`remove` 成功即关系数据已生效，向量后台同步。向量服务失败后分批重试，进程重启或其他共享节点接手时继续处理。检索只使用当前关系记录，已删除的记录立即不可见。应用无需为向量同步再次提交业务写入，关闭时先 `await ai.close()` 再关闭 RelDB 和 VecDB。
- 原生记忆通过 `memory.vectorNamespace`（默认 `default`）绑定关系库和专用向量集合。共用 Qdrant 的独立应用各自使用关系库，同应用各节点共享两种存储和同一命名空间。首次写入向量时创建专用集合。后台在专用集合中清理失去关系归属的向量，并在重启时恢复同步和巡检。关系库备份若用于启动独立副本，应另配向量后端。
- **`mem0`（数据格式适配）**：框架负责提取与 Embedding，通过原生 HTTP 读写 Qdrant 的 Mem0 UUID/payload 格式，可读取既有数据；不运行完整上游引擎、遥测或历史数据库。仅映射带完整连接参数的 Qdrant。生产（`NODE_ENV` 或 `HAI_CORE_ENV=production`）拒绝临时回退；开发或明确 E2E 可显式使用 `memory.allowEphemeralFallback: true`。其它持久化后端选择 `native`。
- 两者对外 API（extract/recall/injectMemories/add/update/get/remove/list/listPage/clear）完全一致；`objectId` 隔离不同主体的记忆，`scope`（key-value）用于业务作用域隔离（recall/list/listPage/clear 均严格过滤）。mem0 后端 `extract` 在框架层分类打分后直接写入格式存储（保留 `hai_type`/`hai_importance`），`recall` 支持 `types`/`recencyWeight`，与 native 一致；Mem0 的 `update` 原地修改文本与元数据，保持 `id` 和创建时间。候选扫描有界：`list` / `listPage` / 条件 `clear` 最多支持每主体 1000 条原始候选（含过期条目），多取一条探测完整性；超限返回 `MEMORY_LIST_INCOMPLETE`（906），不会伪造 total 或执行部分条件删除。候选完整时按 UTC 日期剔除过期项，再按类型/scope 过滤和分页；仅 `objectId` 的清理使用后端过滤删除，不受列表上限限制。公共空条件清理被拒绝；跨主体全清仅限受信管理员显式 `admin.clearAll({ confirm: true })`。




`mem0` 格式后端的 `add` / `extract` 写后读取权威记录再返回；并发提取等待全部在途写入结束。若写入或写后读失败，`error.ext.requiresEffectReconciliation=true`，`memoryIds` 保存已知写入 ID（回执丢失时可能为空）。应按主体核对实际记忆后决定是否再次提交 add/extract。

Mem0 格式存储与 VecDB 的 Qdrant Provider 均使用原生 HTTP，无需额外 SDK。固定 REST 请求使用 `query`，路径段编码；30 秒超时覆盖完整响应体，响应超过 16 MiB 明确失败。写入和删除等待 `wait=true` 的实际完成回执。列表和条件清理最多核对每主体 1000 条原始候选（包括过期项），超限返回 `MEMORY_LIST_INCOMPLETE`，不执行部分条件删除；仅按主体清理不受此列表上限限制。

Qdrant 格式后端要求 1.19 或更新版本，并拒绝 HTTP 重定向。更新使用服务端 `update_only` 与主体/版本条件，同一次原子写入拒绝已删除或已被其它写入更新的条目；迟到更新不会复活删除记录。写后版本核对失败仍需按已有回执核对实际效果。

## Retrieval / RAG

```ts
// 登记 docs 对应 doc_vectors 的检索来源，默认取五项并应用 0.7 阈值；成功无数据，ID 重复返回失败。
await ai.retrieval.addSource({
  id: 'docs',
  name: '产品文档',
  collection: 'doc_vectors',
  topK: 5,
  minScore: 0.7,
})

// 从 docs 获取最多五条候选回答核心架构问题，成功含答案、上下文和引用；无源或模型失败返回错误。
const result = await ai.rag.query('核心架构是什么？', {
  sources: ['docs'],
  topK: 5,
})
```

`retrieve` 并发检索目标来源后按分数合并排序。没有已登记的匹配来源时返回 `RETRIEVAL_SOURCE_NOT_FOUND`。

对于 Knowledge 管理的集合，通用检索和 RAG 使用当前发布版本，已撤销的集合给出空匹配。普通集合直接查询向量。自定义 `KnowledgeStore` 若保留撤销集合或向量，需用可选的 `searchManagedVectors` 为已撤销的集合返回空数组，仅从未受管的集合返回 `undefined`。

## Knowledge

| 方法 | 说明 |
| --- | --- |
| `setup(options?)` | 初始化 collection / 表 / 索引 |
| `ingest(input)` | 文档入库 |
| `ingestFile(input)` | 从文件导入（Node.js） |
| `ingestBatch(inputs, onProgress?)` | 批量导入 |
| `retrieve(query, options?)` | 实体增强检索 |
| `ask(query, options?)` | 知识库问答 |
| `findByEntity(entityName, options?)` | 实体关联文档 |
| `listEntities(options?)` / `listDocuments(options?)` | 列表 |
| `removeDocument(documentId, options?)` | 删除文档和关联 |
| `repair({ collection?, offset?, limit? })` | 有界恢复过期暂存与失败清理，删除集合后也可调用 |

入库链路：clean/chunk → embedding/完整实体提取 → 持久暂存清单 → vecdb upsert → 单文档 CAS 发布完整正文、实体和元数据。每次产生唯一 revision/chunk ID，相同文档并发重建只允许一个 writer；失败保留旧版，短文档重建不显示旧尾块。向量检索只保留当前发布版，切换期间重试，持续冲突或候选扩展超限返回错误。

知识库默认将 `cleanOptions.normalizeWhitespace` 和 `trim` 设为 `false`，保留 Markdown 缩进。只配置 `removeEmails: true` 时仍保留这两个默认值。对需要整理空白的纯文本，可以在单次 `ingest` 时显式开启两项。清洗或分块失败时，`ingest` 在生成向量和发布前停止，返回 `KNOWLEDGE_INGEST_FAILED` 并保留原始错误原因。

知识分块遵循 Datapipe 的单位和硬上限，word 按词计量，其他模式按 Unicode code point 计量。默认 `chunkOptions` 为 `markdown`、`maxSize: 1500`、`overlap: 200`。减小 `maxSize` 时，要确保合并后的 `overlap` 严格小于它。

`ingest` 成功返回 `revision`、`cleanupPending`。后者为 true 表示完整新版已经发布但旧向量删除失败，须检查并安排 repair，不能当作全部清理完成。`setup` 自动扫描前 100 份清单；应用定期分页 repair（offset≥0，limit 1–1000，默认100），根据 processed/total 覆盖全部页。存储端时钟的 5 分钟暂存过期后旧 owner 不能发布；废弃写入的永久补偿墓碑用于反复清理迟到外部写入，不能随日志删除。SQL 与 vecdb 无跨库事务，故障/重启后的清理依赖持久记录及重复扫描。

删除先撤销可见性，清理失败返回错误并保留补偿信息。集合删除保留物理向量集合与代际墓碑，重新 setup 不会恢复旧代数据。默认 Store 的正文/实体来自同一已发布快照；自定义 KnowledgeStore 必须实现相同发布、删除和补偿契约。Qdrant 写入/删除等待应用，候选上限使用精确计数；LanceDB 使用持久主键原子 merge。

使用 LanceDB 时，集合维度与 metric 随 Arrow schema 持久化；连接 metric 只影响新集合。重启后复用同一持久目录，embedding 维数改变时重建匹配集合；多个节点各自的本地路径不会自动共享，分布式 Knowledge 推荐服务端向量后端。

Knowledge `retrieve/ask` 与默认 DB Store 的 filter 透传向量 Provider，校验/查询失败必须传播（Knowledge 为 KNOWLEDGE_RETRIEVE_FAILED，ask 为 RAG_FAILED），不能当作空成功结果。LanceDB 仅支持顶层字面量键的 string/有限 number/boolean/null AND 匹配，例如 `{ tenant: 'acme', active: true }`；null 不匹配缺失字段，对象/数组/undefined 返回错误。过滤在向量 topK 前执行；其它后端的 null/复杂值语义须独立核对。LanceDB 原生 JSON 字段保留嵌套 JSON，但旧 Utf8 metadata 集合必须重建后才能写入或过滤。

## Context

共享轮次、重载与未知结果见 [Context 生命周期](guide.md#context-管理器)。

自定义 `AIRelStore` 必须提供版本化读取、原子 CAS 和存储端 `currentTime()`；普通 save/saveMany 也推进版本。CAS 缺失版本只允许创建，`notAfter` 在最终持久化时用存储端时钟严格检查，存储故障抛错不能当空数据，外层业务边界转为 HaiResult 失败。默认关系存储含 `version` 列；SQLite 仅用于开发/测试，生产使用 PostgreSQL/MySQL 与共享向量服务。

`ai.context.createManager(options)` 同步返回 `HaiResult<ContextManager>`，适合多轮对话；先判断 `success`，再通过 `data` 使用有状态管理器。`restoreManager(scope, options?)` 为异步恢复入口，同样先检查结果。

常用选项：

- `scope: { objectId, sessionId }`（必填）
- `systemPrompt`
- `compress: { auto, strategy, maxTokens, preserveLastN }`
- `memory: { enable, enableExtract, scope, types, minImportance, topK, position, extractionModel, extractionSystemPrompt }`（scope/types 等完整透传给 Memory 的 recall/extract）
- `rag: { enable, sources, topK, minScore }`
- `tools`

常用方法：`addMessage`、`getMessages`、`getTokenUsage`、`chat`、`chatStream`、`save`、`reset`、`flush`（等待后台记忆提取完成，`save` 前自动调用）、`pendingMemoryTasks`（挂起提取任务数）。`chat/chatStream` 支持 `signal` 取消。

flush 对本节点后台提取的异常和失败 HaiResult 返回 MEMORY_EXTRACT_FAILED（含失败数量）；pendingMemoryTasks=0 不保证成功。同轮并发观察者共享结果，返回即确认本批报告，后续只观察新任务，不自动重放未知副作用。save、reset({ waitForMemoryTasks: true })、consolidate 会传播失败并停止后续写入，调用方必须检查 success。

## File / Rerank / Reasoning

- `ai.file.parse({ content, filename, options, signal })`：默认解析保留 OCR 回退。OCR 场景通过模型 ID 选择模型，提示词优先用请求值，其次用 `file.systemPrompt`，最后用内置提示。设置 `options.mode: "local"` 时可独立于 AI 初始化和模型目录运行，支持字节、PDF 页数、DOCX 解压、正文及超时上限。取消、超时或内容非法返回失败。
- `ai.file.parseText(content, filename?)`：直接返回文本。
- `ai.rerank.rerank(request)` / `rerankTexts(query, texts, topN?)`：相关性重排；模型 `timeout` 覆盖响应头与正文读取，超时返回失败结果。
- `ai.reasoning.run(query, options?)` / `runStream(query, options?)`：`react`、`cot`、`plan-execute`。

## Audio

IndexTTS 的 Node HTTP 请求使用同版本 Undici fetch、Agent 和 FormData。模型 timeout 覆盖响应头与正文等待，主动取消为 AUDIO_CANCELLED，超时为 AUDIO_TIMEOUT。按段流式降级完成整段合成后，segment_started 携带响应中的实际采样率和声道。Qwen 与豆包的完整请求使用模型 timeout，提供方拒绝时返回 AUDIO_UPSTREAM_ERROR。

| 方法 | 返回 | 说明 |
| --- | --- | --- |
| `transcribe(request)` | `Promise<HaiResult<TranscriptionResult>>` | 完整音频 → 完整文本 |
| `transcribeStream(request)` | `AsyncIterable<TranscriptionEvent>` | 完整音频或 `AudioInputStream` → `speech_started` / `{type:'transcript',text,final}` / `speech_stopped`（VAD 平台产出语音起止事件） |
| `synthesize(request)` | `Promise<HaiResult<SynthesisResult>>` | 完整文本 → 完整音频 |
| `synthesizeStream(request)` | `AsyncIterable<SynthesisEvent>` | 带 ID 文本段 → `segment_started → audio* → segment_done`，事件均可关联 `segmentId`；`segment_started` 携带服务端解析后的真实 `format` / `sampleRate?` / `channels?` |
| `getCapabilities({ operation, model? })` | `Promise<HaiResult<AudioModelCapabilities>>` | 从当前合并目录读取模型，按操作查询能力分支，操作不匹配时失败 |

- 音频类型：`AudioContent { data: Uint8Array, format: 'pcm16'|'wav'|'mp3'|'opus', sampleRate?, channels? }`；`pcm16` 等裸音频必须传 `sampleRate`。
- 请求可选（识别）：`contextHints?`（热词）/ `timestampGranularities?: ('segment'|'word')[]` / `vad?` / `strictCapabilities?`；结果 `TranscriptionResult { text, language?, durationMs?, segments?[{ id?, text, startMs, endMs, words?, speakerId? }] }`（词级时间戳在 `segments[].words`，毫秒整数）。
- 请求可选（合成）：`instruction?` / `language?` / `speakerReference?: { audio, transcript?, language? }`（谁在说）/ `styleReference?`（怎么说）/ `styleStrength?`（`[0,1]`）/ `speed?`（>1 更快，与 `targetDurationMs` 互斥）/ `targetDurationMs?` + `durationToleranceMs?` / `strictCapabilities?`；结果 `SynthesisResult extends AudioContent { durationMs?, metadata?: { durationMatched?, speed? } }`。均支持 `signal`。
- `strictCapabilities` 为真时请求的高级能力若模型不支持 → 调 Provider 前 `AUDIO_UNSUPPORTED_INPUT`；参数非法（风格强度越界、语速非正、speed 与 targetDurationMs 冲突、durationTolerance 缺 target 等）→ `AUDIO_INVALID_REQUEST`。
- 模型配置：`audio.models: [{ id, provider: 'openai'|'mimo'|'qwen'|'doubao'|'whisper'|'indextts', model, operations: ('transcribe'|'synthesize')[]（至少一项、不重复）, apiKey?, baseUrl?, appKey?, accessKey?, resourceId?, workspaceId? }]`。`provider` 表示调用协议而非部署位置；`whisper`（ASR）/ `indextts`（TTS）可自托管，无 canonical 端点，必须显式配置 `baseUrl`（缺失 → `CONFIGURATION_ERROR`），可无凭据（配 `apiKey` 后按 `Authorization: Bearer` 发送）；云平台缺凭据 → `CONFIGURATION_ERROR`。
- 无原生流式的平台：`whisper` 完整音频降级为最终 `transcript`、持续音频输入 → `AUDIO_UNSUPPORTED_INPUT`；`indextts` 按段完整合成降级、`streamingAudioOutput` 保持 `false`。自托管部署参考框架同版本的 `packages/ai/models/`（优先 ModelScope 下载）。
- 凭据优先级：模型条目 `apiKey` → 显式启用 `audio.inheritLlmApiKey` 后的 LLM `apiKey` → `HAI_AI_AUDIO_<PROVIDER>_APIKEY` 或 `OPENAI_API_KEY` / `MIMO_API_KEY` / `DASHSCOPE_API_KEY` / `VOLC_API_KEY`（豆包旧版控制台额外 `VOLC_APP_KEY` / `VOLC_ACCESS_KEY`）。
- `audio.maxAudioBytes` 默认 10 MiB，限制完整音频、流式识别累计输入和每份参考音频。`audio.maxStreamDurationMs` 默认 5 分钟，包含等待下一段输入的时间。所有请求支持 `signal` 取消。
- Provider 为内部实现，不从根入口导出；不支持的输入方式招 `AUDIO_UNSUPPORTED_INPUT`，不伪装实时。取消 → `AUDIO_CANCELLED`，超时 → `AUDIO_TIMEOUT`，连接失败或 `end` 前异常断连 → `AUDIO_CONNECTION_FAILED`。浏览器客户端（`@h-ai/ai/client`）严格区分正常结束 / 取消 / 异常断连：取消招 `AUDIO_CANCELLED`、`end` 前断连招 `AUDIO_CONNECTION_FAILED`、服务端 error 帧保留其领域错误码，`synthesize` 不把未完成的部分音频当作成功返回。

- 轻量浏览器录音使用 `@h-ai/ai/client` 的 `ai.createAudioRecorder` 管理轨道、快照和分段，取消或页面卸载时调用 `close()`。把完整 Blob 交给 `ai.blobToWav(blob, { maxInputBytes, maxDurationSeconds, overflow: "truncate" })` 后可送现有转写 API。保留应用的转写触发、原件留存与服务端校验。
- 播放负载：`ai.serializePlayableAudio(audio)` 返回 `HaiResult<PlayableAudio>`；`PlayableAudio` 为 `{ audioBase64, format: 'wav'|'mp3', mimeType }`。该函数将 `pcm16` 封装为 WAV，透传 WAV/MP3；`opus` 不支持转换。

用 `await ai.audio.getCapabilities({ operation: 'synthesize' })` 查询当前模型能力。其他节点提交的模型变更在下一次查询时可见。先检查 `success`，再按 `data.synthesize` 选择支持的参数。

## Image

| 方法 | 返回 | 说明 |
| --- | --- | --- |
| `generate(request)` | `Promise<HaiResult<GenerateImageResult>>` | 文本提示词 → 一张或多张已下载的图片字节 |

- 请求：`GenerateImageRequest { prompt, model?, size?: { width, height }, referenceImages?: ReferenceImage[], signal? }`；`ReferenceImage` 为 `{ data: Uint8Array, mimeType: string }`。
- 返回：`GenerateImageResult { images: Array<{ data: Uint8Array, mimeType, width?, height? }> }`。
- 模型配置：`image.models: [{ id, provider: 'openai'|'google'|'qwen'|'seedream'|'pollinations', model, apiKey?, baseUrl?, workspaceId?, timeout? }]`；`image.generateModel` 选择默认模型别名。
- `image.maxImageBytes` 默认 20971520、最大 104857600，限制单张输出或参考图。`image.maxImages` 默认 4、范围 1–16。JSON 成功响应预算为单张 Base64 编码长度乘以最大张数，加 64 KiB 元数据余量，并受 Node 字符串长度上限约束。错误正文最多 64 KiB，URL 串行下载。环境入口为 `HAI_AI_IMAGE_MAXIMAGEBYTES` 和 `HAI_AI_IMAGE_MAXIMAGES`。
- 临时URL仅允许无凭证、默认443公网HTTPS，实际socket DNS候选全部校验并固定使用，私网/回环/链路本地/映射/转换/保留地址拒绝；最多3次重定向且每跳校验，不传认证头/Cookie。baseUrl为可信运维配置，厂商API不跟随重定向。模型timeout默认120000ms覆盖整次生成/下载，signal可取消。
- 输出PNG/JPEG/GIF/WebP须MIME与魔数相符，SVG拒绝；宽高仅为请求/厂商提示，不做完整解码。地址拒绝/超限/超时分别为IMAGE_DOWNLOAD_BLOCKED/IMAGE_TOO_LARGE/IMAGE_TIMEOUT，调用方检查success后再使用。
- 凭据优先使用模型项 `apiKey`，否则回退 `HAI_AI_IMAGE_<PROVIDER>_APIKEY` 或厂商标准环境变量。
- 厂商差异由内部 Provider 消化：OpenAI/Pollinations 的 multipart edits、Google `inlineData`、Qwen/Seedream 的 Data URL 参考图，以及各家 Base64、临时 URL 或二进制响应均归一为图片字节。
- Google 只接受其文档列出的宽高比；Qwen/Seedream 还可能对总像素与边长有限制。业务应提供厂商支持的尺寸预设，不要假设任意像素组合都可用。

## LLM 结构化输出

`ai.llm.generateObject({ schema, messages, model?, systemPrompt?, responseFormat?, schemaName?, maxRepairs?, maxTokens?, preview?, signal? })` 适用于意图分类等需要结构化结果的场景。默认 `responseFormat: 'json_schema'` 向上游发送严格 Schema，仅在此模式使用 `schemaName`，默认 `result`。只支持通用 JSON 模式的 Chat 网关使用 `'json_object'`，框架将 Schema 加入提示词。两种模式的 Schema 都需可以转换为 JSON Schema，本地会等待其中的异步校验。JSON 无效或未通过校验时按 `maxRepairs` 重试，默认再尝试一次。校验函数抛异常或拒绝时返回 `INTERNAL_ERROR`。

配置 `preview: { field, onPrefix }` 时只预览指定顶层字符串，失败尝试以空字符串清除，最终仍返回校验结果。应用自行处理重试时，每次尝试用 `ai.stream.createJsonFieldPreview(field, options)` 和 `push(fragment)` 读取更新后的累计前缀。累计模型输入超限时 `push` 抛出 `RangeError`。

```ts
import { ai } from '@h-ai/ai'
import { z } from 'zod'

// 用下方意图枚举和提问调用 JSON 模式，成功返回本地校验后的 intent；解析或校验重试耗尽时失败。
const result = await ai.llm.generateObject({
  schema: z.object({ intent: z.enum(['question', 'request']) }), // 定义允许的分类。
  messages: [{ role: 'user', content: '如何部署？' }], // 输入待分类文本。
  responseFormat: 'json_object', // 用于只提供通用 JSON 的 Chat 网关。
})
if (result.success) process.stdout.write(result.data.intent) // 示例输出 question。
```

## A2A

| 方法 | 说明 |
| --- | --- |
| `createHttpHandler({ cardPath?, rpcPath?, authenticate })` | 创建 Serv 或 Kit 可挂载的 Agent Card、JSON-RPC 与 SSE 处理器 |
| `registerExecutor(executor)` | 注册 Agent executor |
| `getAgentCard()` | 获取 Agent Card |
| `handleRequest(body, caller?)` | 用可信调用方信息处理 A2A JSON-RPC 请求 |
| `getCallerIdentity(context)` | 执行器从 SDK `RequestContext` 读取调用方标识、Key ID、范围和有效权限 |
| `listMessages(filter)` | 查询 A2A 消息记录 |
| `callRemoteAgent(remoteUrl, message, options?)` | 调用远端 Agent；只依赖 `ai.init()`，不要求本地 executor |

先在 `_ai.yml` 配置 Agent Card 的外部 JSON-RPC URL，初始化 AI 并注册执行器。在 Serv 或 Kit 传入同一形态的 `a2a: ai.a2a.createHttpHandler({ authenticate: { verifyApiKey: key => iam.apiKey.verifyApiKey(key) } })`。Card 默认在 `GET /.well-known/agent-card.json`，RPC 默认在 `POST /a2a`。自定义路径写完整站点路径。第三方调用走 HTTPS，复用宿主的访问控制和限流，并将两个精确路径配置为不使用 Hai 正文信封。 [Serv 使用参考](https://github.com/hai-series/hai-framework/blob/main/docs/usage/function/serv.md#shared-a2a-http) · [Kit 使用参考](https://github.com/hai-series/hai-framework/blob/main/docs/usage/function/kit.md#kit-a2a)

验证器按照 Agent Card 的 `a2a.security.apiKey` 声明读取请求头或查询参数，未声明时使用 `x-api-key` 请求头。自定义认证接收 Fetch `Request`，应返回可信的 `{ agentId }`，拒绝时返回空值并得到 401。匿名须显式传 `authenticate: false`。JSON-RPC 正文上限 2 MiB。SSE 断开只结束当前订阅，调用 `CancelTask` 才请求取消任务。远端客户端调用不依赖服务端配置。可信 `context.agentId` 映射 SDK `user.userName`。

使用 IAM API Key 时，传 `authenticate: { verifyApiKey: key => iam.apiKey.verifyApiKey(key) }`。IAM 核验账户与 Key 后返回当前权限和 Key 范围的交集。订单执行器读取 `ai.a2a.getCallerIdentity(context)`，用 `core.auth.matchPermission('orders:read', caller.permissions ?? [])` 检查授权，再按 `caller.agentId` 查询该合作方的订单。认证失败返回 HTTP 401，认证服务故障返回 503。

A2A journal、context 归属和消息表在 `ai.init()` 阶段初始化；可信 agentId 是身份来源，匿名共用主体，生产须认证。Task 与事件一次 CAS 发布，支持任意节点订阅、真实 owner 取消和 input-required 跨节点续接。同 message ID/内容重试复用同一轮，内容改变或旧轮重试拒绝；取消未确认时同一 Task 拒绝新消息，防止迟到回调影响新一代；失租、绝对期限或 working 状态退出标记 failed/interrupted 与 metadata.haiExecution.requiresEffectReconciliation=true，不自动重放未知副作用。a2a.execution 默认 leaseMs=30000、pollIntervalMs=250、maxExecutionMs=300000；单消息1MiB、journal8MiB、每轮2048事件、每Task256回执、32个reference tasks。listMessages 是服务端管理接口，callerId/contextId/since 不能替代调用授权。外部工具须使用稳定业务幂等键并核对未知结果，SDK异常不向用户暴露驱动凭据。

`callRemoteAgent` 只接受 HTTP(S) 且拒绝 URL 内嵌凭据。该校验不是完整 SSRF 防护：remote URL 若来自外部输入，应用必须先按 origin 白名单过滤，并通过出口代理限制 DNS 重绑定、重定向到私网与云元数据地址。

## 错误码速查

| 分段 | 代表错误 |
| --- | --- |
| `hai:ai:000` | `INTERNAL_ERROR` |
| `hai:ai:010-012` | 初始化：`NOT_INITIALIZED` / `CONFIGURATION_ERROR` / `INIT_IN_PROGRESS` |
| `hai:ai:020-033` | Rerank / File |
| `hai:ai:050-059` | Audio：`AUDIO_INVALID_REQUEST` / `MODEL_NOT_FOUND` / `PROVIDER_NOT_FOUND` / `UNSUPPORTED_INPUT` / `UPSTREAM_ERROR` / `PROTOCOL_ERROR` / `CONNECTION_FAILED` / `TIMEOUT` / `INPUT_TOO_LARGE` / `CANCELLED` |
| `hai:ai:060-068` | Image：`IMAGE_INVALID_REQUEST` / `MODEL_NOT_FOUND` / `PROVIDER_NOT_FOUND` / `UPSTREAM_ERROR` / `PROTOCOL_ERROR` / `CANCELLED` / `DOWNLOAD_BLOCKED` / `TOO_LARGE` / `TIMEOUT` |
| `hai:ai:100-107` | LLM / 历史记录 |
| `hai:ai:200-204` | MCP |
| `hai:ai:300-302` | Embedding |
| `hai:ai:400-405` | Tool（含重复注册、授权拒绝） |
| `hai:ai:500-502` | Reasoning |
| `hai:ai:600-701` | Retrieval / RAG |
| `hai:ai:800-805` | Knowledge |
| `hai:ai:900-906` | Memory |
| `hai:ai:950-971` | Context / Store / Session |
| `hai:ai:980-984` | A2A |

## 浏览器端

浏览器端通过 `@h-ai/api-client` 或自定义 endpoint 访问服务端 AI 能力。使用 serv 默认 AI feature 时，objectId 从可信认证 session 绑定，客户端可省略；其它主体默认拒绝，跨用户管理必须由服务端显式 authorizeObject。聊天/消息写入、历史、会话和记忆均按该主体隔离，sessionId 是主体内的会话标识。浏览器入口不提供 Node 端 `ai` 实例或 `ai.stream`；流式与 A2A 使用应用实际声明的独立契约。

默认 `chats.createCompletion`（`POST /ai/chats/completions`）只返回非流式 `HaiResult<AiChatCompletionData>`，未声明字段（含 `stream: true/false`）在 HTTP 边界拒绝。function `tools` 保留完整嵌套 JSON Schema 与 `strict`，`tool_choice` 支持 auto/none/required/本次定义的函数名。消息按角色校验并保留 name、用户图片、助手 tool_calls；工具结果必须带非空 tool_call_id。应用自行授权执行工具后，将助手调用与对应结果回传。需要流式时定义与 `ai.llm.chatStream()` 匹配的独立 endpoint，不把 stream 填入默认补全请求。

```ts
// 把浏览器已准备的 messages 交给服务端非流式 Chat 接口，成功读 completion，鉴权或模型错误按 HaiResult 处理。
const response = await apiClient.ai.chats.createCompletion({ messages })
// 在服务端会话主体范围按偏好检索最多五条记忆，成功返回匹配项，越权或检索失败返回错误。
const memories = await apiClient.ai.memories.recall({ query: '偏好', topK: 5 })
```

语音：`@h-ai/ai/client` 的 `ai.createAudioClient({ url, getTicket })` 提供 `client.transcribe/transcribeStream/synthesize/synthesizeStream`。`getTicket(request)` 接收本次操作摘要（`operation` / `model`），应通过已登录 HTTP 请求签发与本次操作严格绑定的短期、一次性 Audio ticket（推荐 `iam.ticket.issue({ grant })`）；IAM access token 不进入 WebSocket URL。

把完整音频传给浏览器客户端的 `transcribeStream` 时，客户端使用缓冲识别并产出一条最终结果。异步音频分片使用持续输入。传入 `timestampGranularities`、`vad` 或 `strictCapabilities` 进行识别，或传入 `language`、`speakerReference`、`styleReference`、`styleStrength`、`speed`、`strictCapabilities`、`targetDurationMs` 或 `durationToleranceMs` 进行合成时，客户端在获取票据前抛出 `AUDIO_UNSUPPORTED_INPUT`。需要这些高级选项时在应用服务端使用 Node API。

JSDoc 公开示例使用真实包入口，内部工厂示例标记“模块内部上下文”；应用使用所安装版本的公开类型，并通过本应用已有的类型检查验证使用示例。调用示例须保留 HaiResult 成功检查、受信主体范围、共享 CAS 版本与存储端期限，不将后台 flush 失败或未知外部效果当作成功重试。

SSE：Node 的 ai.stream 解码器支持跨片 LF/CRLF/CR、多行 data，只去冒号后一个空格；无 data 块不派发，空或缺省事件名按 message，id/retry 继承最近有效值，reset 清空连接状态，EOF 不补空行。encodeSSE 允许合法 data 换行并规范化，id/event 换行、id 的 NUL、非负安全整数以外的 retry 显式抛 TypeError/RangeError。真实 Anthropic/MiMo 使用同一内部 UTF-8 reader，退出/取消/协议结束/错误均取消正文并释放 reader；无自动重连/副作用重放。Anthropic 总 timeout 覆盖正文，MiMo 保留每请求独立 timeout。

A2A 使用原生 1.0 协议：JSON-RPC 方法为 `SendMessage` / `SendStreamingMessage` / `GetTask` / `CancelTask` / `SubscribeToTask`。请求的消息 role 使用 `ROLE_USER`；执行器通过 `ai.AgentEvent.message(ai.Message.fromJSON(...))` 或 `ai.AgentEvent.task(ai.Task.fromJSON(...))` 发布事件（从 `@h-ai/ai` 导入 `ai`，`Role` 和 `TaskState` 使用具名导入），文本 Part 的 ProtoJSON 为 `{ text: '...' }`，解码后的 SDK Part 从 `content.$case/value` 读取。SDK 的 `Role` / `TaskState` 为数值枚举，远端调用的 `taskState` 同样返回该枚举；直接 HTTP 响应由 `getAgentCard` / `handleRequest` 完成标准 ProtoJSON 编码，无需调用方了解 SDK oneof。
