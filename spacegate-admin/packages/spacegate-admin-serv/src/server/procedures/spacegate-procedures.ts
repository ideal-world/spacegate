import type { ServContext } from '@h-ai/serv'
import type { SpacegateUpstreamClient } from '../upstream/spacegate-upstream-client.js'
import { serv } from '@h-ai/serv'
import { spacegateContract } from 'spacegate-admin-contract'
import { recordAudit } from '../admin-service.js'
import { createNativeQueueTargetService } from '../native-queue-targets.js'
import { createNativeQueueClient } from '../upstream/native-queue-client.js'

/**
 * SpaceGate 管理 procedures。
 *
 * 所有读写路由都要求 `admin` 角色；普通用户只能访问个人资料/会话接口。
 * handler 保持薄层，把校验后的 camelCase 输入交给上游适配器，并原样返回 HaiResult。
 * @param client - 进程内共享的上游客户端（JWT 缓存和版本快照随之复用）
 * @returns 可直接挂载到工程级 procedures 的 router
 * @example
 * ```ts
 * const procedures = createSpacegateProcedures(createSpacegateUpstreamClient())
 * ```
 */
export function createSpacegateProcedures(client: SpacegateUpstreamClient) {
  const targetService = createNativeQueueTargetService(client)
  const nativeQueue = createNativeQueueClient(client, { loadTargets: () => targetService.resolve() })
  return serv.implement(spacegateContract).context<ServContext>().route('config.names').role('admin').handle(() => client.configNames()).route('config.get').role('admin').handle(({ input }) => client.configGet(input)).route('config.update').role('admin').handle(({ input }) => client.configUpdate(input)).route('gateway.get').role('admin').handle(({ input }) => client.gatewayGet(input)).route('gateway.upsert').role('admin').handle(({ input }) => client.gatewayUpsert(input)).route('gateway.delete').role('admin').handle(({ input }) => client.gatewayDelete(input)).route('route.list').role('admin').handle(({ input }) => client.routeList(input)).route('route.get').role('admin').handle(({ input }) => client.routeGet(input)).route('route.upsert').role('admin').handle(({ input }) => client.routeUpsert(input)).route('route.rename').role('admin').handle(({ input }) => client.routeRename(input)).route('route.delete').role('admin').handle(({ input }) => client.routeDelete(input)).route('plugin.list').role('admin').handle(({ input }) => client.pluginList(input)).route('plugin.get').role('admin').handle(({ input }) => client.pluginGet(input)).route('plugin.upsert').role('admin').handle(({ input }) => client.pluginUpsert(input)).route('plugin.delete').role('admin').handle(({ input }) => client.pluginDelete(input)).route('plugin.catalog').role('admin').handle(() => client.pluginCatalog()).route('plugin.attrAll').role('admin').handle(() => client.pluginAttrAll()).route('plugin.attr').role('admin').handle(({ input }) => client.pluginAttr(input)).route('plugin.schema').role('admin').handle(({ input }) => client.pluginSchema(input)).route('plugin.wasmSchema').role('admin').handle(({ input }) => client.pluginWasmSchema(input)).route('plugin.previewWasmSchema').role('admin').handle(({ input }) => client.pluginPreviewWasmSchema(input)).route('plugin.refresh').role('admin').handle(() => client.pluginRefresh()).route('discovery.instances').role('admin').handle(() => client.discoveryInstances()).route('discovery.health').role('admin').handle(() => client.discoveryHealth()).route('discovery.observability').role('admin').handle(({ input }) => client.discoveryObservability(input)).route('discovery.reloadGateway').role('admin').handle(({ input }) => client.discoveryReloadGateway(input)).route('discovery.reloadGlobal').role('admin').handle(({ input }) => client.discoveryReloadGlobal(input)).route('discovery.reloadRoute').role('admin').handle(({ input }) => client.discoveryReloadRoute(input)).route('discovery.previewReloadDylibs').role('admin').handle(({ input }) => client.discoveryPreviewReloadDylibs(input)).route('discovery.reloadDylibs').role('admin').handle(async ({ input, context }) => {
    const result = await client.discoveryReloadDylibs(input)
    if (result.success && result.data.executed) {
      await recordAudit(context, 'update', 'native-plugin-reload', input.instance, {
        updatedCodes: result.data.report?.updatedCodes ?? [],
        skippedUnchanged: result.data.report?.skippedUnchanged ?? 0,
        rejectedCount: result.data.report?.rejectedCount ?? 0,
      })
    }
    return result
  }).route('discovery.backends').role('admin').handle(() => client.discoveryBackends()).route('nativeQueue.targets.get').role('admin').handle(() => targetService.read()).route('nativeQueue.targets.save').role('admin').handle(async ({ input, context }) => {
    const result = await targetService.save(input, context.session.userId)
    if (result.success)
      await recordAudit(context, 'update', 'native-queue-targets', '1', { revision: result.data.revision, targetIds: result.data.targets.map(target => target.id), gateways: [...new Set(result.data.targets.map(target => target.gateway))] })
    return result
  }).route('nativeQueue.discover').role('admin').handle(({ input }) => nativeQueue.discover(input)).route('nativeQueue.snapshot').role('admin').handle(({ input }) => nativeQueue.snapshot(input)).route('nativeQueue.bootstrap').role('admin').handle(({ input }) => nativeQueue.bootstrap(input)).route('nativeQueue.drain').role('admin').handle(async ({ input, context }) => {
    const result = await nativeQueue.drain(input)
    if (result.success)
      await recordAudit(context, 'update', 'native-queue-drain', `${input.gateway}/${input.target}`, { id: input.id, state: result.data.state, idle: result.data.idle })
    return result
  }).route('nativeQueue.recover').role('admin').handle(async ({ input, context }) => {
    const result = await nativeQueue.recover(input)
    if (result.success && !input.dry_run)
      await recordAudit(context, 'update', 'native-queue-recover', `${input.gateway}/${input.target}`, { id: input.id, operationId: input.operation_id, newEpoch: input.new_epoch, reason: input.reason })
    return result
  }).route('nativeQueue.purge').role('admin').handle(async ({ input, context }) => {
    const result = await nativeQueue.purge(input)
    if (result.success)
      await recordAudit(context, 'delete', 'native-queue-purge', `${input.gateway}/${input.target}`, { id: input.id, namespace: result.data.namespace, operationId: input.operation_id, force: input.force, deletedKeys: result.data.deleted_keys, reason: input.reason })
    return result
  }).route('nativeQueue.legacyBodyPreview').role('admin').handle(({ input }) => nativeQueue.legacyBodyPreview(input)).route('nativeQueue.legacyBodyCleanup').role('admin').handle(async ({ input, context }) => {
    const result = await nativeQueue.legacyBodyCleanup(input)
    if (result.success)
      await recordAudit(context, 'delete', 'native-queue-legacy-body', `${input.gateway}/${input.target}`, { id: input.id, namespace: result.data.namespace, operationId: input.operation_id, requestIds: input.queue_request_ids, results: result.data.results, reason: input.reason })
    return result
  }).route('nativeQueue.requests').role('admin').handle(({ input }) => nativeQueue.requests(input)).route('nativeQueue.detail').role('admin').handle(({ input }) => nativeQueue.detail(input)).route('nativeQueue.cancel').role('admin').handle(({ input }) => nativeQueue.cancel(input)).route('nativeQueue.poolControl').role('admin').handle(({ input }) => nativeQueue.poolControl(input)).route('aiQueue.schema').role('admin').handle(({ input }) => client.aiQueueSchema(input)).route('aiQueue.readme').role('admin').handle(({ input }) => client.aiQueueReadme(input)).route('aiQueue.rules').role('admin').handle(({ input }) => client.aiQueueRules(input)).route('aiQueue.upsert').role('admin').handle(({ input }) => client.aiQueueUpsert(input)).route('aiQueue.delete').role('admin').handle(({ input }) => client.aiQueueDelete(input)).route('aiQueue.resolve').role('admin').handle(({ input }) => client.aiQueueResolve(input)).build()
}
