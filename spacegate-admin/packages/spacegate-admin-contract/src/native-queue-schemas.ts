import { z } from 'zod'
import { PluginInstanceIdSchema, SpacegateNameSchema, SpacegateResourceSchema } from './spacegate-schemas.js'

/** 原生队列只接受已保存的 hai-quota 身份；namespace 由服务端配置解析。@example { gateway: 'hub', id: { code: 'hai-quota', kind: 'named', name: 'gpu' }, target: 'local' } */
export const NativeQueueSelectionSchema = z.object({
  gateway: SpacegateNameSchema,
  id: PluginInstanceIdSchema.refine(id => id.code === 'hai-quota'),
  target: SpacegateNameSchema,
  /** 所见目标修订号；null 为环境来源。旧客户端可省略，但数据库命令必须携带。 */
  expected_target_revision: z.number().int().min(1).max(2147483647).nullable().optional(),
}).strict()
/** 当前网关绑定发现；不接受任意上游地址。@example { gateway: 'hub' } */
export const NativeQueueDiscoverInputSchema = z.object({ gateway: SpacegateNameSchema }).strict()
/** 配置实例及绑定位置；queue 只包含配置，不含 Redis 凭据。@example { items: [], targets: [], version: 1 } */
export const NativeQueueDiscoverOutputSchema = z.object({
  /** 省略表示旧 Admin 的 UUID 输入字段仍名为 request_id。 */
  management_api_version: z.literal(2).optional(),
  /** 本次目标快照的修订号，环境来源为 null；旧 Admin 可省略。 */
  target_revision: z.number().int().min(1).max(2147483647).nullable().optional(),
  items: z.array(z.object({ id: PluginInstanceIdSchema, label: z.string(), bindings: z.array(z.string()), namespace: z.string(), enabled: z.boolean(), managementEnabled: z.boolean(), queue: SpacegateResourceSchema })),
  targets: z.array(z.object({ id: z.string() })),
  version: z.number().int().nonnegative(),
})
/** 最近请求脱敏投影，阶段/结果/清理互相独立；未知字段不会进入浏览器。@example { request_id: '...', phase: 'waiting', generation: '...' } */
const NativeQueueRequestFieldsSchema = z.object({
  /** 与 http_access 相同的关联 ID，允许为空或重复。 */
  request_id: z.string(),
  /** 网关开始管理请求的 Unix 毫秒时间；旧网关或旧记录未知时为空。 */
  created_at_ms: z.number().int().nonnegative().nullable().optional(),
  queue_request_id: z.string().uuid().optional(),
  generation: z.string().uuid(),
  namespace: z.string(),
  revision: z.number(),
  phase: z.enum(['receiving', 'storing', 'ready', 'waiting', 'preparing', 'granted', 'running', 'terminal']),
  outcome: z.string().nullable(),
  cleanup_status: z.string(),
  cancel_requested: z.boolean(),
  remote_result_unknown: z.boolean(),
  /** 非终态超过发布宽限时为true；保留原phase，不能据此推断已取消。 */
  status_stale: z.boolean().optional(),
  pool_id: z.string().nullable(),
  group: z.string().nullable(),
  asset_id: z.string().nullable(),
  asset_version: z.string().nullable(),
  request_model: z.string().nullable(),
  effective_model: z.string().nullable(),
  rule_id: z.string().nullable(),
  waiting_ms: z.number(),
  preparing_ms: z.number(),
  last_seen_redis_ms: z.number(),
  body_bytes: z.number(),
  body_storage: z.string().nullable(),
})
/** 旧网关的 request_id 是任务 UUID；兼容转换时关联 ID 留空，不能伪造。 */
export const NativeQueueRequestSchema = NativeQueueRequestFieldsSchema.refine(value => value.queue_request_id !== undefined || z.string().uuid().safeParse(value.request_id).success).transform(value => value.queue_request_id === undefined
  ? { ...value, queue_request_id: value.request_id, request_id: '' }
  : { ...value, queue_request_id: value.queue_request_id })
