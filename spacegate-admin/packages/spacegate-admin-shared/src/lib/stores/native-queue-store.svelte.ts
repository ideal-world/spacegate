import type { NativeQueueDiscoverOutput, NativeQueueLegacyBodyCleanupOutput, NativeQueueLegacyBodyPreviewOutput, NativeQueuePurgeOutput, NativeQueueRecoverOutput, NativeQueueRequest, NativeQueueSelection, NativeQueueSnapshot } from 'spacegate-admin-contract'
import { managementApi } from '../api/api-client.js'

type QueueItem = NativeQueueDiscoverOutput['items'][number]
/**
 原生控制台独立请求所有权；切换网关/目标后旧响应失效，轮询始终串行。@example const queue = new NativeQueueStore();
await queue.open('hai-hub');
queue.dispose()
 */
export class NativeQueueStore {
    gateway = $state('')
    items = $state<QueueItem[]>([])
    targets = $state<Array<{
        id: string
    }>>([])

    selected = $state('')
    target = $state('')
    version = $state(0)
    /** 页面所见目标修订；undefined 兼容旧 Admin，null 表示环境目标。 */
    targetRevision = $state<number | null | undefined>(undefined)
    discovering = $state(false)
    refreshing = $state(false)
    error = $state('')
    snapshotError = $state('')
    requestsError = $state('')
    detailError = $state('')
    detailLoading = $state(false)
    snapshot = $state<NativeQueueSnapshot | null>(null)
    requests = $state<NativeQueueRequest[]>([])
    detail = $state<NativeQueueRequest | null>(null)
    detailId = $state('')
    updatedAt = $state<number | null>(null)
    refreshInterval = $state<number | null>(2000)
    pool = $state('')
    query = $state('')
    phase = $state<NativeQueueRequest['phase'] | ''>('')
    cursor = $state(0)
    nextCursor = $state<number | null>(null)
    previousCursors = $state<number[]>([])
    groupCursor = $state('0')
    actionPending = $state(false)
    actionError = $state('')
    notice = $state('')
    bootstrapPending = $state(false)
    maintenancePending = $state(false)
    maintenanceError = $state('')
    maintenanceNotice = $state('')
    recoveryPreview = $state<NativeQueueRecoverOutput | null>(null)
    lastPurge = $state<NativeQueuePurgeOutput | null>(null)
    legacyBodyPreview = $state<NativeQueueLegacyBodyPreviewOutput | null>(null)
    legacyBodyResults = $state<NativeQueueLegacyBodyCleanupOutput | null>(null)
    private legacyBodyOperation = ''
    private legacyAdmin = true
    private requestIdentity(id: string) { return this.legacyAdmin ? { request_id: id } : { queue_request_id: id } }
    private normalizeRequest(request: NativeQueueRequest): NativeQueueRequest {
        return request.queue_request_id ? request : { ...request, queue_request_id: request.request_id, request_id: '' }
    }

    private configurationChanged = $state(false)
    private targetChanged = $state(false)
    private generation = 0
    private controller = new AbortController()
    private timer?: ReturnType<typeof setTimeout>
    private visible = true
    private disposed = false
    private refreshAgain = false
    private discoveryInterrupted = false
    get item() { return this.items.find(item => identityKey(item.id) === this.selected) ?? null }
    get blocked(): string {
        if (!this.item)
            return 'queue_no_binding'
        if (!this.item.enabled)
            return 'queue_disabled'
        if (!this.item.managementEnabled)
            return 'queue_management_disabled'
        if (!this.target)
            return 'queue_target_not_configured'
        if (this.targetChanged)
            return 'queue_targets_changed'
        if (this.configurationChanged)
            return 'queue_configuration_changed'
        return ''
    }

