# hai-datapipe 参考

> `@h-ai/datapipe` 提供文本清洗（clean）、多模式分块（chunk）和可组合管线（pipeline），纯函数模块，无需初始化。

## 运行环境

> **服务端模块（Node.js only）。** 通常在 AI 知识库入库或文档预处理场景中使用，由 `@h-ai/ai` 内部调用或在服务端显式调用。

## 适用场景

- 文本清洗：移除 HTML 标签、URL、Email，标准化空白
- 文本分块：句子、段落、Markdown 标题、字数、字符、自定义分隔符
- RAG 入库前的文档预处理管线
- 管线模式组合多步清洗 + 分块 + 自定义转换

## 使用步骤

### 直接调用（无需 init）

```typescript
import { datapipe } from '@h-ai/datapipe'

// 移除 htmlText 中的标签和 URL，成功 data 是清洗后的文本。
const cleaned = datapipe.clean(htmlText, { removeHtml: true, removeUrls: true })

if (!cleaned.success) return cleaned
// 将上一步文本按 Markdown 标题分块，大小上限 2000、重叠 200。成功 data 是分块数组。
const chunks = datapipe.chunk(cleaned.data, { mode: 'markdown', maxSize: 2000, overlap: 200 })
```

### 管线模式

```typescript
// 创建一个空管线构建器，以下调用按顺序添加步骤。
const result = await datapipe.pipeline()
  // 添加清除标签和 URL 的清洗步骤，返回构建器。
  .clean({ removeHtml: true, removeUrls: true })
  // 添加把整段文本改为小写的回调，返回构建器。
  .transform(text => text.toLowerCase())
  // 添加段落分块，块上限 1000、重叠 100，返回构建器。
  .chunk({ mode: 'paragraph', maxSize: 1000, overlap: 100 })
  // 只保留内容超过 50 字符的分块，返回构建器。
  .chunkTransform(chunks => chunks.filter(c => c.content.length > 50))
  // 用传入的原始文本执行全部步骤。成功 data 是 { text, chunks }，参数或处理错误返回失败结果。
  .run(rawText)

if (result.success) {
  // result.data => { text: string, chunks: DataChunk[] }
}
```

## 核心 API

### 清洗 — `datapipe.clean`

```text
datapipe.clean(text: string, options?: CleanOptionsInput): HaiResult<string>
```

**CleanOptionsInput**：

| 字段                 | 类型               | 默认  | 说明                     |
| -------------------- | ------------------ | ----- | ------------------------ |
| `removeHtml`         | `boolean`          | true  | 移除 HTML 标签           |
| `removeUrls`         | `boolean`          | false | 移除 URL                 |
| `removeEmails`       | `boolean`          | false | 移除 Email 地址          |
| `normalizeWhitespace`| `boolean`          | true  | 多空格→单空格、去多余空行 |
| `trim`               | `boolean`          | true  | 去除首尾空白             |
| `customReplacements` | `{ pattern: string, replacement: string }[]` | — | 由可信配置提供的正则字符串和替换文本 |

### 分块 — `datapipe.chunk`

```text
datapipe.chunk(text: string, options: ChunkOptionsInput): HaiResult<DataChunk[]>
```

**ChunkOptionsInput**：

| 字段               | 类型      | 默认 | 说明                           |
| ------------------ | --------- | ---- | ------------------------------ |
| `mode`             | `ChunkMode` | —   | 分块模式（必填）               |
| `maxSize`          | `number`  | 1500 | 分块最大大小                   |
| `overlap`          | `number`  | 0    | 重叠大小（上下文衔接）         |
| `separator`        | `string`  | —    | 自定义分隔符正则（mode=custom）|
| `markdownMinLevel` | `number`  | 2    | Markdown 最低标题级别（1-6）   |
| `markdownKeepTitle`| `boolean` | true | 分块中保留 Markdown 标题       |

**分块模式**：