/** 最新请求优先；游标是扫描位置，空页并不代表扫描结束。@example { cursor: 0, limit: 50 } */
export const NativeQueueRequestsInputSchema = NativeQueueSelectionSchema.extend({ cursor: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(50), pool_id: z.string().max(128).optional(), phase: NativeQueueRequestFieldsSchema.shape.phase.optional(), query: z.string().trim().max(256).optional() })
export const NativeQueueRequestsOutputSchema = z.object({ requests: z.array(NativeQueueRequestSchema), next_cursor: z.number().nullable().optional(), consistency: z.literal('weak') })
/** 请求详情按 UUID 定位。@example { ...selection, queue_request_id: crypto.randomUUID() } */
const NativeQueueTaskInputSchema = NativeQueueSelectionSchema.extend({ queue_request_id: z.string().uuid().optional(), request_id: z.string().uuid().optional() })
const oneTaskId = (value: { queue_request_id?: string, request_id?: string }) => Boolean(value.queue_request_id) !== Boolean(value.request_id)
/** request_id 输入仅兼容旧 Admin，始终是任务 UUID；新客户端使用 queue_request_id。 */
export const NativeQueueDetailInputSchema = NativeQueueTaskInputSchema.refine(oneTaskId)
/** 取消必须提交所见保存版本、原请求代次、幂等操作 ID 与原因。@example { ...detail, expected_config_version: 3, expected_generation: '...', operation_id: '...', reason: 'operator request' } */
export const NativeQueueCancelInputSchema = NativeQueueTaskInputSchema.extend({ expected_config_version: z.number().int().nonnegative(), expected_generation: z.string().uuid(), operation_id: z.string().uuid(), reason: z.string().trim().min(1).max(512) }).refine(oneTaskId)
/** 池暂停/恢复校验保存配置版本与池控制版本，防止旧页面操作新 namespace。@example { ...selection, expected_config_version: 3, pool_id: 'gpu', paused: true, expected_control_revision: 0, operation_id: '...', reason: 'maintenance' } */
export const NativeQueuePoolControlInputSchema = NativeQueueSelectionSchema.extend({ expected_config_version: z.number().int().nonnegative(), pool_id: SpacegateNameSchema, paused: z.boolean(), expected_control_revision: z.number().int().nonnegative(), operation_id: z.string().uuid(), reason: z.string().trim().min(1).max(512) })
/** 快照中的组计数来自存活租约；queued 包含 preparing，executing 包含 granted/running。@example { group_id: '...', pool_id: 'gpu', queued: 1, executing: 2 } */
export const NativeQueueSnapshotSchema = z.object({
  /** Admin 本轮验证的保存配置版本；用于防止其他编辑会话更新后误报已应用。 */
  saved_version: z.number().int().nonnegative(),
  /** Admin 本轮验证的目标修订号；用于阻止旧页面操作新连接。 */
  target_revision: z.number().int().min(1).max(2147483647).nullable().optional(),
  config_matches: z.boolean().nullable().optional(),
  config_mismatch_reason: z.string().nullable().optional(),
  namespace: z.string(),
  redis_now_ms: z.number(),
  state: z.string(),
  epoch: z.string().nullable(),
  recorded_run_id: z.string().nullable().optional(),
  observed_run_id: z.string().nullable().optional(),
  has_residual_keys: z.boolean().optional(),
  config_fingerprint: z.string(),
  /** 当前队列运行时实际使用的 Redis 池容量，旧网关可不返回。 */
  redis_pool_max_size: z.number().int().positive().optional(),
  /** 调度器准备失败的明确原因；null 表示没有失败。 */
  startup_error: z.string().nullable().optional(),
  local_operational: z.boolean(),
  local_draining: z.boolean(),
  pools: z.array(z.object({ pool_id: z.string(), key_by: z.string(), max_concurrent: z.number(), max_waiters: z.number(), paused: z.boolean(), control_revision: z.number() })),
  groups: z.array(z.object({ group_id: z.string(), pool_id: z.string().nullable(), group: z.string().nullable(), queued: z.number(), executing: z.number() })),
  next_cursor: z.string(),
  body: z.object({ managed: z.number(), unassigned: z.number(), due_count: z.number().int().nonnegative().optional() }).nullable(),
})
/** 原生快照的组扫描游标，与请求列表游标分开。@example { ...selection, cursor: '0' } */
export const NativeQueueSnapshotInputSchema = NativeQueueSelectionSchema.extend({ cursor: z.string().regex(/^\d+$/).default('0') })
/** 空 namespace 的显式初始化；不能用于已有 epoch，服务端会再次校验状态。 */
export const NativeQueueBootstrapInputSchema = NativeQueueSelectionSchema.extend({
  expected_config_version: z.number().int().nonnegative(),
  epoch: z.string().uuid(),
  expected_state: z.literal('uninitialized'),
  confirm_drained: z.literal(true),
})
export const NativeQueueBootstrapOutputSchema = z.object({ epoch: z.string().uuid(), state: z.literal('healthy') })
/** 排空当前运行实例本地调度器；用于受控恢复或维护前停止本节点接收。 */
export const NativeQueueDrainInputSchema = NativeQueueSelectionSchema.extend({
  expected_config_version: z.number().int().nonnegative(),
})
export const NativeQueueDrainOutputSchema = z.object({ state: z.string(), idle: z.boolean(), scope: z.string() })
const RedisRunIdSchema = z.string().regex(/^[0-9a-f]{40}$/i)
/** 受控恢复：支持 dry_run 预检与正式提交切换 epoch。 */
export const NativeQueueRecoverInputSchema = NativeQueueSelectionSchema.extend({
  expected_config_version: z.number().int().nonnegative(),
  expected_epoch: z.string().uuid(),
  expected_run_id: RedisRunIdSchema,
  observed_run_id: RedisRunIdSchema,
  new_epoch: z.string().uuid(),
  operation_id: z.string().uuid(),
  confirm_old_instances_stopped: z.literal(true),
  reason: z.string().trim().min(1).max(512),
  dry_run: z.boolean().default(true),
})
export const NativeQueueRecoverOutputSchema = z.object({
  namespace: z.string(),
  previous_epoch: z.string().nullable().optional(),
  epoch: z.string(),
  previous_run_id: z.string().nullable().optional(),
  run_id: z.string(),
  operation_id: z.string(),
  checked_at_ms: z.number().optional(),
  dry_run: z.boolean(),
  state: z.string().optional(),
  local_operational: z.boolean().optional(),
  startup_error: z.string().nullable().optional(),
  checks: z.object({
    keys: z.number(),
    body_records: z.number(),
    request_records: z.number(),
    stale_predispatch: z.number(),
  }).optional(),
})
/** 人工显式清理共享 Redis 中的 namespace 状态（含 control 与残留账本）。 */
export const NativeQueuePurgeInputSchema = NativeQueueSelectionSchema.extend({
  expected_config_version: z.number().int().nonnegative(),
  operation_id: z.string().uuid(),
  confirm_namespace: z.string().trim().min(1).max(128),
  force: z.boolean().default(false),
  reason: z.string().trim().min(1).max(512),
})
export const NativeQueuePurgeOutputSchema = z.object({
  purged: z.literal(true),
  namespace: z.string(),
  operation_id: z.string(),
  force: z.boolean(),
  deleted_keys: z.number().int().nonnegative(),
})
/** 命令回执不含凭据；原生确认语义保持原样。@example { accepted: true, completed: false } */
export const NativeQueueCommandOutputSchema = z.object({ accepted: z.boolean().optional(), completed: z.boolean().optional(), operation_id: z.string().optional(), paused: z.boolean().optional(), revision: z.number().optional() })

