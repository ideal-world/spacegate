import type { ServContext } from '@h-ai/serv'
import type { PluginInstanceId } from 'spacegate-admin-contract'
import type { SpacegateUpstreamClient } from '../upstream/spacegate-upstream-client.js'
import { serv } from '@h-ai/serv'
import { spacegateContract } from 'spacegate-admin-contract'
import { recordAudit } from '../admin-service.js'

/**
 * 将插件实例标识格式化为稳定的审计资源 ID，不含插件运行时 `spec` 明文。
 * @param id - 插件实例标识（named / anon / mono）
 * @returns 可用于审计检索的紧凑资源 ID
 * @example
 * ```ts
 * formatPluginResourceId({ code: 'wasm.auth', kind: 'named', name: 'bind-1' })
 * // => 'wasm.auth:named:bind-1'
 * ```
 */
function formatPluginResourceId(id: PluginInstanceId): string {
  if (id.kind === 'named')
    return `${id.code}:named:${id.name}`
  if (id.kind === 'anon')
    return `${id.code}:anon:${id.uid}`
  return `${id.code}:mono`
}

/**
 * SpaceGate 管理 procedures。
 *
 * 所有读写路由都要求 `admin` 角色；普通用户只能访问个人资料/会话接口。
 * 写操作与热重载成功后统一调用 `recordAudit` 记录动作、资源标识和版本元数据，
 * 严禁把插件 `spec`、路由/网关原始配置体或认证凭据写入审计明细。
 * @param client - 进程内共享的上游客户端（JWT 缓存和版本快照随之复用）
 * @returns 可直接挂载到工程级 procedures 的 router
 * @example
 * ```ts
 * const procedures = createSpacegateProcedures(createSpacegateUpstreamClient())
 * ```
 */
