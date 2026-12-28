# hai-reldb — 详细用法

> `@h-ai/reldb` 提供统一的数据库操作接口，支持 SQLite、PostgreSQL、MySQL，包含 DDL、SQL、CRUD 抽象、事务与分页。


派生 `BaseReldbCrudRepository` 的自定义 SQL 方法先检查 `await this.ensureReady()`；构造函数启动自动建表不等于仓库就绪，服务 init 必须等待候选仓库的就绪入口再发布。PostgreSQL 自动提交的单条 `CREATE TABLE/INDEX IF NOT EXISTS` 仅对 `23505/pg_class_relname_nsp_index`（建表还包括 `pg_type_typname_nsp_index`）目录竞争，以及建表时 `42710/heap_create_with_catalog`、`42710/TypeCreate` 或 `42P07/heap_create_with_catalog` 的目录竞争重执行一次。DDL 和 SQL 入口均保留重试后的错误。事务、业务唯一约束及其他错误不自动重试。初始化连接探测仅对临时 DNS 错误 `EAI_AGAIN` 最多尝试三次，间隔 250/500 ms；不重放业务 SQL。

## 运行环境

> ⚠️ **服务端模块（Node.js only）。** 浏览器端请通过 `@h-ai/api-contract` + `@h-ai/serv` 暴露的 API 端点间接访问数据库。

## 适用场景

- 新增或修改数据库访问逻辑（SQL/DDL/CRUD/事务）
- 使用 `reldb.crud.table` 或 `BaseReldbCrudRepository` 构建数据仓库
- 处理分页查询与分页结果规范化
- 基于 `HaiReldbError` 做错误分支处理
- JSON 列的路径提取、设置、插入、删除、合并操作（跨数据库统一语法）

## 使用步骤

### 1. 配置

同一 PostgreSQL 库中的独立应用可分别设置 `schema: orders_app` 等已创建并授权的名称。启动前安排旧表迁移，启动后检查 `SELECT current_schema()`。独立语句也会在事务内绑定路径，不能在事务中执行的管理操作使用单独连接。

只做校验时从 `@h-ai/reldb/schemas` 导入同一组 Schema/类型；该入口只依赖 Zod，无数据库实例或驱动。MySQL `ssl` 只接受 `false` 或严格对象；`{}` 默认开启证书链和 DNS 身份验证，不能用 `true` 或 PostgreSQL 字符串模式。实际连接仍需服务端驱动。

```yaml
# config/_db.yml
type: sqlite
database: ./data/app.db
# PostgreSQL/MySQL 额外字段：
# host: localhost
# port: 5432
# user: postgres
# password: ''
operationLog:
  read: false # query / get / queryPage
  write: false # DDL, execute / batch, tx.begin / tx.commit / tx.rollback
  maxLength: 1000
```

约定环境变量优先于 YAML，例如 `HAI_DB_TYPE`、`HAI_DB_DATABASE`、`HAI_DB_OPERATIONLOG_READ`。

`operationLog` 在 Provider 共用的操作层输出摘要。`read` 覆盖 `query/get/queryPage`，`write` 覆盖 DDL、`execute/batch` 与 `tx.begin/commit/rollback`，两者默认关闭。摘要使用 `debug`，由 `HAI_CORE_LOGGING_LEVEL` 过滤。`maxLength` 限制安全摘要的字符数，`0` 省略摘要。摘要只包含数量、长度等安全字段。

### 2. 初始化与关闭

PostgreSQL 与 MySQL 都支持 TLS。PostgreSQL 把独立的 `ssl` 对象交给 `pg`，例如用 `{ ca: trustedCaPem, rejectUnauthorized: true }` 验证服务器。URL 中的 `sslmode`、`sslrootcert`、`sslcert` 或 `sslkey` 会替换这个对象。MySQL 独立配置自己的 `ssl` 对象。

MySQL `pool` 仅支持 `{ max: 10, acquireTimeout: 10000, queueLimit: 1000 }`（也是省略时默认值）。`acquireTimeout` 为 1–2147483647 毫秒的整数，覆盖排队和建连；queueLimit 为正整数。SQL/DDL/CRUD/batch/tx 共用有界 FIFO，超时移除并返回 `TIMEOUT`，满额返回 `POOL_EXHAUSTED`；迟到建连结算前仍占槽位，只归还连接，不执行 SQL。close 立即取消排队，再等待借用/事务和驱动有界建连完成，不中止已启动 SQL。min/idleTimeout/mysql.timezone 明确拒绝，不承诺 MySQL 最小保留或可配置空闲回收；PostgreSQL 的 `min` 不预建连接。提供 `pool` 对象时，RelDB 补齐 `min: 1`、`max: 10`、`idleTimeout: 30000`、`acquireTimeout: 10000`。省略整个对象时，最大连接数仍为 10，pg 池默认最少保留 0 条、10 秒回收空闲连接，且无池获取超时。设置 `idleTimeout: 0` 或 `acquireTimeout: 0` 可分别关闭对应时限。

