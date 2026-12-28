# hai-vecdb — 详细用法

> `@h-ai/vecdb` 提供统一的向量数据库操作接口，支持 LanceDB、pgvector、Qdrant、Chroma，包含集合管理和向量 CRUD/搜索。

## 运行环境

pgvector 在 `vector` 列注释写入 `hai.vecdb.metric=<metric>`。`collection.info()` 和 `vector.search()` 从该注释读取距离度量。缺少有效注释时返回 `CONFIG_ERROR`。连接的默认度量只用于创建集合。

> ⚠️ **服务端模块（Node.js only）。** 浏览器端不直接操作向量数据库，通过 `@h-ai/ai` 的 API 端点间接使用（如 RAG 检索、知识库查询）。

## 适用场景

- 新增或修改向量数据库访问逻辑（集合管理/向量插入/搜索）
- 接入不同向量数据库后端（LanceDB / pgvector / Qdrant / Chroma）
- 基于 `HaiVecdbError` 做错误分支处理
- 构建 RAG、语义搜索、知识库等 AI 场景

## 使用步骤

### 1. 配置

```yaml
# config/_vecdb.yml

# LanceDB（默认，嵌入式本地存储）
type: lancedb
path: ./data/vecdb

# pgvector
# type: pgvector
# url: ${HAI_VECDB_URL}
# database: mydb
# indexType: hnsw
# tablePrefix: vec_

# Qdrant（服务端 1.10.0+，使用 Query API）
# type: qdrant
# url: http://localhost:6333
# apiKey: ''

# Chroma（嵌入式：提供 path 且无 url 时自动拉起本地 `chroma run` 服务并持久化）
# type: chroma
# path: ./data/chroma
# Chroma（直连已有服务，不拉起进程）
# type: chroma
# url: http://localhost:8000
# apiKey: ''
# serverCommand: chroma      # 嵌入式服务端命令，默认 chroma；需独立安装服务端 CLI
# startupTimeout: 30000      # 嵌入式服务就绪等待超时（毫秒）
operationLog:
  read: false # collection.exists/info/list, vector.search/count
  write: false # collection.create/drop, vector.insert/upsert/delete
  maxLength: 1000
```

约定环境变量优先于 YAML，例如 `HAI_VECDB_URL`、`HAI_VECDB_APIKEY`、`HAI_VECDB_OPERATIONLOG_READ`。

`operationLog` 的读写开关默认关闭。开启后，在集合或向量操作前以 `debug` 写出安全摘要，由 `HAI_CORE_LOGGING_LEVEL` 过滤。摘要包含操作类型、条数、维度、topK 或是否有过滤条件。`maxLength` 限制摘要字符数，`0` 省略摘要。

pgvector 在当前 PostgreSQL schema 创建集合表。读写按 `search_path` 解析表名，列表返回按该路径可见且当前角色有权限的表。为共享集合的实例设置相同的 `search_path`，以应用角色核对 `SHOW search_path` 和 `vecdb.collection.list()`。表名是字面 `tablePrefix` 加集合名，下划线和百分号按普通字符匹配。拼接后的表名按数据库编码计算字节数，超过服务器的 `max_identifier_length`（通常为 63）时返回 `CONFIG_ERROR`。

### 2. 初始化与关闭

```typescript
import { core } from '@h-ai/core'
import { VecdbConfigSchema, vecdb } from '@h-ai/vecdb'

// 用 VecdbConfigSchema 校验已装入的向量库配置。成功 data 是已校验设置，失败读取 error。
const config = core.config.validate('vecdb', VecdbConfigSchema)
if (!config.success) throw new Error(config.error.message)
// 用校验后的设置连接已选后端。成功后向量操作可用且无 data，失败读取 error。
const initialized = await vecdb.init(config.data)
if (!initialized.success) throw new Error(initialized.error.message)
// ... 使用向量数据库
// 无参数释放当前向量库连接，成功无 data，清理失败由下方抛出。
const closeResult = await vecdb.close()
if (!closeResult.success) {
  throw new Error(closeResult.error.message)
}
```

`vecdb.config` 返回脱敏配置快照，其中连接字符串中的凭据、独立 `password` 和 `apiKey` 都会被脱敏。