    get selection(): NativeQueueSelection | null { return this.item && this.target ? { gateway: this.gateway, id: this.item.id, target: this.target, ...(this.targetRevision !== undefined ? { expected_target_revision: this.targetRevision } : {}) } : null }
    /** 切换上下文会中断旧查询；发现失败不冒充无绑定。@example await queue.open('hub') */
    async open(gateway: string) {
        this.discoveryInterrupted = false
        const generation = this.invalidate()
        const previousSelection = this.selected
        const previousTarget = this.target
        this.gateway = gateway
        this.items = []
        this.targets = []
        this.error = ''
        this.discovering = true
        try {
            const result = await managementApi.spacegate.nativeQueue.discover({ gateway }, { signal: this.controller.signal })
            if (!this.current(generation))
                return
            if (!result.success) {
                this.error = result.error.message
                return
            }
            this.legacyAdmin = result.data.management_api_version !== 2
            this.items = result.data.items
            this.targets = result.data.targets
            this.version = result.data.version
            this.targetRevision = result.data.target_revision
            this.selected = this.items.some(item => identityKey(item.id) === previousSelection) ? previousSelection : this.items[0] ? identityKey(this.items[0].id) : ''
            this.target = this.targets.some(item => item.id === previousTarget) ? previousTarget : this.targets[0]?.id ?? ''
        }
        catch {
            if (this.current(generation))
                this.error = 'queue_upstream_unavailable'
        }
        finally {
            if (this.current(generation))
                this.discovering = false
        }
        if (this.current(generation))
            await this.refresh()
    }

    /** 切换配置/运行实例后清除原快照和游标。@example await queue.select(key, 'local') */
    async select(selected: string, target: string) {
        this.invalidate()
        this.pool = ''
        this.phase = ''
        this.selected = selected
        this.target = target
        await this.refresh()
    }

    /** 单轮拉取快照和当前页；失败保留原数据，标记独立错误。@example await queue.refresh() */
    async refresh() {
        const selection = this.selection
        if (!selection || this.blocked || this.disposed)
            return
        if (this.refreshing) {
            this.refreshAgain = true
            return
        }
        clearTimeout(this.timer)
        const generation = this.generation
        const detailId = this.detailId
        this.refreshing = true
        const options = { signal: this.controller.signal }
        try {
            const [snapshot, requests, detail] = await Promise.all([
                managementApi.spacegate.nativeQueue.snapshot({ ...selection, cursor: this.groupCursor }, options),
                managementApi.spacegate.nativeQueue.requests({ ...selection, cursor: this.cursor, limit: 50, pool_id: this.pool || undefined, phase: this.phase || undefined, query: this.query || undefined }, options),
                detailId ? managementApi.spacegate.nativeQueue.detail({ ...selection, ...this.requestIdentity(detailId) }, options) : Promise.resolve(null),
            ])
            if (!this.current(generation))
                return
            if ((!snapshot.success && snapshot.error.message === 'queue_targets_changed')
              || (!requests.success && requests.error.message === 'queue_targets_changed')
              || (snapshot.success && snapshot.data.target_revision !== undefined && this.targetRevision !== undefined && snapshot.data.target_revision !== this.targetRevision)) {
                this.targetChanged = true
                this.snapshotError = 'queue_targets_changed'
                this.requestsError = 'queue_targets_changed'
                return
            }
            if (snapshot.success && snapshot.data.saved_version !== undefined && snapshot.data.saved_version !== this.version) {
                // 先核对是否是无关路由/其他插件引起的全局版本递增；仅当当前队列实例本身未变化时平滑推进版本。
                const currentItem = this.item
                const discovered = await managementApi.spacegate.nativeQueue.discover({ gateway: this.gateway }, options)
                if (!this.current(generation))
                    return
                if (!discovered.success) {
                    this.snapshotError = discovered.error.message
                    this.requestsError = discovered.error.message
                    return
                }
                const nextItem = discovered.data.items.find(item => identityKey(item.id) === this.selected) ?? null
                if (
                    currentItem
                    && nextItem
                    && sameQueueItem(currentItem, nextItem)
                ) {
                    if (discovered.data.version !== snapshot.data.saved_version || nextItem.namespace !== snapshot.data.namespace) {
                        // 两次读取间配置仍在推进；保留旧数据，下一轮重新核对，不能据此认定当前实例变更。
                        this.snapshotError = 'queue_configuration_changed'
                        this.requestsError = 'queue_configuration_changed'
                        return
                    }
                    this.items = discovered.data.items
                    this.targets = discovered.data.targets
                    this.version = discovered.data.version
                }
                else {
                    // 已确认目标实例或绑定变更；保留原快照，不能把新作用域的数据贴到旧配置上。
                    this.configurationChanged = true
                    this.snapshotError = 'queue_configuration_changed'
                    this.requestsError = 'queue_configuration_changed'
                    return
                }
            }
            this.snapshotError = snapshot.success ? '' : snapshot.error.message
            this.requestsError = requests.success ? '' : requests.error.message
            if (snapshot.success) {
                this.snapshot = snapshot.data
                this.updatedAt = Date.now()
            }
            if (requests.success) {
                if (requests.data.requests.some(request => !request.queue_request_id))
                    this.legacyAdmin = true
                this.requests = requests.data.requests.map(request => this.normalizeRequest(request))
                this.nextCursor = requests.data.next_cursor ?? null
            }
            if (detail && this.detailId === detailId) {
                this.detailError = detail.success || detail.error.message === 'request_not_found' ? '' : detail.error.message
                if (detail.success) {
                    this.detail = this.normalizeRequest(detail.data)
}
                else if (detail.error.message === 'request_not_found') {
                    this.detail = null
                    this.detailId = ''
                }
            }
        }
        catch {
            if (this.current(generation)) {
                this.snapshotError = 'queue_upstream_unavailable'
                this.requestsError = 'queue_upstream_unavailable'
            }
        }
        finally {
            if (this.current(generation)) {
                this.refreshing = false
                if (this.refreshAgain && this.visible && this.refreshInterval !== null) {
                    this.refreshAgain = false
                    this.timer = setTimeout(() => {
                        void this.refresh()
                    }, 0)
                }
                else if (this.refreshInterval !== null && this.visible) {
                    this.refreshAgain = false
                    this.timer = setTimeout(() => {
                        void this.refresh()
                    }, this.refreshInterval)
                }
                else {
                    this.refreshAgain = false
                }
            }
        }
    }