MySQL 可以用包含库名的 `mysql://` URL 连接，此时省略单独的 `database` 字段。从 URL 读取主机、端口、库名和凭据。URL 省略或为空字符串时使用拆分字段，`database` 必填。PostgreSQL 在 Schema 中仍要求单独填写 `database`。禁止 URL query/fragment，pool/mysql.charset/ssl/operationLog 仍独立适用。ssl 仅 false 或严格对象，空对象默认校验证书链和 DNS 身份；ca/cert/key 为 PEM 内容，cert/key 必须成对。当前驱动不验证 IP 身份，验证开启的 IP 目标返回 CONFIG_ERROR；关闭验证有固定风险日志，加密不代表身份认证。环境变量为 HAI_DB_POOL_* / HAI_DB_SSL_*，min/idleTimeout 仅适用 PostgreSQL，queueLimit/verifyIdentity 仅适用 MySQL。

```ts
// trustedCaPem 从部署信任配置提供。
// 用指定 CA 连接 app 库并设定连接池和排队上限。初始化成功 data 为 undefined，连接或证书错误时返回失败。
const result = await reldb.init({ type: 'mysql', host: 'db.example.com', database: 'app', pool: { max: 10, acquireTimeout: 5000, queueLimit: 100 }, ssl: { ca: trustedCaPem } })
if (!result.success) return result
```

PostgreSQL 空闲连接错误已监听，由池移除并在下一次查询替换；日志仅含固定说明与安全 code/name，不记录驱动错误原文。关闭会等待已借出事务完成，应用必须提交/回滚并释放句柄。

```typescript
import { core } from '@h-ai/core'
import { ReldbConfigSchema, reldb } from '@h-ai/reldb'

// 按 ReldbConfigSchema 校验已加载的 db 配置，成功 data 是通过校验并补齐默认值的配置。
const config = core.config.validate('db', ReldbConfigSchema)
if (!config.success) throw new Error(config.error.message)
// 用 db 配置连接数据库，成功时 data 为 undefined，失败返回连接错误。
const initialized = await reldb.init(config.data)
if (!initialized.success) throw new Error(initialized.error.message)
// ... 使用数据库
// 无参数，等待数据库资源释放。成功 data 为 undefined，失败可检查 error。
const closed = await reldb.close()
if (!closed.success) throw new Error(closed.error.message)
```


初始化只在健康检查成功后发布连接，失败时释放候选资源。若清理仍失败，初始化错误的 `error.ext.cleanupPending` 为 `true`。`reldb.close()` 返回 `Promise<HaiResult<void>>`，等待正在进行的初始化，并合并并发关闭。开始清理后 `isInitialized` 为 `false`，配置与业务操作暂停。清理失败时保留资源，后续 `close()` 或通过配置校验的 `init()` 会先重试释放。调用方必须检查关闭结果。已有连接时，新的配置若未通过 Schema 或生产共享状态检查，`init()` 返回配置错误并保留现有连接。新配置通过检查后才进入替换流程。

```ts
// 无参数，等待数据库资源释放。成功 data 为 undefined，失败可检查 error。
const closed = await reldb.close()
if (!closed.success) {
  // 处理清理故障后有限重试；再次失败应向应用报告。
  // 重试关闭尚未成功释放的资源。成功返回空 data，再次失败交由应用报告。
  const retried = await reldb.close()
  if (!retried.success) throw new Error(retried.error.message)
}
```


`reldb.config` 返回脱敏后的配置快照；数据库密码、URL 内嵌凭证和 TLS 私钥 `ssl.key` 会隐藏，不能用快照回放原始连接配置。

### 3. 选择操作接口

| 接口 | 用途               | 入口                         |
| ---- | ------------------ | ---------------------------- |
| DDL  | 建表/索引/字段变更 | `reldb.ddl`                     |
| SQL  | 原始查询/执行/分页 | `reldb.sql`                     |
| CRUD | 通用增删改查       | `reldb.crud.table(config)`      |
| 仓库 | 业务数据仓库封装   | `extends BaseReldbCrudRepository` |
| 事务 | 事务管理           | `reldb.tx`                      |
| 分页 | 分页参数与结果     | `reldb.pagination`              |
| JSON | JSON 路径操作      | `reldb.json`                    |

## 核心 API

事务回调返回 HaiResult 时，使用 `tx.wrapResult`。业务成功才提交，业务失败时回滚并在回滚成功后保留原错误。普通值回调用 `tx.wrap`，回调抛错才触发回滚。

### DDL — `reldb.ddl`

| 方法          | 签名                                                                    | 说明                       |
| ------------- | ----------------------------------------------------------------------- | -------------------------- |
| `createTable` | `(tableName, columns: ReldbTableDef, ifNotExists?: boolean) => HaiResult<void>` | 建表（默认 IF NOT EXISTS） |
| `dropTable`   | `(tableName, ifExists?: boolean) => HaiResult<void>`                       | 删除表（默认 IF EXISTS）   |
| `addColumn`   | `(tableName, columnName, columnDef: ReldbColumnDef) => HaiResult<void>`         | 添加列                     |
| `dropColumn`  | `(tableName, columnName) => HaiResult<void>`                               | 删除列                     |
| `renameTable` | `(oldName, newName) => HaiResult<void>`                                    | 重命名表                   |
| `createIndex` | `(tableName, indexName, indexDef: ReldbIndexDef) => HaiResult<void>`            | 创建索引                   |
| `dropIndex`   | `(indexName, ifExists?: boolean) => HaiResult<void>`                       | 删除索引                   |
| `raw`         | `(sql: string) => HaiResult<void>`                                         | 执行原始 DDL               |