| 模式        | 说明                        |
| ----------- | --------------------------- |
| `sentence`  | 按句子（中英文句号/问号/感叹号） |
| `paragraph` | 按段落（双换行）            |
| `markdown`  | 按 Markdown 标题层级        |
| `page`      | 按分页符（\f）              |
| `word`      | 按非空白词数                |
| `character` | 按字符数                    |
| `custom`    | 自定义正则分隔符            |

**DataChunk**：

```typescript
interface DataChunk {
  index: number                      // 分块索引（从 0 开始）
  content: string                    // 分块内容
  metadata?: Record<string, unknown> // Markdown 模式含 title、level，同一节被拆成多块时含 subChunk
}
```

### 管线 — `datapipe.pipeline()`

文本回调允许返回空串，分块回调允许返回空数组。每个块提供字符串 `content`、非负安全整数 `index`，自定义元数据放入 `metadata`。无效返回值在当前步骤报告失败。

```typescript
// 无参创建一个新的管线构建器。
datapipe.pipeline()
  // 以 CleanOptionsInput 配置清洗，返回管线构建器供继续添加步骤。
  .clean(options)              // 添加清洗步骤
  // 注册接收当前文本并返回新文本的回调，返回构建器。
  .transform(fn)                // 添加文本转换步骤（同步/异步）
  // 用 ChunkOptionsInput 添加分块步骤，返回构建器。
  .chunk(options)               // 添加分块步骤
  // 注册接收并返回分块数组的回调，返回管线构建器。
  .chunkTransform(fn)           // 添加分块后处理步骤
  // 用传入的原始文本执行全部步骤。成功 data 是 { text, chunks }，参数或处理错误返回失败结果。
  .run(text)                    // 执行管线 → Promise<HaiResult<PipelineResult>>
```

**PipelineResult**：

```typescript
interface PipelineResult {
  text: string        // 全部步骤结束后的正文
  chunks: DataChunk[] // 分块列表（如果管线包含 chunk 步骤）
}
```

## 错误码 — `HaiDatapipeError`

| 错误码 | code | 说明 |
|--------|------|------|
| `HaiDatapipeError.CLEAN_FAILED` | `hai:datapipe:001` | 清洗失败 |
| `HaiDatapipeError.CHUNK_FAILED` | `hai:datapipe:002` | 分块失败 |
| `HaiDatapipeError.TRANSFORM_FAILED` | `hai:datapipe:003` | 转换失败 |
| `HaiDatapipeError.PIPELINE_FAILED` | `hai:datapipe:004` | 管线执行失败 |
| `HaiDatapipeError.CONFIG_ERROR` | `hai:datapipe:005` | 配置错误 |
| `HaiDatapipeError.MISSING_SEPARATOR` | `hai:datapipe:006` | 自定义分隔符缺失 |
| `HaiDatapipeError.CHUNK_LIMIT_EXCEEDED` | `hai:datapipe:007` | 分块总量超限，HTTP 413 |

## 常见模式

### RAG 文档入库前处理

```typescript
import { datapipe } from '@h-ai/datapipe'
import { ai } from '@h-ai/ai'
import { vecdb } from '@h-ai/vecdb'

// 清洗 + Markdown 分块
// 创建一个空管线构建器，以下调用按顺序添加步骤。
const result = await datapipe.pipeline()
  // 添加清除标签和 URL 的清洗步骤，返回构建器。
  .clean({ removeHtml: true, removeUrls: true })
  // 按 Markdown 标题分块，块上限 1000、重叠 100，返回构建器。
  .chunk({ mode: 'markdown', maxSize: 1000, overlap: 100 })
  // 用传入的原始文本执行全部步骤。成功 data 是 { text, chunks }，参数或处理错误返回失败结果。
  .run(rawDocument)

if (!result.success) return result

// 将所有块的正文作为字符串数组传给嵌入服务。成功 data 里的向量与输入按下标对应。
const embeddings = await ai.embedding.embedBatch(
  result.data.chunks.map(c => c.content),
)
if (!embeddings.success) return embeddings

// 入库
const docs = result.data.chunks.map((chunk, i) => ({
  id: `chunk-${i}`,
  vector: embeddings.data[i],
  content: chunk.content,
  metadata: chunk.metadata,
}))
// 将带 ID、向量、正文和元数据的块写入 knowledge 集合。成功 data 为 undefined，写入失败返回错误。
await vecdb.vector.insert('knowledge', docs)
```