    /** 翻页使用服务端扫描游标，空页也保留下一页入口。@example await queue.nextPage() */
    async nextPage() {
        if (this.nextCursor === null || this.refreshing)
            return
        this.previousCursors = [...this.previousCursors, this.cursor]
        this.cursor = this.nextCursor
        await this.refresh()
    }

    async previousPage() {
        if (!this.previousCursors.length || this.refreshing)
            return
        this.cursor = this.previousCursors.at(-1) ?? 0
        this.previousCursors = this.previousCursors.slice(0, -1)
        await this.refresh()
    }

    async filter(pool: string, phase: NativeQueueRequest['phase'] | '', query = this.query) {
        if (this.refreshing)
            return
        this.pool = pool
        this.phase = phase
        this.query = query.trim()
        this.cursor = 0
        this.nextCursor = null
        this.previousCursors = []
        await this.refresh()
    }

    async showDetail(id: string) {
        if (!/^[0-9a-f-]{36}$/i.test(id)) {
            this.detailError = 'queue_invalid_request'
            return
        }
        this.detailId = id
        this.detail = null
        this.detailError = ''
        const selection = this.selection
        if (!selection || this.blocked) {
            this.detailError = this.blocked
            return
        }
        const generation = this.generation
        this.detailLoading = true
        try {
            const result = await managementApi.spacegate.nativeQueue.detail({ ...selection, ...this.requestIdentity(id) }, { signal: this.controller.signal })
            if (!this.current(generation) || this.detailId !== id)
                return
            this.detailError = result.success || result.error.message === 'request_not_found' ? '' : result.error.message
            if (result.success)
                this.detail = this.normalizeRequest(result.data)
            else if (result.error.message === 'request_not_found')
                this.detailId = ''
        }
        catch {
            if (this.current(generation) && this.detailId === id)
                this.detailError = 'queue_upstream_unavailable'
        }
        finally {
            if (this.current(generation) && (this.detailId === id || !this.detailId))
                this.detailLoading = false
        }
    }

    async nextGroups() {
        if (!this.snapshot || this.refreshing)
            return
        this.groupCursor = this.snapshot.next_cursor
        await this.refresh()
    }