> 所有方法均返回 `Promise<HaiResult<void>>`，上表省略异步与错误类型。

`reldb.validateIdentifier(name)` 校验一个标识符，成功时 `data` 为原名称。`reldb.validateIdentifiers(names)` 校验名称数组。标识符先从应用白名单中选出，例如表名 `orders_archive`。校验只检查名称格式，动态值仍用绑定参数传入。

SQLite 文本主键需显式设 `notNull: true`。对已有表可用 `PRAGMA table_info(table_name)` 核对 `pk` 和 `notnull`。MySQL 的 `addColumn()` 在同一次结构变更中添加列和 `references` 外键约束。MySQL 若有多个表使用同一个索引名，`dropIndex()` 返回 `DDL_FAILED` 并保留现有索引。

`reldb.prepareSchema(key, prepare)` 在 SQLite、PostgreSQL 和 MySQL 上均可调用。PostgreSQL 按共同键加事务锁，回调内的 `ddl` 和 `sql` 在同一连接执行，失败时回滚。重复准备部分索引时会核对已有定义，定义不符或无法校验时报错，需要显式迁移。校验已有部分索引的谓词需要创建临时表的权限。SQLite 和 MySQL 直接运行回调并遵循各自的 DDL 规则，`key` 不参与加锁。

用公开的 `ReldbTableDef` 描述表。短字段适合做键，允许超过 255 字符的正文、提示词或序列化文本用 `LONGTEXT`。

```ts
import type { ReldbTableDef } from '@h-ai/reldb'

const columns: ReldbTableDef = {
  id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
  name: { type: 'TEXT', notNull: true },
  email: { type: 'TEXT', unique: true },
  message: { type: 'LONGTEXT', notNull: true },
  score: { type: 'REAL', defaultValue: 0 },
  active: { type: 'BOOLEAN' },
  metadata: { type: 'JSON' },
  created_at: { type: 'TIMESTAMP' },
}
```

列定义使用包导出的 `ReldbColumnDef`。外键的 `references` 指定 `table`、`column`，`onUpdate` 和 `onDelete` 均可选 `CASCADE`、`SET NULL`、`RESTRICT` 或 `NO ACTION`。

| 类型      | SQLite  | PostgreSQL       | MySQL        |
| --------- | ------- | ---------------- | ------------ |
| TEXT      | TEXT    | TEXT             | VARCHAR(255) |
| LONGTEXT  | TEXT    | TEXT             | LONGTEXT     |
| INTEGER   | INTEGER | INTEGER/BIGSERIAL | INT/BIGINT   |
| BIGINT    | INTEGER（64 位） | BIGINT | BIGINT |
| REAL      | REAL    | DOUBLE PRECISION | DOUBLE       |
| BLOB      | BLOB    | BYTEA            | BLOB         |
| BOOLEAN   | INTEGER | BOOLEAN          | TINYINT(1)   |
| TIMESTAMP | INTEGER | TIMESTAMP        | DATETIME     |
| JSON      | TEXT    | JSONB            | JSON         |

MySQL 将 `TEXT` 映射为 `VARCHAR(255)` 以支持索引和唯一约束。将长正文与检索键分列。已有表需先备份并显式扩列，重复调用 `createTable` 不会改变旧列宽。验证 255、256 字符和最长合法内容均可原样写入和读回。

Unix 毫秒使用 BIGINT，不能使用 PostgreSQL/MySQL 的普通 INTEGER。原始 SQL/CRUD 与 BaseReldbCrudRepository 的 BIGINT 保留 driver 的 number/string/bigint 类型；业务需要 number 时须在读取边界校验非负整数和 Number.isSafeInteger，拒绝精度丢失。TIMESTAMP 经 BaseReldbCrudRepository 映射为 Date。

原始 `sql.query<T>` / `queryPage<T>` 的泛型只声明类型，不执行字段/日期/JSON 转换；JOIN 等自定义查询须自行加引号保留别名大小写，并在仓库边界映射驱动值。基类读取将 SQL NULL 映射为 undefined、JSON 解析为对象；若业务公开契约要求 null 或 JSON 字符串，仓库需显式归一化。

#### 验证列宽、时间和旧表

- 从业务允许的最大输入追到最终落库值。正文、标签和通知参数按实际编码或 JSON 序列化后的长度验证，包含引号、转义和多字节内容。通过真实写入和查询入口比较完整值，超出业务上限的请求应在写入前被拒绝。
- 用目标驱动回读时间并检查页面显示和排序。兼容旧数字文本的场景要带旧记录。比较查询区间时先解析为同一单位的时间值，用同一秒内相差 500 毫秒、带不同时区偏移的等价时刻验证边界。
- 表结构变更分别验证空库建表和含旧数据的副本升级。核对行数、最长值、索引、旧记录顺序及新写入。明确停写、备份、恢复条件，回退到更窄类型前先核对新增数据能否容纳。

### SQL — `reldb.sql`