export type NativeQueueSelection = z.infer<typeof NativeQueueSelectionSchema>
export type NativeQueueDiscoverInput = z.infer<typeof NativeQueueDiscoverInputSchema>
export type NativeQueueDiscoverOutput = z.infer<typeof NativeQueueDiscoverOutputSchema>
export type NativeQueueSnapshotInput = z.infer<typeof NativeQueueSnapshotInputSchema>
export type NativeQueueBootstrapInput = z.infer<typeof NativeQueueBootstrapInputSchema>
export type NativeQueueBootstrapOutput = z.infer<typeof NativeQueueBootstrapOutputSchema>
export type NativeQueueDrainInput = z.infer<typeof NativeQueueDrainInputSchema>
export type NativeQueueDrainOutput = z.infer<typeof NativeQueueDrainOutputSchema>
export type NativeQueueRecoverInput = z.infer<typeof NativeQueueRecoverInputSchema>
export type NativeQueueRecoverOutput = z.infer<typeof NativeQueueRecoverOutputSchema>
export type NativeQueuePurgeInput = z.infer<typeof NativeQueuePurgeInputSchema>
export type NativeQueuePurgeOutput = z.infer<typeof NativeQueuePurgeOutputSchema>
export type NativeQueueSnapshot = z.infer<typeof NativeQueueSnapshotSchema>
export type NativeQueueRequestsInput = z.infer<typeof NativeQueueRequestsInputSchema>
export type NativeQueueRequestsOutput = z.infer<typeof NativeQueueRequestsOutputSchema>
export type NativeQueueRequest = z.infer<typeof NativeQueueRequestSchema>
export type NativeQueueDetailInput = z.infer<typeof NativeQueueDetailInputSchema>
export type NativeQueueCancelInput = z.infer<typeof NativeQueueCancelInputSchema>
export type NativeQueuePoolControlInput = z.infer<typeof NativeQueuePoolControlInputSchema>