    setVisible(visible: boolean) {
        this.visible = visible
        clearTimeout(this.timer)
        if (!visible) {
            this.discoveryInterrupted = this.discovering
            this.discovering = false
            this.controller.abort()
            this.controller = new AbortController()
            this.generation++
            this.refreshing = false
            this.detailLoading = false
            if (this.actionPending || this.bootstrapPending) {
                this.actionPending = false
                this.bootstrapPending = false
                this.actionError = 'queue_command_unknown'
            }
        }
        else if (this.discoveryInterrupted) {
            void this.open(this.gateway)
        }
        else if (this.refreshInterval !== null) {
            void this.refresh()
        }
    }

    setRefreshInterval(interval: number | null) {
        this.refreshInterval = interval
        clearTimeout(this.timer)
        if (interval === null)
            this.refreshAgain = false
        if (interval !== null && this.visible)
            void this.refresh()
    }

    /** 执行命令后只显示接收回执，最终状态由后续 owner 投影确认。@example await queue.command({ kind: 'cancel', request, operationId: crypto.randomUUID() }, 'duplicate') */
    async command(action: {
        kind: 'cancel'
        request: NativeQueueRequest
        operationId: string
    } | {
        kind: 'pool'
        pool: string
        paused: boolean
        revision: number
        operationId: string
    }, reason: string) {
        const selection = this.selection
        if (!selection || this.blocked || this.actionPending || !reason.trim())
            return false
        const generation = this.generation
        this.actionPending = true
        this.actionError = ''
        this.notice = ''
        try {
            const result = action.kind === 'cancel'
                ? await managementApi.spacegate.nativeQueue.cancel({ ...selection, expected_config_version: this.version, ...this.requestIdentity(action.request.queue_request_id), expected_generation: action.request.generation, operation_id: action.operationId, reason: reason.trim() })
                : await managementApi.spacegate.nativeQueue.poolControl({ ...selection, expected_config_version: this.version, pool_id: action.pool, paused: action.paused, expected_control_revision: action.revision, operation_id: action.operationId, reason: reason.trim() })
            if (!this.current(generation))
                return false
            if (!result.success) {
                if (result.error.message === 'queue_targets_changed')
                    this.targetChanged = true
                this.actionError = (result.error.httpStatus ?? 500) >= 500 ? 'queue_command_unknown' : result.error.message
                return false
            }
            this.notice = action.kind === 'cancel' ? 'queue_cancel_accepted' : 'queue_control_applied'
            await this.refresh()
            return true
        }
        catch {
            if (this.current(generation))
                this.actionError = 'queue_command_unknown'
            return false
        }
        finally {
            if (this.current(generation))
                this.actionPending = false
        }
    }

    /** 仅初始化明确显示为 uninitialized 的空 namespace；服务端仍执行最终 CAS 校验。 */
    async bootstrap(): Promise<boolean> {
        const selection = this.selection
        if (!selection || this.blocked || this.snapshot?.state !== 'uninitialized' || this.bootstrapPending)
            return false
        const generation = this.generation
        this.bootstrapPending = true
        this.actionError = ''
        try {
            const result = await managementApi.spacegate.nativeQueue.bootstrap({
                ...selection,
                expected_config_version: this.version,
                epoch: crypto.randomUUID(),
                expected_state: 'uninitialized',
                confirm_drained: true,
            })
            if (!this.current(generation))
                return false
            if (!result.success) {
                this.actionError = result.error.message
                await this.refresh()
                return false
            }
            this.notice = 'queue_bootstrap_completed'
            await this.refresh()
            return true
        }
        catch {
            if (this.current(generation))
                this.actionError = 'queue_command_unknown'
            return false
        }
        finally {
            if (this.current(generation))
                this.bootstrapPending = false
        }
    }

    clearMaintenanceFeedback() {
        this.maintenanceError = ''
        this.maintenanceNotice = ''
        this.recoveryPreview = null
        this.lastPurge = null
        this.legacyBodyPreview = null
        this.legacyBodyResults = null
    }