已有连接时，`init` 先校验新配置和部署环境。校验失败返回 `CONFIG_ERROR`，已有连接仍可用。校验成功后才清理旧资源并尝试连接新后端。pgvector 的空闲连接断开后会由连接池移除，后续请求按需建立连接。故障期间的操作仍可能失败。

### 3. 选择操作接口

| 接口       | 用途                         | 入口               |
| ---------- | ---------------------------- | ------------------ |
| collection | 集合创建/删除/查询/判断存在  | `vecdb.collection` |
| vector     | 向量写入、删除、搜索、计数和分页扫描 ID | `vecdb.vector`     |

## 核心 API

### 集合操作 — `vecdb.collection`

| 方法     | 签名                                  | 说明             |
| -------- | ------------------------------------- | ---------------- |
| `create` | `(name, options) => HaiResult<void>`  | 创建集合         |
| `drop`   | `(name) => HaiResult<void>`           | 删除集合         |
| `exists` | `(name) => HaiResult<boolean>`        | 判断集合是否存在 |
| `info`   | `(name) => HaiResult<CollectionInfo>` | 获取集合信息     |
| `list`   | `() => HaiResult<string[]>`           | 列出所有集合     |

> 所有方法均返回 `Promise<HaiResult<T>>`，上表省略异步与错误类型。

```typescript
// 创建集合（指定维度和度量）
// 创建 docs 的 1536 维余弦集合。成功无 data，重名或后端失败读取 error。
await vecdb.collection.create('docs', { dimension: 1536, metric: 'cosine' })

// 查询集合信息
// 按集合名读取维度、度量和文档数，成功 data 是元数据，失败读取 error。
const info = await vecdb.collection.info('docs')
if (info.success) {
  // info.data => { name, dimension, metric, count }
}

// 列出所有集合
// 不传参数列出当前集合名，成功 data 包含已建立的 docs，查询失败读取 error。
const list = await vecdb.collection.list()
```

**CollectionCreateOptions**：

```typescript
interface CollectionCreateOptions {
  dimension: number // 向量维度（必填）
  metric?: 'cosine' | 'euclidean' | 'dot' // 距离度量（默认 cosine）
}
```

pgvector 在同一个事务内建表、建向量索引并保存列的 metric 注释。建索引失败会回滚本次建表。Chroma、pgvector 和 Qdrant 并发创建同名集合时，后续创建调用返回 `COLLECTION_ALREADY_EXISTS`。使用共享集合前核对其维度和度量。Qdrant 删除不存在的集合会返回 `COLLECTION_NOT_FOUND`。

Chroma 集合的 `collection.info()` 和 `vector.search()` 以原生索引定义中的度量为准，仅在集合元数据中设置度量会返回 `CONFIG_ERROR`。通过 Chroma 原生接口创建的集合，`collection.info()` 在写入第一条向量前返回维度 0。首次写入后使用服务端保存的维度，删空文档后维度仍保留。通过 VecDB 创建集合时显式传入 `options.dimension`。Chroma 与 LanceDB 每个命中都必须有有限的距离，缺失或无效时返回 `QUERY_FAILED`。距离为零是有效结果。

LanceDB 将向量维度存于 Arrow 固定长度 vector 字段，将集合 metric 存于同一 schema 的 metadata；空表也可正确恢复。`collection.create` 中的 metric 优先于连接配置，连接 metric 仅是新集合的默认值。重启或更换默认值不会改变已有集合。每次操作读取持久 schema，并检查其它连接的提交；缺少有效集合定义时返回 `CONFIG_ERROR`，不探测假向量或猜测 metric。导入已有文档时，先创建带完整维度和距离度量的集合。

LanceDB 是嵌入式本地文件后端。只有访问相同持久目录、且底层文件系统支持 LanceDB 并发提交的进程才能共享数据；不同节点各自的同名本地路径互不共享。分布式服务优先选择 pgvector、Qdrant 或 Chroma 服务端。AI Knowledge 的 reldb 与 vecdb 都须持久化并指向同一业务数据集，替换 embedding 维度时须重建匹配的集合。

搜索始终使用集合 metric，`euclidean` 映射 LanceDB 的 `l2`。`score` 延续公开 API 的 0–1、越大越相似约定：cosine 为 `clamp(1 - distance / 2, 0, 1)`；euclidean 为 `1 / (1 + squaredL2)`；dot 为 `sigmoid(dotProduct)`，用于保持内积排序而非概率。`minScore` 在该转换后过滤；不同 metric/后端的阈值不应视为通用校准值。