/** 已确认的正文存储位置；不包含 AK/SK，必须与网关当前配置完全一致。@example { provider: 's3', endpoint: 'https://store.example.com', region: 'test', bucket: 'queue', prefix: 'body' } */
export const NativeQueueStorageTargetSchema = z.object({ provider: z.enum(['s3', 'huawei_obs']), endpoint: z.string().min(1), region: z.string(), bucket: z.string().min(1), prefix: z.string() }).strict()
/** 分页只读扫描旧正文账本；游标独立于请求列表。@example { gateway: 'hub', id: { code: 'hai-quota', kind: 'named', name: 'gpu' }, target: 'local', cursor: 0 } */
export const NativeQueueLegacyBodyPreviewInputSchema = NativeQueueSelectionSchema.extend({ cursor: z.number().int().min(0).max(100000000).default(0) })
/** 仅返回对象定位及清理资格，不返回正文或凭据。@example { namespace: 'models', epoch: '...', target: {}, items: [], next_cursor: null } */
export const NativeQueueLegacyBodyPreviewOutputSchema = z.object({
  namespace: z.string(),
  epoch: z.string().uuid(),
  target: NativeQueueStorageTargetSchema,
  items: z.array(z.object({ queue_request_id: z.string().uuid(), object_key: z.string(), managed_bytes: z.number().int().nonnegative(), eligible: z.boolean(), blocked_reason: z.string().nullable() })),
  next_cursor: z.number().int().nonnegative().nullable(),
})
/** 显式确认历史对象原目标；最多清理当前预览页，服务端重新检查每条记录。@example { ...selection, expected_config_version: 3, expected_epoch: '...', storage_target: {}, queue_request_ids: ['...'], confirm_namespace: 'models', confirm_storage_target: true, operation_id: '...', reason: 'discard obsolete bodies' } */
export const NativeQueueLegacyBodyCleanupInputSchema = NativeQueueSelectionSchema.extend({
  expected_config_version: z.number().int().nonnegative(),
  expected_epoch: z.string().uuid(),
  storage_target: NativeQueueStorageTargetSchema,
  queue_request_ids: z.array(z.string().uuid()).min(1).max(50).refine(ids => new Set(ids).size === ids.length),
  confirm_namespace: z.string().min(1).max(128),
  confirm_storage_target: z.literal(true),
  operation_id: z.string().uuid(),
  reason: z.string().trim().min(1).max(512),
})
/** scheduled 仅表示交给清理器，不能当作 OBS 已删除；账本随后按真实删除结果收敛。@example { namespace: 'models', results: [{ queue_request_id: '...', status: 'scheduled', reason: null }] } */
export const NativeQueueLegacyBodyCleanupOutputSchema = z.object({ namespace: z.string(), results: z.array(z.object({ queue_request_id: z.string().uuid(), status: z.enum(['scheduled', 'already_scheduled', 'skipped']), reason: z.string().nullable() })) })
export type NativeQueueLegacyBodyPreviewInput = z.infer<typeof NativeQueueLegacyBodyPreviewInputSchema>
export type NativeQueueLegacyBodyPreviewOutput = z.infer<typeof NativeQueueLegacyBodyPreviewOutputSchema>
export type NativeQueueLegacyBodyCleanupInput = z.infer<typeof NativeQueueLegacyBodyCleanupInputSchema>
export type NativeQueueLegacyBodyCleanupOutput = z.infer<typeof NativeQueueLegacyBodyCleanupOutputSchema>
