import { z } from 'zod'
import { SpacegateNameSchema } from './spacegate-schemas.js'

/** 旧环境配置边界保持原样；新数据库编辑规则不能使已有部署失效。@example [{ id: '运行实例:1', gateway: 'hub', baseUrl: 'http://gateway:8888', tokenEnv: 'HAI_QUEUE_ADMIN_TOKEN' }] */
export const NativeQueueEnvironmentTargetsSchema = z.array(z.object({
  /** 旧环境 ID 仅要求非空；不对存量配置新增 ASCII 或数量限制。 */
  id: z.string().min(1),
  /** 旧部署中的 Admin 网关配置键。 */
  gateway: z.string().min(1),
  /** 旧部署中的 registry 网关名。 */
  runtimeGateway: z.string().min(1).optional(),
  /** 旧环境的 HTTP(S) 基地址，不接受 URL 凭据、查询串或 fragment。 */
  baseUrl: z.url().refine((value) => {
    try {
      const url = new URL(value)
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
    }
    catch {
      return false
    }
  }),
  /** 旧部署中的私有环境变量引用，不向浏览器返回其值。 */
  tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
}).strict()).refine(targets => new Set(targets.map(target => target.id)).size === targets.length)

/** 仅 HTTP(S)，拒绝 URL 凭据、查询串和 fragment，规范化后比较完整地址。@example 'http://spacegate:8888' */
export const NativeQueueTargetUrlSchema = z.url().max(2048).refine((value) => {
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !value.includes('?') && !value.includes('#')
  }
  catch {
    return false
  }
}).transform(value => new URL(value).href.replace(/\/+$/, ''))

/** Admin 连接目标；只接受 Secret 引用。@example { id: 'hub-test', gateway: 'hai-hub', baseUrl: 'http://spacegate:8888', tokenEnv: 'HAI_QUEUE_ADMIN_TOKEN' } */
export const NativeQueueTargetSchema = z.object({
  /** 全局唯一目标 ID，最多 128 个 ASCII 字符。 */
  id: z.string().regex(/^[A-Z0-9][\w.-]{0,127}$/i),
  /** 已存在的 Admin 网关配置键，不能包含控制字符。 */
  gateway: SpacegateNameSchema.refine(value => !/\p{Cc}/u.test(value)),
  /** Redis registry 的 gateway name；省略时使用 gateway。 */
  runtimeGateway: SpacegateNameSchema.refine(value => !/\p{Cc}/u.test(value)).optional(),
  /** Admin 可访问的原生管理端口基地址。 */
  baseUrl: NativeQueueTargetUrlSchema,
  /** 服务端部署环境中的 Secret 变量名。 */
  tokenEnv: z.string().max(128).regex(/^[A-Z][A-Z0-9_]*$/),
}).strict()

/** 最多 100 个目标且 ID 唯一；[] 表示显式停用。@example [] */
export const NativeQueueTargetsSchema = z.array(NativeQueueTargetSchema).max(100).refine(targets => new Set(targets.map(target => target.id)).size === targets.length)

/** 可信地址与允许发送到该地址的 Secret 引用绑定；页面不能修改。@example [{ baseUrl: 'http://spacegate:8888', tokenEnvs: ['HAI_QUEUE_ADMIN_TOKEN'] }] */
export const NativeQueueTargetAllowlistSchema = z.array(z.object({
  /** 比较完整规范化基地址，包含端口和可选路径。 */
  baseUrl: NativeQueueTargetUrlSchema,
  /** 仅允许在该地址使用的私有环境变量名。 */
  tokenEnvs: z.array(NativeQueueTargetSchema.shape.tokenEnv).min(1).max(100),
}).strict()).max(100)

/** 当前目标设置；revision=null 代表尚无数据库覆盖。@example { mode: 'environment', source: 'environment', targets: [], revision: null, updatedAt: null, updatedBy: null, allowlist: [] } */
export const NativeQueueTargetSettingsSchema = z.object({
  /** 默认 environment，只能通过部署配置切换。 */
  mode: z.enum(['environment', 'database']),
  /** database 模式首次保存前仍来自 environment。 */
  source: z.enum(['environment', 'database']),
  /** 当前生效的连接目标，不含 Secret 值。 */
  targets: NativeQueueEnvironmentTargetsSchema,
  /** 正整数修订号，首次保存为 1；无覆盖时为 null。 */
  revision: z.number().int().min(1).max(2147483647).nullable(),
  /** 最后保存时间，ISO 8601 UTC；无覆盖时为 null。 */
  updatedAt: z.iso.datetime().nullable(),
  /** 最后保存者 IAM userId；无覆盖时为 null。 */
  updatedBy: z.string().nullable(),
  /** 数据库模式使用的可信地址与 Secret 引用清单。 */
  allowlist: NativeQueueTargetAllowlistSchema,
}).strict()

/** 整体替换时提交所见修订号；null 只允许首次创建。@example { revision: null, targets: [] } */
export const NativeQueueTargetSaveInputSchema = z.object({
  /** 调用方最后读取的数据库修订号，不能无条件覆盖。 */
  revision: NativeQueueTargetSettingsSchema.shape.revision,
  /** 所有网关的完整目标列表，空数组也是有效覆盖。 */
  targets: NativeQueueTargetsSchema,
}).strict()

/** 已校验的目标，不包含 Secret 值。@example { id: 'local', gateway: 'hub', baseUrl: 'http://gateway:8888', tokenEnv: 'HAI_QUEUE_ADMIN_TOKEN' } */
export type NativeQueueTarget = z.infer<typeof NativeQueueTargetSchema>
/** 目标设置读取结果。@example const mode: NativeQueueTargetSettings['mode'] = 'environment' */
export type NativeQueueTargetSettings = z.infer<typeof NativeQueueTargetSettingsSchema>
/** 并发保存输入。@example { revision: null, targets: [] } */
export type NativeQueueTargetSaveInput = z.infer<typeof NativeQueueTargetSaveInputSchema>