| 方法        | 签名                                                              | 说明         |
| ----------- | ----------------------------------------------------------------- | ------------ |
| `query`     | `<T>(sql, params?) => HaiResult<T[]>`                                | 查询返回多行 |
| `get`       | `<T>(sql, params?) => HaiResult<T \| null>`                          | 查询返回单行 |
| `execute`   | `(sql, params?) => HaiResult<ExecuteResult>`                         | 执行写操作   |
| `batch`     | `(statements: Array<{ sql, params? }>) => HaiResult<void>`           | 批量执行     |
| `queryPage` | `<T>(options: PaginationQueryOptions) => HaiResult<PaginatedResult>` | 分页查询     |

> 所有方法均返回 `Promise<HaiResult<T>>`，上表省略异步与错误类型。

**参数占位符统一使用 `?`**（PostgreSQL 的 `$n` 由 Provider 自动转换）：

```typescript
// 绑定 active 与 18 查询启用且大于 18 岁的用户。成功 data 是 User 数组，无匹配时为空数组。
const result = await reldb.sql.query<User>(
  'SELECT * FROM users WHERE status = ? AND age > ?',
  ['active', 18],
)
```

**ExecuteResult**：

```typescript
interface ExecuteResult {
  changes: number // 影响的行数
  lastInsertRowid?: number | bigint // INSERT 时生效（PostgreSQL 不返回此字段）
}
```

**分页查询**：

```typescript
// 按 id 取启用用户的第一页，每页 20 项，大小限制 100。成功 data 是 items、total、page、pageSize。
const page = await reldb.sql.queryPage<User>({
  sql: 'SELECT * FROM users WHERE status = ? ORDER BY id',
  params: ['active'],
  pagination: { page: 1, pageSize: 20 },
  overrides: { maxPageSize: 100 }, // 可选：限制最大页大小
})
// page.data => { items, total, page, pageSize }
```

### CRUD — `reldb.crud.table(config)`

通过配置创建单表 CRUD 仓库，免写 SQL：

`CrudConfig.dbType` 必填，必须与实际初始化的数据库后端一致（含环境变量覆盖后的类型）。以下为 SQLite 示例；切换到 PostgreSQL/MySQL 时同步修改。`BaseReldbCrudRepository` 会从已初始化的 `reldb.config.type` 获取类型，无需手动传入。

```typescript
// 为 SQLite 的 users 表创建 CRUD 对象，依据配置选择查询列和可写列。
const userCrud = reldb.crud.table<{ id: number, name: string, email: string }>({
  table: 'users',
  idColumn: 'id',           // 主键列，默认 'id'
  select: ['id', 'name', 'email'],   // 查询列，默认 '*'
  createColumns: ['name', 'email'],   // 允许插入的列
  updateColumns: ['name', 'email'],   // 允许更新的列
  dbType: 'sqlite',   // 必填，与本例初始化后端一致
})
```

返回的 ReldbCrudRepository 方法：

| 方法         | 签名                                           | 说明         |
| ------------ | ---------------------------------------------- | ------------ |
| `create`     | `(data, tx?) => HaiResult<ExecuteResult>`         | 创建单条     |
| `createMany` | `(items, tx?) => HaiResult<void>`                 | 批量创建     |
| `createOrUpdate` | `(data, tx?) => HaiResult<ExecuteResult>`      | 按配置的键新增或更新 |
| `findById`   | `(id, tx?) => HaiResult<T \| null>`               | 按 ID 查询   |
| `findAll`    | `(options?, tx?) => HaiResult<T[]>`               | 条件查询     |
| `findPage`   | `(options, tx?) => HaiResult<PaginatedResult<T>>` | 分页查询     |
| `updateById` | `(id, data, tx?) => HaiResult<ExecuteResult>`     | 按 ID 更新   |
| `deleteById` | `(id, tx?) => HaiResult<ExecuteResult>`           | 按 ID 删除   |
| `count`      | `(options?, tx?) => HaiResult<number>`            | 计数         |
| `exists`     | `(options?, tx?) => HaiResult<boolean>`           | 条件是否存在 |
| `existsById` | `(id, tx?) => HaiResult<boolean>`                 | ID 是否存在  |

`findAll({ orderBy, offset })` 会跳过指定条数并返回剩余记录，在 SQLite、PostgreSQL 和 MySQL 中均可省略 `limit`。

> 所有方法均支持可选 `tx` 事务参数。`create`/`updateById` 中的 `data` 会根据 `createColumns`/`updateColumns` 白名单过滤列。省略写入白名单时按给定数据选列，显式的空白名单不允许相应写入。只允许主键的更新白名单也不会写入其他列。

`createOrUpdate()` 的 `idColumn` 必须是主键或单列唯一键。MySQL 只更新此键定位的记录。例如目标 ID `u2` 不存在、但传入邮件属于 `u1` 时，返回 `DUPLICATE_ENTRY` 并保留 u1。省略目标值时执行普通 INSERT。已传 `tx` 时沿用该事务，否则 MySQL 的有目标键新增或更新在同一个事务内执行。更新返回 UPDATE 的影响行数，只在插入分支返回可能的 `lastInsertRowid`。

**使用示例**：