LanceDB 原子写入的验证基线为 `@lancedb/lancedb 0.40.0 / Lance 13`。新集合在初始 Arrow schema 声明 id 为非空的 Lance 非强制主键。insert/upsert 均使用原生 merge，按 id 处理键冲突。依据：[Lance 13 table format](https://github.com/lance-format/lance/blob/v13.0.0/docs/src/format/table/index.md#unenforced-primary-key)、[Lance 13 transaction](https://github.com/lance-format/lance/blob/v13.0.0/protos/transaction.proto)、[Node binding 0.40.0](https://github.com/lancedb/lancedb/blob/v0.40.0/nodejs/lancedb/table.ts)。

LanceDB 的 `insert` 仅插入新 ID，已有 ID 保留不覆盖；`upsert` 新增或整体替换。同批重复 ID、缺失 merge 能力/持久主键均返回 `CONFIG_ERROR`，不执行写入。导入记录时，选择带持久主键的目标集合。每个 merge 独立原子提交；并发胜者由提交顺序决定，不提供多个 merge 或 reldb/vecdb 间的共同事务。框架不会回退到 delete/add；写入结果不明时按 ID 核对。直接使用原生 add 的外部写入会绕过该保护，不属于本接口保证。

LanceDB 使用 Arrow JSON 元数据列保存嵌套 JSON 对象。`insert` 和 `upsert` 使用 Arrow JSON schema 写入，搜索把元数据还原为对象。缺少 Arrow JSON 元数据列时，写入和搜索均返回 `CONFIG_ERROR`，即使搜索未指定 `filter`。依据：[Lance 13 JSON UDF](https://github.com/lance-format/lance/blob/v13.0.0/rust/lance-datafusion/src/udf/json.rs)、[Node 0.40.0 JSON field](https://github.com/lancedb/lancedb/blob/v0.40.0/nodejs/lancedb/arrow.ts)。

LanceDB filter 只支持顶层字面量键的 AND 精确匹配，值为 string/有限 number/boolean/null；例如 `{ tenant: 'acme', page: 1, active: true, removedAt: null }`。数字/布尔不匹配同形字符串；null 只匹配显式 JSON null，不匹配缺失键。引号、反斜线、百分号、下划线均为字面量，点/括号不解释为嵌套路径。空对象不筛选；对象、数组、undefined、非有限数值返回 CONFIG_ERROR，不能忽略条件重试。过滤在向量 topK 前执行，随后应用 minScore；其它 Provider 沿用原生约束，不保证同样的 null、复杂值和路径语义。

导入现有文档时，暂停来源集合写入并备份目录。导出 ID、向量、正文和元数据，通过 `vecdb.collection.create()` 创建目标集合。若继续使用原向量，请使用来源集合的维度和度量。处理重复 ID 后通过 `upsert` 分小批写入，每批检查 `success`。使用 `collection.info()`、`vector.count()` 和已知文档的带筛选搜索验证，再切换读写目标。按应用的回退周期保留备份和来源集合。

### 向量操作 — `vecdb.vector`

| 方法     | 签名                                                          | 说明          |
| -------- | ------------------------------------------------------------- | ------------- |
| `insert` | `(collection, documents) => HaiResult<void>`                  | 批量插入，已有 ID 的处理见下文 |
| `upsert` | `(collection, documents) => HaiResult<void>`                  | 批量更新/插入 |
| `delete` | `(collection, ids) => HaiResult<void>`                        | 按 ID 删除    |
| `search` | `(collection, vector, options?) => HaiResult<VectorSearchResult[]>` | 向量搜索      |
| `count`  | `(collection) => HaiResult<number>`                           | 文档计数      |
| `scan`   | `(collection, options?) => HaiResult<VectorScanPage>`          | 分页读取文档 ID |

> 所有方法均返回 `Promise<HaiResult<T>>`，上表省略异步与错误类型。

对已经存在的同一个 ID 再调用 `insert`，LanceDB 和 Chroma 保留旧文档并返回成功，pgvector 拒绝整批并返回 `INSERT_FAILED`，Qdrant 覆盖旧文档并返回成功。LanceDB 在同一批次出现重复 ID 时返回 `CONFIG_ERROR`。更新文档用 `upsert`。参见 [Chroma add 行为](https://docs.trychroma.com/docs/collections/add-data#behaviors)。

```typescript
import { type VectorSearchResult, vecdb } from '@h-ai/vecdb'

// 由应用提供同维度的 embedding、embedding2、queryVector 和 newEmbedding。
// 将调用方准备的两个同维向量和文档字段写入 docs。成功无 data，维度或存储失败读取 error。
await vecdb.vector.insert('docs', [
  { id: 'doc-1', vector: embedding, content: '文档内容', metadata: { source: 'wiki' } },
  { id: 'doc-2', vector: embedding2, content: '另一段内容' },
])

// 向量搜索（返回相似度排序结果）
// 传查询向量，筛选来源 wiki 且分数至少 0.7 的最多十条。成功 data 为命中数组，失败读取 error。
const result = await vecdb.vector.search('docs', queryVector, {
  topK: 10,
  minScore: 0.7,
  filter: { source: 'wiki' },
})
if (result.success) {
  const matches: VectorSearchResult[] = result.data
  for (const item of matches) {
    // item => { id, score, content, metadata }
  }
}

// 更新已有文档（按 id 匹配）
// 按 doc-1 写入新向量和正文，已有则更新。成功无 data，失败读取 error。
await vecdb.vector.upsert('docs', [
  { id: 'doc-1', vector: newEmbedding, content: '更新后的内容' },
])

// 删除
// 传两个明确的文档 ID 删除对应记录。成功无 data，失败读取 error。
await vecdb.vector.delete('docs', ['doc-1', 'doc-2'])

// 输入集合名和页大小，成功时返回 data.items（仅文档 ID）及可选的 data.nextCursor。
// 从 docs 首页枚举最多 32 个 ID，成功 data 含 items 及可选游标，失败读取 error。
const page = await vecdb.vector.scan('docs', { limit: 32 })
// 当 data.nextCursor 存在时，把它传给同一集合，输出下一页文档 ID 和可选的后续游标。
if (page.success && page.data.nextCursor !== undefined) {
  // 传上一页游标继续读取同一集合，成功 data 为下一页 ID 和可选后续游标，失败读取 error。
  const nextPage = await vecdb.vector.scan('docs', { cursor: page.data.nextCursor, limit: 32 })
}
```

> 空批量 `insert/upsert/delete` 会被视为 no-op；写入与搜索会校验向量维度，不匹配时返回 `HaiVecdbError.DIMENSION_MISMATCH`。Qdrant `collection.exists()` 仅在 404 时返回 `false`，网络异常会返回查询错误而不是误判不存在。

Qdrant `insert/upsert/delete` 等待服务端应用完成（wait:true）才返回成功，`vector.count` 请求所有点的精确计数。`search` 和 `scan` 使用同一文档 ID 条件，无法映射回 VecDB 文档 ID 的原生点保留在集合中，而且不占用搜索 `topK`。搜索达到候选上限仍无法确认所需结果时返回 `QUERY_FAILED`。多次操作之间没有事务；Knowledge 在此基础上使用共享版本清单发布与补偿。

> Chroma 在 Node 端只有 HTTP 客户端（无进程内嵌入式）。嵌入式模式（提供 `path` 且无 `url`）下 `vecdb.init` 通过 `serverCommand`（默认 `chroma`）拉起本地服务，`vecdb.close` 时关闭进程；npm `chromadb` 提供客户端，服务端 CLI 需另行安装。服务命令不可用或就绪超时时 `init` 返回 `HaiVecdbError.CONNECTION_FAILED`。

Chroma 直连 `url` 仅支持 HTTP(S) 根端点，优先于 `host/port`；URL 不得带凭据、路径前缀、query 或 fragment。无 `url` 时 `host/port` 使用 HTTP。可选 `apiKey` 以 `Authorization: Bearer <apiKey>` 发送给采用此协议的自托管服务/网关；远程传输应使用 HTTPS。空串表示未配置，其余值只允许无空白的可打印 ASCII。本接口使用默认 tenant/database，不提供 Chroma Cloud 契约。初始化在心跳后验证数据端点权限，认证/权限失败返回 `CONNECTION_FAILED`，必须先检查 `success` 再执行业务。SDK 参数依据：[chromadb 3.5.0 官方客户端](https://docs.trychroma.com/reference/typescript/client)。

直连初始化总截止为 5 秒，本地服务拉起使用 `startupTimeout`；超时中止候选 HTTP 请求。成功清除初始化 timer，不限制后续业务请求。

Chroma 的 `insert` 和 `upsert` 都在同一个请求内提交向量、正文和有效元数据键清单。应用通过 VecDB 写入后，可以按这些业务键筛选。`upsert` 省略上次写入的键后，VecDB 搜索结果和筛选不再使用该键，Chroma 原生读取可能仍看到对应值。缺少有效清单的记录可出现在无筛选搜索中，返回 ID、分数和可用正文，业务元数据不返回。非空业务筛选不会命中这些记录。`_hai_vecdb_metadata_keys` 由框架维护，`insert` 和 `upsert` 都拒绝应用传入该键。服务需支持数组元数据及 `$contains`、`$not_contains`，已用 Chroma 1.5.5 验证。

Qdrant 使用原生 HTTP 固定 REST 端点，无额外 SDK 依赖；超时 30 秒覆盖完整响应体，响应超过 16 MiB 明确失败。仅支持未命名向量字段的 cosine/euclidean/dot；外部 named-vector/Manhattan 集合的 info/写入/搜索返回 CONFIG_ERROR，不猜测维度或 metric。Chroma 使用 `chromadb 3.5.0` 的真实类型及 metadata/filter 校验，非法输入返回操作错误，不丢弃过滤；content 可省略。各后端的 null 和复杂元数据语义不承诺统一。

**VectorDocument**：

```typescript
interface VectorDocument {
  id: string // 文档唯一标识
  vector: number[] // 向量数据
  content?: string // 文本内容（可选）
  metadata?: Record<string, unknown> // 元数据（可选）
}
```

**VectorSearchOptions**：

搜索的 `filter` 匹配所选集合中每份文档的 `VectorDocument.metadata`。写入时存 `metadata: { tenantId: 'tenant-a' }`，检索时用 `filter: { tenantId: authorizedTenantId }`。跨后端使用顶层字符串等值条件。用于租户或所有者隔离时，先在服务端鉴权，从已验证的权限上下文取筛选值。此条件只约束搜索，写入、删除和扫描分别授权。

```typescript
interface VectorSearchOptions {
  topK?: number // 返回数量（默认 10）
  filter?: Record<string, unknown> // Provider 原生约束；LanceDB 仅支持上述顶层标量 AND 匹配
  minScore?: number // 最低相似度阈值（0-1）
}
```

## 错误码 — `HaiVecdbError`

| 错误码                                    | code            | 说明               |
| ----------------------------------------- | --------------- | ------------------ |
| `HaiVecdbError.CONNECTION_FAILED`         | `hai:vecdb:001` | 连接失败           |
| `HaiVecdbError.QUERY_FAILED`              | `hai:vecdb:002` | 查询失败           |
| `HaiVecdbError.COLLECTION_NOT_FOUND`      | `hai:vecdb:003` | 集合不存在         |
| `HaiVecdbError.COLLECTION_ALREADY_EXISTS` | `hai:vecdb:004` | 集合已存在         |
| `HaiVecdbError.DIMENSION_MISMATCH`        | `hai:vecdb:005` | 向量维度不匹配     |
| `HaiVecdbError.INSERT_FAILED`             | `hai:vecdb:006` | 插入失败           |
| `HaiVecdbError.DELETE_FAILED`             | `hai:vecdb:007` | 删除失败           |
| `HaiVecdbError.UPDATE_FAILED`             | `hai:vecdb:008` | 更新失败           |
| `HaiVecdbError.INDEX_BUILD_FAILED`        | `hai:vecdb:009` | 索引构建失败       |
| `HaiVecdbError.NOT_INITIALIZED`           | `hai:vecdb:010` | 未初始化           |
| `HaiVecdbError.CONFIG_ERROR`              | `hai:vecdb:011` | 配置错误           |
| `HaiVecdbError.UNSUPPORTED_TYPE`          | `hai:vecdb:012` | 不支持的数据库类型 |
| `HaiVecdbError.DRIVER_NOT_FOUND`          | `hai:vecdb:013` | 驱动未安装         |
| `HaiVecdbError.SERIALIZATION_FAILED`      | `hai:vecdb:014` | 序列化失败         |

## 常见模式

### RAG 检索

```typescript
import { ai } from '@h-ai/ai'
import { vecdb } from '@h-ai/vecdb'

// 将查询文本转为向量
// 把用户查询送到已配置的嵌入模型，成功 data 是查询向量，失败原样返回。
const embedResult = await ai.embedding.embedText(query)
if (!embedResult.success)
  return embedResult

// 检索最相似的文档
// 以刚得到的嵌入检索 knowledge，返回分数至少 0.7 的最多五个命中，失败原样返回。
const searchResult = await vecdb.vector.search('knowledge', embedResult.data, {
  topK: 5,
  minScore: 0.7,
})
if (!searchResult.success)
  return searchResult

// 拼接上下文，送入 LLM
const context = searchResult.data.map(r => r.content).join('\n\n')
// 将命中文本作为上下文、原问题作为用户消息。成功 data 为模型响应，推理失败读取 error。
const chatResult = await ai.llm.chat({
  messages: [
    { role: 'system', content: `参考以下资料回答用户问题：\n${context}` },
    { role: 'user', content: query },
  ],
})
```

### 文档入库

```typescript
import { ai } from '@h-ai/ai'
import { datapipe } from '@h-ai/datapipe'
import { vecdb } from '@h-ai/vecdb'

// 清洗 + 分块
// 不传参数创建空构建器，以下依次注册并执行处理步骤。
const pipeline = await datapipe.pipeline()
  // 注册去掉原文 HTML 的清理步骤，返回同一构建器。
  .clean({ removeHtml: true })
  // 注册 Markdown 分块，上限 1000、重叠 100，返回构建器。
  .chunk({ mode: 'markdown', maxSize: 1000, overlap: 100 })
  // 用调用方原文执行步骤。成功 data 含正文和分块，任一步失败原样返回。
  .run(rawText)

if (!pipeline.success)
  return pipeline

// 批量生成嵌入
// 按原顺序传清洗后各块的文字。成功 data 是对应向量数组，失败原样返回。
const embeddings = await ai.embedding.embedBatch(
  pipeline.data.chunks.map(c => c.content),
)
if (!embeddings.success)
  return embeddings

// 批量入库
const docs = pipeline.data.chunks.map((chunk, i) => ({
  id: `doc-${i}`,
  vector: embeddings.data[i],
  content: chunk.content,
  metadata: chunk.metadata,
}))
// 将分块与其对应嵌入组成的文档数组写进 knowledge。成功无 data，写入失败读取 error。
await vecdb.vector.insert('knowledge', docs)
```

### 错误分支处理

```typescript
import { HaiVecdbError, vecdb } from '@h-ai/vecdb'

// 创建默认余弦度量的 1536 维 docs 集合。成功无 data，未初始化、重名及其他失败按下方错误码判断。
const result = await vecdb.collection.create('docs', { dimension: 1536 })
if (!result.success) {
  switch (result.error.code) {
    case HaiVecdbError.COLLECTION_ALREADY_EXISTS.code:
      // 集合已存在，可跳过
      break
    case HaiVecdbError.NOT_INITIALIZED.code:
      // 未初始化，需先 vecdb.init()
      break
    default:
      // 意外错误
      break
  }
}
```

## 相关 Skills

- `hai-ai`：LLM 与 Embedding 能力
- `hai-datapipe`：文本清洗与分块
- `hai-reldb`：关系型数据库（知识库需要同时使用 reldb 存储结构化数据）
- `hai-core`：配置管理、HaiResult 模型

## 生产共享状态

生产使用 Qdrant、pgvector 或远端 Chroma；LanceDB 和嵌入式 Chroma 只用于开发/明确测试。 NODE_ENV 或 HAI_CORE_ENV 为 production 时在初始化成功前检查，只有 HAI_E2E=1/HAI_E2E_MOCK=1 明确测试豁免。不要将租约当作最终写入条件，外部未知效果须按稳定业务键核对。

## 关闭与失败恢复

vecdb.close() 失败后不要把资源视为已释放；error.ext.cleanupPending 表示同一模块仍保有待清理资源。旧操作引用也会返回 NOT_INITIALIZED；重试 close 或 init 的前置清理，不创建并行替代连接。内嵌 Chroma 只有直接子进程 exit 确认后关闭成功，终止信号回执不是退出证明。