export function createSpacegateProcedures(client: SpacegateUpstreamClient) {
  return serv.implement(spacegateContract).context<ServContext>().route('config.names').role('admin').handle(() => client.configNames()).route('config.get').role('admin').handle(({ input }) => client.configGet(input)).route('config.update').role('admin').handle(async ({ input, context }) => {
    const result = await client.configUpdate(input)
    if (result.success) {
      await recordAudit(context, 'update', 'spacegate-config', undefined, {
        baseVersion: input.version,
        version: result.data.version,
      })
    }
    return result
  }).route('gateway.get').role('admin').handle(({ input }) => client.gatewayGet(input)).route('gateway.upsert').role('admin').handle(async ({ input, context }) => {
    const result = await client.gatewayUpsert(input)
    if (result.success) {
      await recordAudit(context, input.create ? 'create' : 'update', 'spacegate-gateway', input.name, {
        baseVersion: input.version,
        version: result.data.version,
      })
    }
    return result
  }).route('gateway.delete').role('admin').handle(async ({ input, context }) => {
    const result = await client.gatewayDelete(input)
    if (result.success) {
      await recordAudit(context, 'delete', 'spacegate-gateway', input.name, {
        baseVersion: input.version,
        version: result.data.version,
      })
    }
    return result
  }).route('route.list').role('admin').handle(({ input }) => client.routeList(input)).route('route.get').role('admin').handle(({ input }) => client.routeGet(input)).route('route.upsert').role('admin').handle(async ({ input, context }) => {
    const result = await client.routeUpsert(input)
    if (result.success) {
      await recordAudit(context, input.create ? 'create' : 'update', 'spacegate-route', `${input.gateway}/${input.route}`, {
        gateway: input.gateway,
        route: input.route,
        baseVersion: input.version,
        version: result.data.version,
      })
    }
    return result
  }).route('route.rename').role('admin').handle(async ({ input, context }) => {
    const result = await client.routeRename(input)
    if (result.success) {
      await recordAudit(context, 'rename', 'spacegate-route', `${input.gateway}/${input.newName}`, {
        gateway: input.gateway,
        previousRoute: input.route,
        route: input.newName,
        baseVersion: input.version,
        version: result.data.version,
      })
    }
    return result
  }).route('route.delete').role('admin').handle(async ({ input, context }) => {
    const result = await client.routeDelete(input)
    if (result.success) {
      await recordAudit(context, 'delete', 'spacegate-route', `${input.gateway}/${input.route}`, {
        gateway: input.gateway,
        route: input.route,
        baseVersion: input.version,
        version: result.data.version,
      })
    }
    return result
  }).route('plugin.list').role('admin').handle(({ input }) => client.pluginList(input)).route('plugin.get').role('admin').handle(({ input }) => client.pluginGet(input)).route('plugin.upsert').role('admin').handle(async ({ input, context }) => {
    const result = await client.pluginUpsert(input)
    if (result.success) {
      await recordAudit(context, input.create ? 'create' : 'update', 'spacegate-plugin', formatPluginResourceId(input.plugin.id), {
        code: input.plugin.id.code,
        kind: input.plugin.id.kind,
        displayName: input.plugin.displayName,
        baseVersion: input.version,
        version: result.data.version,
      })
    }
    return result
  }).route('plugin.delete').role('admin').handle(async ({ input, context }) => {
    const result = await client.pluginDelete(input)
    if (result.success) {
      await recordAudit(context, 'delete', 'spacegate-plugin', formatPluginResourceId(input.id), {
        code: input.id.code,
        kind: input.id.kind,
        baseVersion: input.version,
        version: result.data.version,
      })
    }
    return result
  }).route('plugin.catalog').role('admin').handle(() => client.pluginCatalog()).route('plugin.attrAll').role('admin').handle(() => client.pluginAttrAll()).route('plugin.attr').role('admin').handle(({ input }) => client.pluginAttr(input)).route('plugin.schema').role('admin').handle(({ input }) => client.pluginSchema(input)).route('plugin.wasmSchema').role('admin').handle(({ input }) => client.pluginWasmSchema(input)).route('plugin.previewWasmSchema').role('admin').handle(({ input }) => client.pluginPreviewWasmSchema(input)).route('plugin.refresh').role('admin').handle(async ({ context }) => {
    const result = await client.pluginRefresh()
    if (result.success) {
      await recordAudit(context, 'refresh', 'spacegate-plugin-catalog', undefined, {
        count: result.data.items.length,
        version: result.data.version,
      })
    }
    return result
  }).route('discovery.instances').role('admin').handle(() => client.discoveryInstances()).route('discovery.health').role('admin').handle(() => client.discoveryHealth()).route('discovery.observability').role('admin').handle(({ input }) => client.discoveryObservability(input)).route('discovery.reloadGateway').role('admin').handle(async ({ input, context }) => {
    const result = await client.discoveryReloadGateway(input)
    if (result.success) {
      await recordAudit(context, 'reload', 'spacegate-gateway', `${input.instance}/${input.gateway}`, {
        instance: input.instance,
        gateway: input.gateway,
        version: result.data.version,
      })
    }
    return result
  }).route('discovery.reloadGlobal').role('admin').handle(async ({ input, context }) => {
    const result = await client.discoveryReloadGlobal(input)
    if (result.success) {
      await recordAudit(context, 'reload', 'spacegate-global', input.instance, {
        instance: input.instance,
        version: result.data.version,
      })
    }
    return result
  }).route('discovery.reloadRoute').role('admin').handle(async ({ input, context }) => {
    const result = await client.discoveryReloadRoute(input)
    if (result.success) {
      await recordAudit(context, 'reload', 'spacegate-route', `${input.instance}/${input.gateway}/${input.route}`, {
        instance: input.instance,
        gateway: input.gateway,
        route: input.route,
        version: result.data.version,
      })
    }
    return result
  }).route('discovery.previewReloadDylibs').role('admin').handle(({ input }) => client.discoveryPreviewReloadDylibs(input)).route('discovery.reloadDylibs').role('admin').handle(async ({ input, context }) => {
    const result = await client.discoveryReloadDylibs(input)
    if (result.success && result.data.executed) {
      await recordAudit(context, 'update', 'native-plugin-reload', input.instance, {
        updatedCodes: result.data.report?.updatedCodes ?? [],
        skippedUnchanged: result.data.report?.skippedUnchanged ?? 0,
        rejectedCount: result.data.report?.rejectedCount ?? 0,
      })
    }
    return result
  }).route('discovery.backends').role('admin').handle(() => client.discoveryBackends()).build()
}