```typescript
// 单条插入
// 插入给定姓名和邮箱。成功 data 包含受影响行数和 SQLite 返回的主键。
const result = await userCrud.create({ name: '张三', email: 'test@example.com' })
// result.data → { changes: 1, lastInsertRowid: 1 }

// 批量插入
// 一次插入两条给定用户记录。成功 data 为 undefined，写入异常返回失败结果。
await userCrud.createMany([
  { name: '用户A', email: 'a@test.com' },
  { name: '用户B', email: 'b@test.com' },
])

// 主键查找
// 按主键 1 查找用户。成功 data 是记录或 null。
const user = await userCrud.findById(1)
// user.data → { id: 1, name: '张三', email: 'test@example.com' } | null

// 条件查询（where + params 占位符）
// 查询姓名包含「张」的用户，按 id 倒序，从第一条起最多取 10 条。成功 data 是数组。
const actives = await userCrud.findAll({
  where: 'name LIKE ?',
  params: ['%张%'],
  orderBy: 'id DESC',
  limit: 10,
  offset: 0,
})

// 分页查询
// 对姓名匹配结果按 id 倒序取第一页，每页 20 条。成功 data 包含记录和分页元数据。
const page = await userCrud.findPage({
  where: 'name LIKE ?',
  params: ['%张%'],
  orderBy: 'id DESC',
  pagination: { page: 1, pageSize: 20 },
})
// page.data → { items: [...], total: 100, page: 1, pageSize: 20 }

// 更新 / 删除
// 把主键 1 的姓名改为「新名字」。成功 data.changes 是实际更新行数。
await userCrud.updateById(1, { name: '新名字' })
// 按主键 1 删除，成功 data.changes 是删除行数，键不存在时为 0。
await userCrud.deleteById(1)

// 计数 / 存在性
// 统计姓名匹配 %张% 的用户，成功 data 是数字。
const total = await userCrud.count({ where: 'name LIKE ?', params: ['%张%'] })
// 用指定邮箱检查用户是否存在，成功 data 是布尔值。
const has = await userCrud.exists({ where: 'email = ?', params: ['test@example.com'] })
// 检查主键 1 是否存在，成功 data 是布尔值。
const found = await userCrud.existsById(1)

// 事务中使用（所有方法均支持 tx 参数）
// 用同一个事务句柄执行回调。成功时提交并返回查询到的用户，回调抛错则回滚并返回失败。
await reldb.tx.wrap(async (tx) => {
  // 在 tx 内插入示例用户，成功 data 是写入统计，失败时下方抛错触发回滚。
  const created = await userCrud.create({ name: '用户A', email: 'a@test.com' }, tx)
  if (!created.success) throw new Error(created.error.message)
  // 在 tx 内更新主键 1 的姓名。成功 data 是写入统计，失败时下方抛错。
  const updated = await userCrud.updateById(1, { name: '新名字' }, tx)
  if (!updated.success) throw new Error(updated.error.message)
  // 在 tx 内读取主键 1。成功 data 是用户或 null，读取失败时下方抛错。
  const user = await userCrud.findById(1, tx)
  if (!user.success) throw new Error(user.error.message)
  return user.data
})
```

### BaseReldbCrudRepository

业务仓库基类提供字段映射、自动建表与类型转换。用已初始化的 `reldb` 构造 `new UserRepository(reldb)`。按邮箱读取时复用基类的就绪检查和列映射，原始 SQL 的泛型参数不会转换字段或日期。

```typescript
import { core } from '@h-ai/core'
import { BaseReldbCrudRepository, type DmlWithTxOperations, type ReldbFunctions } from '@h-ai/reldb'

interface User { id: number, name: string, email: string, createdAt: Date, updatedAt: Date }

class UserRepository extends BaseReldbCrudRepository<User> {
  constructor(db: ReldbFunctions) {
    // 用初始化的 db 和 users 字段映射构建此仓库实例。
    super(db, {
      table: 'users',
      idColumn: 'id',
      fields: [
        { fieldName: 'id', columnName: 'id', def: { type: 'INTEGER', primaryKey: true, autoIncrement: true }, select: true, create: false, update: false },
        { fieldName: 'name', columnName: 'name', def: { type: 'TEXT', notNull: true }, select: true, create: true, update: true },
        { fieldName: 'email', columnName: 'email', def: { type: 'TEXT', notNull: true }, select: true, create: true, update: true },
        { fieldName: 'createdAt', columnName: 'created_at', def: { type: 'TIMESTAMP', notNull: true }, select: true, create: true, update: false },
        { fieldName: 'updatedAt', columnName: 'updated_at', def: { type: 'TIMESTAMP', notNull: true }, select: true, create: true, update: false },
      ],
    })
  }

  /** 自定义查询示例 */
  async findByEmail(email: string, tx?: DmlWithTxOperations) {
    // findAll 内部先等待 ensureReady，再使用同一事务查询并映射为 User。
    const result = await this.findAll({ where: 'email = ?', params: [email], limit: 1 }, tx)
    if (!result.success)
      return result
    return core.ok(result.data[0] ?? null)
  }
}
```

**`this.sql(tx?)`**：返回 `DmlOperations`（`reldb.sql` 或传入的事务句柄），自动适配事务场景。

**自动能力**：