    /** 排空当前运行实例的本地调度器，不删除共享 Redis 数据。 */
    async drain(): Promise<boolean> {
        const selection = this.selection
        if (!selection || this.blocked || this.maintenancePending)
            return false
        const generation = this.generation
        this.maintenancePending = true
        this.maintenanceError = ''
        this.maintenanceNotice = ''
        try {
            const result = await managementApi.spacegate.nativeQueue.drain({
                ...selection,
                expected_config_version: this.version,
            })
            if (!this.current(generation))
                return false
            if (!result.success) {
                if (result.error.message === 'queue_targets_changed')
                    this.targetChanged = true
                this.maintenanceError = result.error.message
                return false
            }
            this.maintenanceNotice = 'queue_drain_completed'
            await this.refresh()
            return true
        }
        catch {
            if (this.current(generation))
                this.maintenanceError = 'queue_command_unknown'
            return false
        }
        finally {
            if (this.current(generation))
                this.maintenancePending = false
        }
    }

    /** 受控恢复：支持 dry_run 预检与正式提交切换 epoch。 */
    async recover(input: {
        expectedEpoch: string
        expectedRunId: string
        observedRunId: string
        newEpoch: string
        operationId: string
        reason: string
        dryRun: boolean
    }): Promise<boolean> {
        const selection = this.selection
        if (!selection || this.blocked || this.maintenancePending || !input.reason.trim())
            return false
        const generation = this.generation
        this.maintenancePending = true
        this.maintenanceError = ''
        this.maintenanceNotice = ''
        try {
            const result = await managementApi.spacegate.nativeQueue.recover({
                ...selection,
                expected_config_version: this.version,
                expected_epoch: input.expectedEpoch,
                expected_run_id: input.expectedRunId,
                observed_run_id: input.observedRunId,
                new_epoch: input.newEpoch,
                operation_id: input.operationId,
                confirm_old_instances_stopped: true,
                reason: input.reason.trim(),
                dry_run: input.dryRun,
            })
            if (!this.current(generation))
                return false
            if (!result.success) {
                if (result.error.message === 'queue_targets_changed')
                    this.targetChanged = true
                this.maintenanceError = result.error.message
                if (input.dryRun)
                    this.recoveryPreview = null
                return false
            }
            if (input.dryRun) {
                this.recoveryPreview = result.data
                this.maintenanceNotice = 'queue_recover_preview_ok'
            }
            else {
                this.recoveryPreview = null
                this.maintenanceNotice = 'queue_recover_completed'
                await this.refresh()
            }
            return true
        }
        catch {
            if (this.current(generation))
                this.maintenanceError = 'queue_command_unknown'
            return false
        }
        finally {
            if (this.current(generation))
                this.maintenancePending = false
        }
    }

    /** 人工显式清理共享 Redis 中的 namespace 状态（含 control 键与残留账本）。 */
    async purge(input: {
        operationId: string
        confirmNamespace: string
        force: boolean
        reason: string
    }): Promise<boolean> {
        const selection = this.selection
        if (!selection || this.blocked || this.maintenancePending || !input.reason.trim() || !input.confirmNamespace.trim())
            return false
        const generation = this.generation
        this.maintenancePending = true
        this.maintenanceError = ''
        this.maintenanceNotice = ''
        this.lastPurge = null
        try {
            const result = await managementApi.spacegate.nativeQueue.purge({
                ...selection,
                expected_config_version: this.version,
                operation_id: input.operationId,
                confirm_namespace: input.confirmNamespace.trim(),
                force: input.force,
                reason: input.reason.trim(),
            })
            if (!this.current(generation))
                return false
            if (!result.success) {
                if (result.error.message === 'queue_targets_changed')
                    this.targetChanged = true
                this.maintenanceError = result.error.message
                return false
            }
            this.lastPurge = result.data
            this.recoveryPreview = null
            this.maintenanceNotice = 'queue_purge_completed'
            await this.refresh()
            return true
        }
        catch {
            if (this.current(generation))
                this.maintenanceError = 'queue_command_unknown'
            return false
        }
        finally {
            if (this.current(generation))
                this.maintenancePending = false
        }
    }

    /** 只读预览当前页旧正文；切换目标或迟到响应不会污染新的维护窗口。@example await queue.previewLegacyBodies() */
    async previewLegacyBodies(cursor = 0): Promise<boolean> {
        const selection = this.selection
        if (!selection || this.blocked || this.maintenancePending)
            return false
        const generation = this.generation
        this.maintenancePending = true
        this.maintenanceError = ''
        this.legacyBodyPreview = null
        try {
            const result = await managementApi.spacegate.nativeQueue.legacyBodyPreview({ ...selection, cursor })
            if (!this.current(generation))
                return false
            if (!result.success) {
                this.maintenanceError = result.error.message
                return false
            }
            this.legacyBodyPreview = result.data
            this.legacyBodyOperation = crypto.randomUUID()
            return true
        }
        catch {
            if (this.current(generation))
                this.maintenanceError = 'queue_upstream_unavailable'
            return false
        }
        finally {
            if (this.current(generation))
                this.maintenancePending = false
        }
    }

