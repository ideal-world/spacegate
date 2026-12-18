import type { HaiResult } from '@h-ai/core'
import type { NativeQueueBootstrapInput, NativeQueueBootstrapOutput, NativeQueueCancelInput, NativeQueueDetailInput, NativeQueueDiscoverInput, NativeQueueDiscoverOutput, NativeQueueDrainInput, NativeQueueDrainOutput, NativeQueueLegacyBodyCleanupInput, NativeQueueLegacyBodyPreviewInput, NativeQueuePoolControlInput, NativeQueuePurgeInput, NativeQueuePurgeOutput, NativeQueueRecoverInput, NativeQueueRecoverOutput, NativeQueueRequestsInput, NativeQueueRequestsOutput, NativeQueueSelection, NativeQueueSnapshotInput, NativeQueueTargetSettings, NativeQueueTargetsSchema, PluginInstanceId } from 'spacegate-admin-contract'
import type { z } from 'zod'
import type { SpacegateUpstreamClient } from './spacegate-upstream-client.js'
import process from 'node:process'
import { core, err, HaiCommonError, ok } from '@h-ai/core'
import { NativeQueueBootstrapOutputSchema, NativeQueueCommandOutputSchema, NativeQueueDrainOutputSchema, NativeQueueEnvironmentTargetsSchema, NativeQueueLegacyBodyCleanupOutputSchema, NativeQueueLegacyBodyPreviewOutputSchema, NativeQueuePurgeOutputSchema, NativeQueueRecoverOutputSchema, NativeQueueRequestSchema, NativeQueueRequestsOutputSchema, NativeQueueSnapshotSchema, PluginInstanceIdSchema } from 'spacegate-admin-contract'
/** 服务端原生目标白名单；gateway 是 Admin 配置键，runtimeGateway 是网关运行时 Redis registry 的 gateway name；tokenEnv 指向私有部署凭据，不向浏览器暴露。@example { id: 'local', gateway: 'hub', runtimeGateway: 'hub-dev', baseUrl: 'http://gateway:8888', tokenEnv: 'HAI_QUEUE_ADMIN_TOKEN' } */
type Target = z.infer<typeof NativeQueueTargetsSchema>[number]
/** 一次逻辑操作固定目标及其修订，避免跨连接拼接结果。 */
type TargetSnapshot = Pick<NativeQueueTargetSettings, 'targets' | 'revision'>
type ConfigSource = Pick<SpacegateUpstreamClient, 'gatewayGet' | 'routeList' | 'pluginGet'> & Partial<Pick<SpacegateUpstreamClient, 'pluginList'>>
interface Options {
  targets?: Target[]
  /** 每次操作读取当前生效目标；一次操作使用同一份目标快照。 */
  loadTargets?: () => Promise<HaiResult<TargetSnapshot>>
  token?: (env: string) => string | undefined
  fetchFn?: typeof fetch
}
/** 创建管理代理；每次操作重新验证网关绑定，URL 与 namespace 均不来自浏览器。@example const client = createNativeQueueClient(upstream) */
export function createNativeQueueClient(source: ConfigSource, options: Options = {}) {
  async function targets(): Promise<HaiResult<TargetSnapshot>> {
    if (options.loadTargets)
      return options.loadTargets()
    try {
      const loaded = core.config.get<Record<string, unknown>>('spacegate')
      const raw: unknown = options.targets ?? loaded?.nativeQueueTargets ?? JSON.parse(process.env.HAI_SPACEGATE_NATIVEQUEUETARGETS || '[]')
      const result = NativeQueueEnvironmentTargetsSchema.safeParse(raw)
      return result.success ? ok({ targets: result.data, revision: null }) : err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_targets_invalid')
    }
    catch {
      return err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_targets_invalid')
    }
  }
  async function discover(input: NativeQueueDiscoverInput, configuredTargets?: TargetSnapshot): Promise<HaiResult<NativeQueueDiscoverOutput>> {
    const [gateway, routes] = await Promise.all([source.gatewayGet({ name: input.gateway }), source.routeList({ gateway: input.gateway })])
    if (!gateway.success)
      return gateway
    if (!routes.success)
      return routes
    if (gateway.data.version !== routes.data.version)
      return err(HaiCommonError.CONFLICT, 'queue_configuration_changed')
    const bindings = new Map<string, {
      id: PluginInstanceId
      bindings: string[]
    }>()
    function collect(value: unknown, scope: string) {
      const object = record(value)
      if (!Array.isArray(object.plugins))
        return
      for (const value of object.plugins) {
        const ref = record(value)
        const parsed = PluginInstanceIdSchema.safeParse({ code: ref.code, kind: ref.kind, ...(ref.kind === 'named' ? { name: ref.name } : ref.kind === 'anon' ? { uid: ref.uid } : {}) })
        if (!parsed.success || parsed.data.code !== 'hai-quota')
          continue
        const key = JSON.stringify(parsed.data)
        const item = bindings.get(key) ?? { id: parsed.data, bindings: [] }
        item.bindings.push(scope)
        bindings.set(key, item)
      }
    }
    collect(gateway.data.gateway, 'gateway')
    for (const item of routes.data.items) {
      collect(item.route, `route:${item.name}`)
      const rules = record(item.route).rules
      if (!Array.isArray(rules))
        continue
      rules.forEach((rule, index) => {
        collect(rule, `route:${item.name}/rule:${index + 1}`)
        const backends = record(rule).backends
        if (Array.isArray(backends))
          backends.forEach((backend, backendIndex) => collect(backend, `route:${item.name}/rule:${index + 1}/backend:${backendIndex + 1}`))
      })
    }
    const items: NativeQueueDiscoverOutput['items'] = []
    for (const binding of bindings.values()) {
      const result = await source.pluginGet({ id: binding.id })
      if (!result.success)
        return result
      if (result.data.version !== gateway.data.version)
        return err(HaiCommonError.CONFLICT, 'queue_configuration_changed')
      const plugin = record(result.data.plugin)
      const queue = record(record(plugin.spec).queue)
      items.push({ ...binding, label: String(plugin.display_name || (binding.id.kind === 'named' ? binding.id.name : binding.id.kind === 'anon' ? binding.id.uid : binding.id.code)), namespace: typeof queue.namespace === 'string' ? queue.namespace : '', enabled: queue.enabled === true, managementEnabled: record(queue.management).enabled === true, queue })
    }
    if (bindings.size === 0 && source.pluginList) {
      const plugins = await source.pluginList({ code: 'hai-quota' })
      if (!plugins.success)
        return plugins
      if (plugins.data.items.length === 0)
        return err(HaiCommonError.NOT_FOUND, 'queue_plugin_not_found')
    }
    const configured = configuredTargets ? ok(configuredTargets) : await targets()
    if (!configured.success)
      return configured
    return ok({ management_api_version: 2 as const, items, target_revision: configured.data.revision, targets: configured.data.targets.filter(target => target.gateway === input.gateway).map(({ id }) => ({ id })), version: gateway.data.version })
  }
  async function request<T>(input: NativeQueueSelection, path: string, output: z.ZodType<T>, method = 'GET', body?: unknown, query?: URLSearchParams, timeoutMs = 5000, configuredTargets?: TargetSnapshot, discoveredConfig?: NativeQueueDiscoverOutput): Promise<HaiResult<T>> {
    const configured = configuredTargets ? ok(configuredTargets) : await targets()
    if (!configured.success)
      return configured
    if ((input.expected_target_revision !== undefined && input.expected_target_revision !== configured.data.revision)
      || (method === 'POST' && path !== '/snapshot' && configured.data.revision !== null && input.expected_target_revision === undefined)) {
      return err(HaiCommonError.CONFLICT, 'queue_targets_changed')
    }
    const config = discoveredConfig ? ok(discoveredConfig) : await discover({ gateway: input.gateway }, configured.data)
    if (!config.success)
      return config
    if ('expected_config_version' in input && input.expected_config_version !== config.data.version)
      return err(HaiCommonError.CONFLICT, 'queue_configuration_changed')
    const plugin = config.data.items.find(item => JSON.stringify(item.id) === JSON.stringify(input.id))
    if (!plugin)
      return err(HaiCommonError.FORBIDDEN, 'queue_plugin_not_bound')
    if (!plugin.enabled)
      return err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_disabled')
    if (!plugin.managementEnabled)
      return err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_management_disabled')
    const target = configured.data.targets.find(item => item.id === input.target && item.gateway === input.gateway)
    if (!target)
      return err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_target_not_configured')
    const token = options.token ? options.token(target.tokenEnv) : process.env[target.tokenEnv]
    if (!token || token.length < 32)
      return err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_management_not_configured')
    const url = new URL(`${target.baseUrl.replace(/\/+$/, '')}/management/hai-quota/v1/namespaces/${encodeURIComponent(plugin.namespace)}${path}`)
    if (query)
      url.search = query.toString()
    try {
      const payload = path === '/snapshot' ? { plugin_id: input.id, expected_queue: plugin.queue, cursor: Number(query?.get('cursor') ?? 0) } : body
      const response = await (options.fetchFn ?? fetch)(url, { method, headers: { 'authorization': `Bearer ${token}`, 'x-hai-queue-gateway': target.runtimeGateway ?? input.gateway, 'content-type': 'application/json' }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
      const data: unknown = await response.json()
      if (!response.ok) {
        const allowed = new Set(['queue_legacy_body_target_changed', 'queue_namespace_not_found', 'queue_management_disabled', 'queue_management_not_configured', 'queue_management_unauthorized', 'queue_management_forbidden', 'queue_redis_unavailable', 'queue_recovery_required', 'queue_recovery_busy', 'queue_recovery_body_pending', 'queue_recovery_unknown_requests', 'queue_recovery_scan_limit', 'queue_purge_busy', 'queue_body_unavailable', 'queue_body_budget_exhausted', 'queue_config_conflict', 'queue_state_conflict', 'queue_invalid_request', 'queue_pool_not_found', 'request_not_found', 'request_already_terminal', 'operation_conflict'])
        const code = record(data).code
        return err(response.status === 401 ? HaiCommonError.UNAUTHORIZED : response.status === 403 ? HaiCommonError.FORBIDDEN : response.status === 409 ? HaiCommonError.CONFLICT : HaiCommonError.SERVICE_UNAVAILABLE, typeof code === 'string' && allowed.has(code) ? code : 'queue_upstream_error')
      }
      const parsed = output.safeParse(path === '/snapshot' ? { ...record(data), saved_version: config.data.version, target_revision: configured.data.revision } : data)
      return parsed.success ? ok(parsed.data) : err(HaiCommonError.API_ERROR, 'queue_invalid_response')
    }
    catch {
      return err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_upstream_unavailable')
    }
  }
  return {
    discover,
    legacyBodyPreview: (input: NativeQueueLegacyBodyPreviewInput) => request(input, '/body/legacy', NativeQueueLegacyBodyPreviewOutputSchema, 'GET', undefined, new URLSearchParams({ cursor: String(input.cursor) })),
    legacyBodyCleanup: (input: NativeQueueLegacyBodyCleanupInput) => request(input, '/body/legacy', NativeQueueLegacyBodyCleanupOutputSchema, 'POST', { expected_epoch: input.expected_epoch, storage_target: input.storage_target, queue_request_ids: input.queue_request_ids, confirm_namespace: input.confirm_namespace, confirm_storage_target: input.confirm_storage_target, operation_id: input.operation_id, reason: input.reason }),
    snapshot: (input: NativeQueueSnapshotInput) => request(input, '/snapshot', NativeQueueSnapshotSchema, 'POST', undefined, new URLSearchParams({ cursor: input.cursor ?? '0' })),
    bootstrap: (input: NativeQueueBootstrapInput): Promise<HaiResult<NativeQueueBootstrapOutput>> => request(input, '/bootstrap', NativeQueueBootstrapOutputSchema, 'POST', { epoch: input.epoch, expected_state: input.expected_state, confirm_drained: input.confirm_drained }),
    drain: (input: NativeQueueDrainInput): Promise<HaiResult<NativeQueueDrainOutput>> => request(input, '/drain', NativeQueueDrainOutputSchema, 'POST'),
    recover: (input: NativeQueueRecoverInput): Promise<HaiResult<NativeQueueRecoverOutput>> => request(input, '/recover', NativeQueueRecoverOutputSchema, 'POST', { expected_epoch: input.expected_epoch, expected_run_id: input.expected_run_id, observed_run_id: input.observed_run_id, new_epoch: input.new_epoch, operation_id: input.operation_id, confirm_old_instances_stopped: input.confirm_old_instances_stopped, reason: input.reason, dry_run: input.dry_run }),
    purge: (input: NativeQueuePurgeInput): Promise<HaiResult<NativeQueuePurgeOutput>> => request(input, '/purge', NativeQueuePurgeOutputSchema, 'POST', { operation_id: input.operation_id, confirm_namespace: input.confirm_namespace, force: input.force, reason: input.reason }),
    requests: async (input: NativeQueueRequestsInput): Promise<HaiResult<NativeQueueRequestsOutput>> => {
      const configured = await targets()
      if (!configured.success)
        return configured
      const needle = input.query?.trim().toLowerCase()
      const limit = input.limit ?? 50
      let cursor = input.cursor ?? 0
      const visitedCursors = new Set([cursor])
      const rows: NativeQueueRequestsOutput['requests'] = []
      // 模糊搜索只读管理投影；单批最多十页，保留真实游标供用户继续扫描。
      const deadline = Date.now() + 4000
      const config = needle ? await discover({ gateway: input.gateway }, configured.data) : null
      if (config && !config.success)
        return config
      const selection = config?.success ? { ...input, expected_config_version: config.data.version } : input
      for (let page = 0; page < (needle ? 10 : 1); page++) {
        const query = new URLSearchParams({ cursor: String(cursor), limit: String(limit - rows.length) })
        if (input.pool_id)
          query.set('pool_id', input.pool_id)
        if (input.phase)
          query.set('phase', input.phase)
        if (needle && page > 0 && config?.success) {
          const latestGateway = await source.gatewayGet({ name: input.gateway })
          if (!latestGateway.success)
            return latestGateway
          if (latestGateway.data.version !== config.data.version)
            return err(HaiCommonError.CONFLICT, 'queue_configuration_changed')
        }
        const result = await request(selection, '/requests', NativeQueueRequestsOutputSchema, 'GET', undefined, query, needle ? Math.max(1, deadline - Date.now()) : 5000, configured.data, config?.success ? config.data : undefined)
        if (!result.success)
          return result
        if (!needle)
          return result
        rows.push(...result.data.requests.filter(row => row.queue_request_id.toLowerCase().includes(needle) || row.request_id.toLowerCase().includes(needle)))
        const next = result.data.next_cursor ?? null
        // 新网关按最新优先返回递减游标；兼容旧网关的递增游标，但拒绝循环分页。
        if (next !== null && visitedCursors.has(next))
          return err(HaiCommonError.API_ERROR, 'queue_invalid_response')
        if (next === null || rows.length >= limit || Date.now() >= deadline || page === 9)
          return ok({ requests: rows, next_cursor: next, consistency: 'weak' as const })
        cursor = next
        visitedCursors.add(cursor)
      }
      return ok({ requests: rows, next_cursor: cursor, consistency: 'weak' as const })
    },
    detail: (input: NativeQueueDetailInput) => request(input, `/requests/${encodeURIComponent(input.queue_request_id ?? input.request_id ?? '')}`, NativeQueueRequestSchema),
    cancel: (input: NativeQueueCancelInput) => request(input, `/requests/${encodeURIComponent(input.queue_request_id ?? input.request_id ?? '')}/cancel`, NativeQueueCommandOutputSchema, 'POST', { operation_id: input.operation_id, expected_generation: input.expected_generation, reason: input.reason }),
    poolControl: (input: NativeQueuePoolControlInput) => request(input, `/pools/${encodeURIComponent(input.pool_id)}/${input.paused ? 'pause' : 'resume'}`, NativeQueueCommandOutputSchema, 'POST', { operation_id: input.operation_id, expected_control_revision: input.expected_control_revision, reason: input.reason }),
  }
}
/** 只缩窄对象，不将外部 JSON 强转成业务类型。 */
function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