- `createdAt` / `updatedAt` 字段自动填充时间戳
- 主键生成（非 autoIncrement 主键默认使用随机 UUID，底层带安全上下文守卫，不可用时回退；业务侧手动生成 UUID 一律用 `core.id.uuid()`）
- BOOLEAN → 1/0（SQLite/MySQL）或 true/false（PostgreSQL）
- TIMESTAMP → 毫秒时间戳（SQLite）或 Date（PG/MySQL）
- JSON 写入统一序列化为字符串；数据库列为 SQLite TEXT、PostgreSQL JSONB、MySQL JSON，基类读取时解析为对象

### 事务 — `reldb.tx`

MySQL 和 PostgreSQL 在事务控制命令失败后会淘汰状态不明的连接。提交结果不确定时，先核对业务记录再决定是否重试。框架不会自动重放写入。若 `reldb.sql.batch` 或 PostgreSQL 的 `prepareSchema` 操作失败且回滚也失败，原错误保留在 `error` 中，回滚诊断见 `error.ext.cleanupError`。

开始 `commit()` 或 `rollback()` 后，事务立即拒绝新操作和重复结束请求，返回 `TRANSACTION_FAILED`。结束请求等待事务句柄已经接收的 SQL 操作完成，再向数据库发送提交或回滚命令。已经接收的 `tx.batch()` 会在当前事务内完成并返回成功或失败，即使调用方尚未等待它。业务代码仍要处理每次操作的结果，并等待结束请求的结果。

SQLite 普通 SQL/DDL 按调用顺序排队等待连接空闲，上限为 30 秒。若在 `wrap()` 或 `wrapResult()` 的回调内使用全局 SQL/DDL，操作会立即失败。请使用回调参数 `tx`，手动事务使用 `begin()` 返回的句柄。SQLite 提交失败会尝试回滚，回滚失败的连接退出服务，需要 `close()` 后再 `init()`。PostgreSQL 如果将已中止事务的 `COMMIT` 执行为回滚，结果为 `TRANSACTION_FAILED`。

```typescript
// 方式1：wrap（自动 commit/rollback）
// 在同一个事务中执行回调并提交，成功 data 是回调返回值。抛错时回滚并返回失败。
const result = await reldb.tx.wrap(async (tx) => {
  // 用 tx 插入张三，成功 data.changes 是写入行数。
  const inserted = await tx.execute('INSERT INTO users (name) VALUES (?)', ['张三'])
  if (!inserted.success) throw new Error(inserted.error.message)
  // 在同一事务插入 user_created 日志，成功 data.changes 是写入行数。
  const logged = await tx.execute('INSERT INTO logs (action) VALUES (?)', ['user_created'])
  if (!logged.success) throw new Error(logged.error.message)
  return 'done'
})
// result.data === 'done'（正常返回自动 commit）
// 回调抛异常 → 自动 rollback → result.success === false

// 方式2：手动管理，保留原领域错误（置于 async 函数内）
// 无参开启事务，成功 data 是供后续调用的事务句柄。
const txResult = await reldb.tx.begin()
if (!txResult.success) return txResult
const tx = txResult.data
// 用刚开启的 tx 插入李四，成功 data 是写入统计，失败时进入回滚分支。
const inserted = await tx.execute('INSERT INTO users (name) VALUES (?)', ['李四'])
if (!inserted.success) {
  // 无参撤销 tx 中的操作，成功 data 为 undefined，撤销失败从 error 诊断。
  const rollback = await tx.rollback()
  if (!rollback.success) return rollback
  return inserted
}
// 无参提交 tx，成功 data 为 undefined，提交失败返回失败结果。
return tx.commit()
```

**事务内可用操作**：

- `tx.query / tx.get / tx.execute / tx.batch / tx.queryPage`
- `tx.crud.table(config)` — 事务内的 CRUD 仓库
- `tx.commit() / tx.rollback()`

### 分页 — `reldb.pagination`

常规列表优先调用 `reldb.sql.queryPage()` 或仓库的 `findPage()`。当应用自行编写计数和列表两条查询时，用 `normalize(options?, overrides?)` 把页码和每页条数换成 SQL 的 `limit`、`offset`，查询完成后用 `build(items, total, pagination)` 把本页数据、匹配总数和页码组成列表响应。取整后无效的参数使用默认值。计算偏移量超过安全整数时回退到安全的默认页或首页。

以下订单列表在查询条目时关联明细，统计总数时只数已支付的订单。数据库已初始化。示例中 `orders` 有主键 `id` 和 `status`，`order_items` 有主键 `id` 和关联列 `order_id`。五张已支付订单按 ID 排为 `o1` 到 `o5`，其中 `o3` 有两条明细，`o4` 没有明细。