    /** 明确确认原存储目标后只提交当前页可清理项；返回仅代表安排，非远端已删除。@example await queue.cleanupLegacyBodies('discard obsolete bodies', 'models', true) */
    async cleanupLegacyBodies(reason: string, confirmNamespace: string, confirmed: boolean): Promise<boolean> {
        const selection = this.selection
        const preview = this.legacyBodyPreview
        const ids = preview?.items.filter(item => item.eligible).map(item => item.queue_request_id) ?? []
        if (!selection || this.blocked || this.maintenancePending || !preview || !ids.length || !reason.trim() || !confirmed || confirmNamespace !== preview.namespace)
            return false
        const generation = this.generation
        this.maintenancePending = true
        this.maintenanceError = ''
        try {
            const result = await managementApi.spacegate.nativeQueue.legacyBodyCleanup({ ...selection, expected_config_version: this.version, expected_epoch: preview.epoch, storage_target: preview.target, queue_request_ids: ids, confirm_namespace: confirmNamespace, confirm_storage_target: true, operation_id: this.legacyBodyOperation, reason: reason.trim() })
            if (!this.current(generation))
                return false
            if (!result.success) {
                this.maintenanceError = result.error.message
                if (result.error.message === 'queue_targets_changed')
                    this.targetChanged = true
                return false
            }
            this.legacyBodyResults = result.data
            this.legacyBodyPreview = null
            await this.refresh()
            return true
        }
        catch {
            if (this.current(generation))
                this.maintenanceError = 'queue_command_unknown'
            return false
        }
        finally {
            if (this.current(generation))
                this.maintenancePending = false
        }
    }

    private current(generation: number) { return !this.disposed && this.generation === generation }
    private invalidate() {
        this.generation++
        this.controller.abort()
        this.controller = new AbortController()
        clearTimeout(this.timer)
        this.refreshing = false
        this.refreshAgain = false
        this.snapshot = null
        this.requests = []
        this.detail = null
        this.detailId = ''
        this.snapshotError = ''
        this.requestsError = ''
        this.detailError = ''
        this.detailLoading = false
        this.query = ''
        this.updatedAt = null
        this.cursor = 0
        this.nextCursor = null
        this.previousCursors = []
        this.groupCursor = '0'
        this.actionError = this.actionPending || this.bootstrapPending ? 'queue_command_unknown' : ''
        this.actionPending = false
        this.bootstrapPending = false
        this.maintenanceError = this.maintenancePending ? 'queue_command_unknown' : ''
        this.maintenancePending = false
        this.maintenanceNotice = ''
        this.legacyBodyPreview = null
        this.legacyBodyResults = null
        this.legacyBodyOperation = ''
        this.recoveryPreview = null
        this.lastPurge = null
        this.notice = ''
        this.configurationChanged = false
        this.targetChanged = false
        return this.generation
    }

    /** 页面卸载后停止计时器、请求和状态写入。@example queue.dispose() */
    dispose() {
        this.invalidate()
        this.disposed = true
    }
}
/** 按标准字段序列化插件身份，独立于上游 JSON 的键顺序。@example identityKey({ code: 'hai-quota', kind: 'mono' }) */
export function identityKey(id: NativeQueueSelection['id']) {
  return `${id.code}:${id.kind}:${id.kind === 'named' ? id.name : id.kind === 'anon' ? id.uid : ''}`
}

function stableJson(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function sameQueueItem(left: QueueItem, right: QueueItem): boolean {
  return left.namespace === right.namespace
    && left.enabled === right.enabled
    && left.managementEnabled === right.managementEnabled
    && stableJson([...left.bindings].sort()) === stableJson([...right.bindings].sort())
    && stableJson(left.queue) === stableJson(right.queue)
}