### 用正则替换标记

`pattern` 是可信配置提供的正则字符串，按全局匹配处理。规则按数组顺序应用。`$1` 引用第一组捕获，空字符串删除匹配项。

```ts
import { datapipe } from '@h-ai/datapipe'

// 统一两处工单编号，再删除末尾的草稿标记。成功读取替换后的正文，规则格式有误时读取 error.code。
const cleaned = datapipe.clean('Ticket 120; Ticket 345 [draft]', {
  customReplacements: [
    { pattern: 'Ticket\\s+(\\d+)', replacement: 'Case #$1' },
    { pattern: '\\s*\\[draft\\]$', replacement: '' },
  ],
})
if (cleaned.success) cleaned.data // 'Case #120; Case #345'
else cleaned.error.code
```

### 多步清洗管线

```typescript
// 创建一个空管线构建器，以下调用按顺序添加步骤。
const result = await datapipe.pipeline()
  // 添加清除标签和邮箱的清洗步骤，返回构建器。
  .clean({ removeHtml: true, removeEmails: true })
  // 在分块前移除文本中的方括号注释，返回构建器。
  .transform(text => text.replace(/\[.*?\]/g, ''))        // 移除 [注释]
  // 在分块前移除括号内的链接 URL，返回构建器。
  .transform(text => text.replace(/\(https?:.*?\)/g, '')) // 移除 Markdown 链接 URL
  // 添加大小上限为 800 的段落分块，返回构建器。
  .chunk({ mode: 'paragraph', maxSize: 800 })
  // 只保留内容超过 20 字符的分块，返回构建器。
  .chunkTransform(chunks => chunks.filter(c => c.content.length > 20)) // 过滤过短分块
  // 用传入的原始文本执行全部步骤。成功 data 是 { text, chunks }，参数或处理错误返回失败结果。
  .run(rawText)
```

### 错误分支处理

```typescript
import { HaiDatapipeError, datapipe } from '@h-ai/datapipe'

// 对 text 请求 custom 分块却省略 separator，返回 MISSING_SEPARATOR，可用 error.code 分支。
const result = datapipe.chunk(text, { mode: 'custom' })
if (!result.success) {
  switch (result.error.code) {
    case HaiDatapipeError.MISSING_SEPARATOR.code:
      // mode='custom' 时需提供 separator
      break
    case HaiDatapipeError.CONFIG_ERROR.code:
      // 配置参数校验失败
      break
  }
}
```

## 相关 Skills

- `hai-vecdb`：向量数据库存储（先生成 embedding，再入库）
- `hai-ai`：LLM 与 Embedding 能力
- `hai-core`：HaiResult 模型

分块 `maxSize` 默认 1500，`overlap` 默认 0，必须满足 `0 <= overlap < maxSize`。word 模式按非空白词数计量，其余模式按 Unicode 码点计量。单块上限包含重叠与分隔符。一次分块最多返回 100,000 块，所有块正文与 Markdown 标题累计最多 16,777,216 个 UTF-16 代码单元。超限返回 `CHUNK_LIMIT_EXCEEDED`，可减小重叠或分批处理。

分块保留原文空白和分隔符。Markdown 各节间没有重叠，`markdownKeepTitle: false` 支持 LF、CRLF、CR，且只省掉标题行。选项有效时空白输入返回空数组。即使正文为空白，自定义分隔符格式无效也会返回 `CHUNK_FAILED`。

每次 `run()` 在启动时固定步骤列表。启动后新增的步骤从下一次调用生效。长短文本使用相同的选项校验与错误顺序。返回值 `text` 是全部步骤执行后的正文，`chunks` 可保留更早的正文切片。