```ts
import { core } from '@h-ai/core'
import { reldb } from '@h-ai/reldb'

async function listPaidOrders(page: number, pageSize: number) {
  // 根据页面请求计算 SQL 要跳过和最多取出的行数。第 2 页每页 2 张时，offset 和 limit 都是 2。
  const pagination = reldb.pagination.normalize({ page, pageSize })
  const status = 'paid'

  // 只统计符合条件的订单。测试数据返回 5，查询失败时把错误结果还给调用方。
  const count = await reldb.sql.get<{ total: number | string }>(
    'SELECT COUNT(*) AS total FROM orders WHERE status = ?',
    [status],
  )
  if (!count.success)
    return count

  // 按订单统计明细，并绑定分页范围。没有明细的订单也出现在列表中。
  const rows = await reldb.sql.query<{ id: string, item_count: number | string }>(`
    SELECT o.id, COUNT(i.id) AS item_count
    FROM orders AS o
    LEFT JOIN order_items AS i ON i.order_id = o.id
    WHERE o.status = ?
    GROUP BY o.id
    ORDER BY o.id
    LIMIT ? OFFSET ?
  `, [status, pagination.limit, pagination.offset])
  if (!rows.success)
    return rows

  // 用本页数据、全部匹配数和实际页码组装响应。
  const items = rows.data.map(row => ({ id: row.id, itemCount: Number(row.item_count) }))
  return core.ok(reldb.pagination.build(items, Number(count.data?.total ?? 0), pagination))
}

const result = await listPaidOrders(2, 2)
if (!result.success)
  throw new Error(result.error.message, { cause: result.error })

result.data // { items: [{ id: 'o3', itemCount: 2 }, { id: 'o4', itemCount: 0 }], total: 5, page: 2, pageSize: 2 }
```

### JSON — `reldb.json`

通过 `reldb.json` 构建跨数据库统一的 JSON 路径操作 SQL 表达式，返回 `{ sql, params }` 可直接嵌入 `reldb.sql.*`。

支持简单路径 `$.key`、`$.key.subkey`、`$[0]`。

| 操作      | SQLite             | PostgreSQL               | MySQL                  |
| --------- | ------------------ | ------------------------ | ---------------------- |
| `extract` | `json_extract`     | `#>` (text[])            | `JSON_EXTRACT`         |
| `set`     | `json_set`         | `jsonb_set`              | `JSON_SET`             |
| `insert`  | `json_insert`      | `jsonb_insert`           | `JSON_INSERT`          |
| `remove`  | `json_remove`      | `#-` (text[])            | `JSON_REMOVE`          |
| `merge`   | `json_patch`       | 逐层合并 JSONB 对象      | `JSON_MERGE_PATCH`     |

`merge` 的补丁根限于可 JSON 序列化对象：三种后端均按 RFC 7396 递归保留未变键、用 null 删除指定键、整体替换数组；PostgreSQL 用当前行的 JSONB 对象逐层合并。在同一条 UPDATE 中嵌入 `expression.sql`，按占位符顺序展开 `...expression.params`，再接 WHERE 的参数。并发更新不同子字段后，回读核对双方的值和原有字段。路径和值全部参数化，column 只能由开发者静态编写。路径解析只支持简单点号/方括号形式，不是完整 SQL/JSON Path 校验器；PostgreSQL set 要求父路径存在，insert 对已有对象键报错且数组按原生位置插入，不应把不同后端的原生路径行为视为完全相同。

```typescript
import { type ReldbFunctions, reldb } from '@h-ai/reldb'

// db 已初始化，users 表已有 settings/profile JSON 列。
async function updateSettings(db: ReldbFunctions, userId: string) {
  // 针对当前数据库生成 settings 的 $.theme 提取表达式，返回 SQL 片段及参数。
  const extracted = db.json.extract('settings', '$.theme')
  // 根据用户 ID 查询提取出的 theme。成功 data 是包含 theme 的行或 null。
  // SQLite 将 JSON 字符串 "dark" 返回为普通字符串 dark，其他后端请按驱动返回值处理。
  const current = await db.sql.get<{ theme: unknown }>(`SELECT ${extracted.sql} AS theme FROM users WHERE id = ?`, [...extracted.params, userId])
  if (!current.success) return current
  current.data?.theme // SQLite 中，原值为 "dark" 时这里是普通字符串 dark。

  // 生成把 settings 的 $.theme 更新为 dark 的 SQL 片段及参数。
  const changed = db.json.set('settings', '$.theme', 'dark')
  // 按 userId 把生成的表达式应用到 settings，成功 data.changes 是更新行数。
  const updated = await db.sql.execute(`UPDATE users SET settings = ${changed.sql} WHERE id = ?`, [...changed.params, userId])
  if (!updated.success) return updated

  // 生成移除 settings 的 $.deprecated 属性的 SQL 片段及参数。
  const removed = db.json.remove('settings', '$.deprecated')
  // 按 userId 执行移除操作，成功 data.changes 是更新行数。
  const deleted = await db.sql.execute(`UPDATE users SET settings = ${removed.sql} WHERE id = ?`, [...removed.params, userId])
  if (!deleted.success) return deleted

  // 生成合并 profile 的 JSON 补丁，返回 SQL 片段和参数。
  const patch = db.json.merge('profile', { bio: '新简介', avatar: null })
  // 按 userId 应用 profile 补丁，返回写入统计或错误。
  return db.sql.execute(`UPDATE users SET profile = ${patch.sql} WHERE id = ?`, [...patch.params, userId])
}

// 用已初始化的 reldb 更新 u1，全部操作成功时返回最后一次更新的统计。
const result = await updateSettings(reldb, 'u1')
if (!result.success) throw new Error(result.error.message)
```

> `column` 参数为列名，**禁止传入用户输入**（开发者负责安全性）。

## 错误码 — `HaiReldbError`

| 错误码 | code | 说明 |
|--------|------|------|
| `HaiReldbError.CONNECTION_FAILED`    | `hai:reldb:001`  | 数据库连接失败     |
| `HaiReldbError.QUERY_FAILED`         | `hai:reldb:002`  | 查询或执行失败     |
| `HaiReldbError.CONSTRAINT_VIOLATION` | `hai:reldb:003`  | 约束违反           |
| `HaiReldbError.TRANSACTION_FAILED`   | `hai:reldb:004`  | 事务失败           |
| `HaiReldbError.RECORD_NOT_FOUND`     | `hai:reldb:006`  | 记录不存在         |
| `HaiReldbError.DUPLICATE_ENTRY`      | `hai:reldb:007`  | 重复条目           |
| `HaiReldbError.DEADLOCK`             | `hai:reldb:008`  | 死锁               |
| `HaiReldbError.TIMEOUT`              | `hai:reldb:009`  | 超时               |
| `HaiReldbError.NOT_INITIALIZED`      | `hai:reldb:010`  | 数据库未初始化     |
| `HaiReldbError.POOL_EXHAUSTED`       | `hai:reldb:011`  | 连接池耗尽         |
| `HaiReldbError.UNSUPPORTED_TYPE`     | `hai:reldb:012`  | 不支持的数据库类型 |
| `HaiReldbError.CONFIG_ERROR`         | `hai:reldb:013`  | 配置错误           |
| `HaiReldbError.DDL_FAILED`           | `hai:reldb:020`  | DDL 操作失败       |

## 常见模式

### API 端点中使用

```typescript
import { kit } from '@h-ai/kit'
import { z } from 'zod'

// userCrud 是应用已初始化的用户仓库。限制可请求的页码和每页条数。
const PageSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})

// 包装列表回调为 GET 请求处理器，捕获校验响应并转成 HTTP 响应。
export const GET = kit.handler(async ({ url }) => {
  // query 返回校验后的数据，失败抛 Response，由 kit.handler 处理。
  // 依据 PageSchema 从请求 URL 解析分页参数，返回已校验输入。
  const pagination = kit.validate.query(url, PageSchema)
  // 用请求分页参数并按 id 排序查询，成功 data 是分页结果。
  const result = await userCrud.findPage({ pagination, orderBy: 'id ASC' })
  if (!result.success)
    // 将查询返回的错误码与消息转成失败 JSON 响应。
    return kit.response.fromError(result.error)
  // 用分页查询的 data 构造 HTTP 200 成功响应。
  return kit.response.ok(result.data)
})
```

### 事务跨仓库

下面假设 `userRepo` 接受调用方生成的文本主键 `id`，`profileRepo` 用 `userId` 保存关联。应用提供 `userData` 和 `profileData`，使用同一主键值和事务句柄执行两次写入。

```typescript
import { core } from '@h-ai/core'
import { reldb } from '@h-ai/reldb'

const userId = core.id.uuid()

// 两个仓库均成功后提交。业务失败时回滚，回滚成功后返回原错误。
const result = await reldb.tx.wrapResult(async (tx) => {
  // 在当前事务内使用已生成的主键创建用户。成功 data 为写入统计。
  const user = await userRepo.create({ ...userData, id: userId }, tx)
  if (!user.success)
    return user

  // 在同一事务用相同主键创建资料。成功返回该次写入统计。
  return profileRepo.create({ ...profileData, userId }, tx)
})
if (!result.success)
  return result
```

### BaseReldbCrudRepository 事务集成

与上述事务相同：每个 Repository 方法传入同一 tx，并检查每次 HaiResult；失败 rollback，全部成功后 commit。不要只等待 Promise 完成就提交。

## 相关 Skills

- [模块初始化顺序及失败清理](../hai-app-create/reference.md#初始化顺序)
- `hai-core`：配置管理、HaiResult 模型
- `hai-iam`：IAM 模块内部使用 reldb 进行用户/角色/权限存储
- `hai-cache`：缓存穿透保护中配合 reldb 使用

## 生产共享状态

`reldb.schemaColumns(table, sql?)` 只读查询实际列名。传入当前事务的 SQL 操作句柄，可在同一事务中检查表结构。框架模块初始化时校验各自的表结构，业务表由应用管理。

生产仅使用 PostgreSQL/MySQL；SQLite（含磁盘文件）只用于开发/明确测试，不能作为跨主机共享状态。 NODE_ENV 或 HAI_CORE_ENV 为 production 时在初始化成功前检查，只有 HAI_E2E=1/HAI_E2E_MOCK=1 明确测试豁免。不要将租约当作最终写入条件，外部未知效果须按稳定业务键核对。

SQLite 的 sync 与 worker 执行方式都将唯一约束冲突报告为 `DUPLICATE_ENTRY`。应用可按错误码处理重复记录。

## 多副本连接预算

PostgreSQL 省略 `pool` 也会使用 `min=1`、`max=10`、`idleTimeout=30000`、`acquireTimeout=10000`、`queueLimit=1000`、`statementTimeout=60000` 和 `lockTimeout=10000`。超时单位为毫秒，获取、语句和锁超时必须为正。单条语句计时独立于事务累计时长。遇到锁等待超时（`55P03`）或语句取消（`57014`）先结束失败事务，再从其他连接核对结果。并发上限按滚动更新峰值副本数乘每进程池上限核算，保留运维与故障切换余量。MySQL 使用独立池配置，首次认证应使用可信 CA 和验证主机名的 TLS。
