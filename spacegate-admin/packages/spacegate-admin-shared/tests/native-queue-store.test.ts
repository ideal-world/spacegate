import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeQueueStore } from '../src/lib/stores/native-queue-store.svelte.js'

const api = vi.hoisted(() => ({ discover: vi.fn(), snapshot: vi.fn(), bootstrap: vi.fn(), drain: vi.fn(), recover: vi.fn(), purge: vi.fn(), legacyBodyPreview: vi.fn(), legacyBodyCleanup: vi.fn(), requests: vi.fn(), detail: vi.fn(), cancel: vi.fn(), poolControl: vi.fn() }))
vi.mock('../src/lib/api/api-client.js', () => ({ managementApi: { spacegate: { nativeQueue: api } } }))
const id = { code: 'hai-quota', kind: 'named', name: 'gpu' } as const
const discovery = { success: true, data: { items: [{ id, label: 'gpu', bindings: ['route:api'], namespace: 'models', enabled: true, managementEnabled: true, queue: {} }], targets: [{ id: 'local' }], version: 3 } }
const stores: NativeQueueStore[] = []
function store() {
  const value = new NativeQueueStore()
  stores.push(value)
  return value
}
afterEach(() => {
  stores.forEach(store => store.dispose())
  stores.length = 0
  vi.resetAllMocks()
})
describe('native queue request ownership', () => {
  it('bootstraps an explicitly uninitialized namespace with a fresh epoch and refreshes state', async () => {
    api.discover.mockResolvedValue(discovery)
    api.snapshot.mockResolvedValueOnce({ success: true, data: { saved_version: 3, namespace: 'models', state: 'uninitialized', groups: [], next_cursor: '0' } }).mockResolvedValue({ success: true, data: { saved_version: 3, namespace: 'models', state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: null, consistency: 'weak' } })
    api.bootstrap.mockResolvedValue({ success: true, data: { epoch: '11111111-1111-4111-8111-111111111111', state: 'healthy' } })
    const queue = store()
    await queue.open('hub')
    expect(queue.snapshot?.state).toBe('uninitialized')
    expect(await queue.bootstrap()).toBe(true)
    expect(api.bootstrap).toHaveBeenCalledWith(expect.objectContaining({
      expected_config_version: 3,
      expected_state: 'uninitialized',
      confirm_drained: true,
      epoch: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
    }))
    expect(queue.snapshot?.state).toBe('healthy')
    expect(queue.bootstrapPending).toBe(false)
  })

  it.each(['open', 'select', 'hidden'] as const)('releases an interrupted bootstrap on %s without letting its late completion clear a newer operation', async (transition) => {
    api.discover.mockResolvedValue({ ...discovery, data: { ...discovery.data, targets: [{ id: 'local' }, { id: 'other' }] } })
    api.snapshot.mockResolvedValue({ success: true, data: { saved_version: 3, namespace: 'models', state: 'uninitialized', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: null, consistency: 'weak' } })
    const result = { success: true, data: { epoch: '11111111-1111-4111-8111-111111111111', state: 'healthy' } }
    let finishOld!: (value: typeof result) => void
    let finishNew!: (value: typeof result) => void
    api.bootstrap.mockReturnValueOnce(new Promise((resolve) => {
      finishOld = resolve
    })).mockReturnValueOnce(new Promise((resolve) => {
      finishNew = resolve
    }))
    const queue = store()
    queue.setRefreshInterval(null)
    await queue.open('hub')
    const old = queue.bootstrap()
    expect(queue.bootstrapPending).toBe(true)

    if (transition === 'open') {
      await queue.open('other-hub')
    }
    else if (transition === 'select') {
      await queue.select(queue.selected, 'other')
    }
    else {
      queue.setVisible(false)
    }

    expect(queue.bootstrapPending).toBe(false)
    expect(queue.actionError).toBe('queue_command_unknown')
    if (transition === 'hidden')
      queue.setVisible(true)
    const current = queue.bootstrap()
    expect(queue.bootstrapPending).toBe(true)
    finishOld(result)
    expect(await old).toBe(false)
    expect(queue.bootstrapPending).toBe(true)
    expect(queue.notice).toBe('')
    expect(queue.actionError).toBe('')
    expect(queue.snapshot?.state).toBe('uninitialized')
    finishNew(result)
    expect(await current).toBe(true)
    expect(queue.bootstrapPending).toBe(false)
    expect(queue.notice).toBe('queue_bootstrap_completed')
  })

  it('sends the observed target revision and blocks a stale command without replacing the snapshot', async () => {
    api.discover.mockResolvedValue({ ...discovery, data: { ...discovery.data, target_revision: 1 } })
    api.snapshot.mockResolvedValue({ success: true, data: { saved_version: 3, target_revision: 1, namespace: 'observed', state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: null, consistency: 'weak' } })
    api.poolControl.mockResolvedValue({ success: false, error: { message: 'queue_targets_changed', httpStatus: 409 } })
    const queue = store()
    await queue.open('hub')
    expect(await queue.command({ kind: 'pool', pool: 'gpu', paused: true, revision: 0, operationId: '11111111-1111-4111-8111-111111111111' }, 'maintenance')).toBe(false)
    expect(api.poolControl.mock.lastCall?.[0]).toHaveProperty('expected_target_revision', 1)
    expect(queue.blocked).toBe('queue_targets_changed')
    expect(queue.snapshot?.namespace).toBe('observed')
  })
  it('blocks stale configuration after another editor changes the saved version', async () => {
    api.discover.mockResolvedValueOnce(discovery).mockResolvedValue({ ...discovery, data: { ...discovery.data, version: 4, items: [{ ...discovery.data.items[0], namespace: 'changed' }] } })
    api.snapshot.mockResolvedValueOnce({ success: true, data: { saved_version: 3, namespace: 'original', config_matches: true, state: 'healthy', groups: [], next_cursor: '0' } }).mockResolvedValue({ success: true, data: { saved_version: 4, namespace: 'changed', config_matches: true, state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: null, consistency: 'weak' } })
    const queue = store()
    await queue.open('hub')
    await queue.refresh()
    expect(queue.version).toBe(3)
    expect(queue.blocked).toBe('queue_configuration_changed')
    expect(queue.snapshot?.namespace).toBe('original')
    expect(queue.snapshotError).toBe('queue_configuration_changed')
  })
  it('advances version seamlessly when an unrelated gateway change bumps saved_version', async () => {
    api.discover
      .mockResolvedValueOnce(discovery)
      .mockResolvedValueOnce({ ...discovery, data: { ...discovery.data, version: 4 } })
    api.snapshot
      .mockResolvedValueOnce({ success: true, data: { saved_version: 3, namespace: 'models', config_matches: true, state: 'healthy', groups: [], next_cursor: '0' } })
      .mockResolvedValueOnce({ success: true, data: { saved_version: 4, namespace: 'models', config_matches: true, state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: null, consistency: 'weak' } })
    const queue = store()
    await queue.open('hub')
    await queue.refresh()
    expect(queue.version).toBe(4)
    expect(queue.blocked).toBe('')
    expect(queue.snapshotError).toBe('')
    expect(queue.snapshot?.saved_version).toBe(4)
  })
  it.each(['queue_upstream_unavailable', 'queue_configuration_changed'])('retries discovery after a temporary %s without replacing the previous snapshot', async (message) => {
    api.discover
      .mockResolvedValueOnce(discovery)
      .mockResolvedValueOnce({ success: false, error: { message } })
      .mockResolvedValueOnce({ ...discovery, data: { ...discovery.data, version: 4 } })
    api.snapshot
      .mockResolvedValueOnce({ success: true, data: { saved_version: 3, namespace: 'models', config_matches: true, state: 'healthy', groups: [], next_cursor: '0' } })
      .mockResolvedValue({ success: true, data: { saved_version: 4, namespace: 'models', config_matches: true, state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: null, consistency: 'weak' } })
    const queue = store()
    queue.setRefreshInterval(null)
    await queue.open('hub')
    const previous = queue.snapshot
    await queue.refresh()
    expect(queue.blocked).toBe('')
    expect(queue.version).toBe(3)
    expect(queue.snapshot).toBe(previous)
    expect(queue.snapshotError).toBe(message)
    expect(queue.requestsError).toBe(message)
    await queue.refresh()
    expect(queue.version).toBe(4)
    expect(queue.snapshot?.saved_version).toBe(4)
    expect(queue.snapshotError).toBe('')
    expect(queue.requestsError).toBe('')
  })
  it('retries when discovery sees another unrelated version change after the snapshot', async () => {
    api.discover.mockResolvedValueOnce(discovery).mockResolvedValue({ ...discovery, data: { ...discovery.data, version: 5 } })
    api.snapshot
      .mockResolvedValueOnce({ success: true, data: { saved_version: 3, namespace: 'models', config_matches: true, state: 'healthy', groups: [], next_cursor: '0' } })
      .mockResolvedValueOnce({ success: true, data: { saved_version: 4, namespace: 'models', config_matches: true, state: 'healthy', groups: [], next_cursor: '0' } })
      .mockResolvedValue({ success: true, data: { saved_version: 5, namespace: 'models', config_matches: true, state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: null, consistency: 'weak' } })
    const queue = store()
    queue.setRefreshInterval(null)
    await queue.open('hub')
    const previous = queue.snapshot
    await queue.refresh()
    expect(queue.blocked).toBe('')
    expect(queue.version).toBe(3)
    expect(queue.snapshot).toBe(previous)
    expect(queue.snapshotError).toBe('queue_configuration_changed')
    await queue.refresh()
    expect(queue.version).toBe(5)
    expect(queue.snapshot?.saved_version).toBe(5)
    expect(queue.snapshotError).toBe('')
  })
  it.each([{ queue: { max_wait_ms: 1000 } }, { bindings: ['route:other'] }])('still blocks a confirmed queue or binding change: %j', async (change) => {
    api.discover.mockResolvedValueOnce(discovery).mockResolvedValue({ ...discovery, data: { ...discovery.data, version: 4, items: [{ ...discovery.data.items[0], ...change }] } })
    api.snapshot
      .mockResolvedValueOnce({ success: true, data: { saved_version: 3, namespace: 'models', config_matches: true, state: 'healthy', groups: [], next_cursor: '0' } })
      .mockResolvedValue({ success: true, data: { saved_version: 4, namespace: 'models', config_matches: true, state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: null, consistency: 'weak' } })
    const queue = store()
    queue.setRefreshInterval(null)
    await queue.open('hub')
    const previous = queue.snapshot
    await queue.refresh()
    expect(queue.blocked).toBe('queue_configuration_changed')
    expect(queue.version).toBe(3)
    expect(queue.snapshot).toBe(previous)
  })
  it('ignores a late version recheck after switching gateways', async () => {
    let finish!: (value: typeof discovery) => void
    api.discover
      .mockResolvedValueOnce(discovery)
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      .mockResolvedValueOnce({ ...discovery, data: { items: [], targets: [], version: 8 } })
    api.snapshot
      .mockResolvedValueOnce({ success: true, data: { saved_version: 3, namespace: 'models', state: 'healthy', groups: [], next_cursor: '0' } })
      .mockResolvedValueOnce({ success: true, data: { saved_version: 4, namespace: 'models', state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: null, consistency: 'weak' } })
    const queue = store()
    queue.setRefreshInterval(null)
    await queue.open('hub')
    const refreshing = queue.refresh()
    await vi.waitFor(() => expect(api.discover).toHaveBeenCalledTimes(2))
    const signal = api.discover.mock.lastCall?.[1].signal as AbortSignal
    await queue.open('new')
    finish({ ...discovery, data: { ...discovery.data, version: 4 } })
    await refreshing
    expect(signal.aborted).toBe(true)
    expect(queue.gateway).toBe('new')
    expect(queue.version).toBe(8)
    expect(queue.items).toEqual([])
    expect(queue.snapshot).toBeNull()
    expect(queue.snapshotError).toBe('')
  })
  it('recovers discovery after the page is hidden during its initial request', async () => {
    let finish!: (value: typeof discovery) => void
    api.discover.mockReturnValueOnce(new Promise((resolve) => {
      finish = resolve
    })).mockResolvedValueOnce(discovery)
    api.snapshot.mockResolvedValue({ success: true, data: { state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: null, consistency: 'weak' } })
    const queue = store()
    const first = queue.open('hub')
    queue.setVisible(false)
    finish(discovery)
    await first
    queue.setVisible(true)
    await vi.waitFor(() => expect(queue.items).toHaveLength(1))
    expect(queue.discovering).toBe(false)
  })

  it('normalizes legacy task IDs before a hot reloaded request list is rendered', async () => {
    api.discover.mockResolvedValue(discovery)
    api.snapshot.mockResolvedValue({ success: true, data: { state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [
      { request_id: '11111111-1111-4111-8111-111111111111' },
      { request_id: '22222222-2222-4222-8222-222222222222' },
    ], next_cursor: null, consistency: 'weak' } })
    const queue = store()
    await queue.open('hub')
    expect(queue.requests.map(request => request.queue_request_id)).toEqual(['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'])
    expect(queue.requests.map(request => request.request_id)).toEqual(['', ''])
    api.detail.mockResolvedValue({ success: true, data: { request_id: '11111111-1111-4111-8111-111111111111' } })
    await queue.showDetail('11111111-1111-4111-8111-111111111111')
    expect(api.detail.mock.calls[0]?.[0]).toMatchObject({ request_id: '11111111-1111-4111-8111-111111111111' })
    expect(queue.detail?.queue_request_id).toBe('11111111-1111-4111-8111-111111111111')
  })

  it('does not let an old polled detail replace a newer selected request', async () => {
    api.discover.mockResolvedValue(discovery)
    api.snapshot.mockResolvedValue({ success: true, data: { state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: null, consistency: 'weak' } })
    const queue = store()
    await queue.open('hub')
    const a = '11111111-1111-4111-8111-111111111111'
    const b = '22222222-2222-4222-8222-222222222222'
    let finish!: (value: unknown) => void
    api.detail.mockReturnValueOnce(new Promise((resolve) => {
      finish = resolve
    })).mockResolvedValueOnce({ success: true, data: { queue_request_id: b } })
    queue.detailId = a
    const polling = queue.refresh()
    await queue.showDetail(b)
    finish({ success: true, data: { queue_request_id: a } })
    await polling
    expect(queue.detail?.queue_request_id).toBe(b)
  })
  it('ignores a late discovery from the previous gateway', async () => {
    let finish!: (value: typeof discovery) => void
    api.discover.mockReturnValueOnce(new Promise((resolve) => {
      finish = resolve
    })).mockResolvedValueOnce({ success: true, data: { items: [], targets: [], version: 4 } })
    const queue = store()
    const old = queue.open('old')
    await queue.open('new')
    finish(discovery)
    await old
    expect(queue.gateway).toBe('new')
    expect(queue.items).toEqual([])
    expect(api.snapshot).not.toHaveBeenCalled()
  })
  it('retains an empty request page cursor and preserves the last snapshot on failure', async () => {
    api.discover.mockResolvedValue(discovery)
    api.snapshot.mockResolvedValue({ success: true, data: { state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: 42, consistency: 'weak' } })
    const queue = store()
    await queue.open('hub')
    expect(queue.nextCursor).toBe(42)
    api.snapshot.mockResolvedValue({ success: false, error: { message: 'queue_upstream_unavailable' } })
    await queue.refresh()
    expect(queue.snapshot?.state).toBe('healthy')
    expect(queue.snapshotError).toBe('queue_upstream_unavailable')
    await queue.nextPage()
    expect(api.requests.mock.lastCall?.[0].cursor).toBe(42)
  })
  it('does not request runtime state when management is disabled', async () => {
    api.discover.mockResolvedValue({ ...discovery, data: { ...discovery.data, items: [{ ...discovery.data.items[0], managementEnabled: false }] } })
    const queue = store()
    await queue.open('hub')
    expect(queue.blocked).toBe('queue_management_disabled')
    expect(api.snapshot).not.toHaveBeenCalled()
  })
})

describe('native queue search interaction', () => {
  it('searches by a partial ID through the server and preserves the query during pagination', async () => {
    api.discover.mockResolvedValue(discovery)
    api.snapshot.mockResolvedValue({ success: true, data: { state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: 42, consistency: 'weak' } })
    const queue = store()
    await queue.open('hub')
    await queue.filter('', '', '  not-a-uuid?  ')
    expect(api.requests.mock.lastCall?.[0]).toMatchObject({ query: 'not-a-uuid?', cursor: 0 })
    expect(queue.requestsError).toBe('')
    expect(queue.requests).toEqual([])
    expect(api.detail).not.toHaveBeenCalled()
    await queue.nextPage()
    expect(api.requests.mock.lastCall?.[0]).toMatchObject({ query: 'not-a-uuid?', cursor: 42 })
    await queue.filter('', '', '')
    expect(api.requests.mock.lastCall?.[0].query).toBeUndefined()
    expect(queue.cursor).toBe(0)
  })

  it('shows an empty detail when a request expired after it was listed', async () => {
    api.discover.mockResolvedValue(discovery)
    api.snapshot.mockResolvedValue({ success: true, data: { state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: null, consistency: 'weak' } })
    api.detail.mockResolvedValue({ success: false, error: { message: 'request_not_found' } })
    const queue = store()
    await queue.open('hub')
    await queue.showDetail('11111111-1111-4111-8111-111111111111')
    expect(queue.detail).toBeNull()
    expect(queue.detailError).toBe('')
    expect(queue.detailId).toBe('')
  })
})

describe('native queue maintenance and repair actions', () => {
  it('supports drain, two-step controlled recovery, and safe/force purge with state refresh', async () => {
    const oldRun = 'a'.repeat(40)
    const newRun = 'b'.repeat(40)
    const oldEpoch = '11111111-1111-4111-8111-111111111111'
    const newEpoch = '22222222-2222-4222-8222-222222222222'
    const opId = '33333333-3333-4333-8333-333333333333'
    api.discover.mockResolvedValue(discovery)
    api.snapshot
      .mockResolvedValueOnce({ success: true, data: { saved_version: 3, namespace: 'models', state: 'recovery_required', epoch: oldEpoch, recorded_run_id: oldRun, observed_run_id: newRun, local_operational: false, local_draining: false, groups: [], next_cursor: '0' } })
      .mockResolvedValueOnce({ success: true, data: { saved_version: 3, namespace: 'models', state: 'recovery_required', epoch: oldEpoch, recorded_run_id: oldRun, observed_run_id: newRun, local_operational: false, local_draining: true, groups: [], next_cursor: '0' } })
      .mockResolvedValueOnce({ success: true, data: { saved_version: 3, namespace: 'models', state: 'healthy', epoch: newEpoch, recorded_run_id: newRun, observed_run_id: newRun, local_operational: true, local_draining: false, groups: [], next_cursor: '0' } })
      .mockResolvedValue({ success: true, data: { saved_version: 3, namespace: 'models', state: 'uninitialized', epoch: null, has_residual_keys: false, local_operational: false, local_draining: false, groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], next_cursor: null, consistency: 'weak' } })
    api.drain.mockResolvedValue({ success: true, data: { state: 'draining', idle: true, scope: 'local_instance' } })
    api.recover
      .mockResolvedValueOnce({ success: true, data: { namespace: 'models', epoch: newEpoch, run_id: newRun, operation_id: opId, dry_run: true, checks: { keys: 2, body_records: 0, request_records: 0, stale_predispatch: 0 } } })
      .mockResolvedValueOnce({ success: true, data: { namespace: 'models', epoch: newEpoch, run_id: newRun, operation_id: opId, dry_run: false, state: 'healthy', local_operational: true } })
    api.purge
      .mockResolvedValueOnce({ success: false, error: { message: 'queue_purge_busy', httpStatus: 409 } })
      .mockResolvedValueOnce({ success: true, data: { purged: true, namespace: 'models', operation_id: opId, force: true, deleted_keys: 5 } })

    const queue = store()
    await queue.open('hub')
    expect(await queue.drain()).toBe(true)
    expect(queue.maintenanceNotice).toBe('queue_drain_completed')

    expect(await queue.recover({ expectedEpoch: oldEpoch, expectedRunId: oldRun, observedRunId: newRun, newEpoch, operationId: opId, reason: 'redis restarted', dryRun: true })).toBe(true)
    expect(queue.recoveryPreview?.dry_run).toBe(true)
    expect(queue.maintenanceNotice).toBe('queue_recover_preview_ok')

    expect(await queue.recover({ expectedEpoch: oldEpoch, expectedRunId: oldRun, observedRunId: newRun, newEpoch, operationId: opId, reason: 'redis restarted', dryRun: false })).toBe(true)
    expect(queue.recoveryPreview).toBeNull()
    expect(queue.snapshot?.state).toBe('healthy')

    expect(await queue.purge({ operationId: opId, confirmNamespace: 'models', force: false, reason: 'cleanup' })).toBe(false)
    expect(queue.maintenanceError).toBe('queue_purge_busy')

    expect(await queue.purge({ operationId: opId, confirmNamespace: 'models', force: true, reason: 'force cleanup' })).toBe(true)
    expect(queue.lastPurge?.deleted_keys).toBe(5)
    expect(queue.snapshot?.state).toBe('uninitialized')
  })
})

describe('legacy body maintenance', () => {
  it('requires a preview and confirmation, schedules only eligible rows, and clears the scope on target change', async () => {
    api.discover.mockResolvedValue(discovery)
    api.snapshot.mockResolvedValue({ success: true, data: { saved_version: 3, namespace: 'models', state: 'healthy', groups: [], next_cursor: '0' } })
    api.requests.mockResolvedValue({ success: true, data: { requests: [], consistency: 'weak' } })
    const task = '22222222-2222-4222-8222-222222222222'
    const preview = { namespace: 'models', epoch: '11111111-1111-4111-8111-111111111111', target: { provider: 's3' as const, endpoint: 'https://store.test', region: 'test', bucket: 'queue', prefix: 'body' }, items: [{ queue_request_id: task, object_key: `body/${task}/body`, managed_bytes: 11, eligible: true, blocked_reason: null }, { queue_request_id: '33333333-3333-4333-8333-333333333333', object_key: 'active', managed_bytes: 12, eligible: false, blocked_reason: 'active' }], next_cursor: null }
    api.legacyBodyPreview.mockResolvedValue({ success: true, data: preview })
    api.legacyBodyCleanup.mockResolvedValue({ success: true, data: { namespace: 'models', results: [{ queue_request_id: task, status: 'scheduled', reason: null }] } })
    const queue = store()
    await queue.open('hub')
    expect(await queue.cleanupLegacyBodies('reason', 'models', true)).toBe(false)
    expect(await queue.previewLegacyBodies()).toBe(true)
    expect(await queue.cleanupLegacyBodies('reason', 'wrong', true)).toBe(false)
    expect(await queue.cleanupLegacyBodies('reason', 'models', false)).toBe(false)
    expect(api.legacyBodyCleanup).not.toHaveBeenCalled()
    expect(await queue.cleanupLegacyBodies('reason', 'models', true)).toBe(true)
    expect(api.legacyBodyCleanup).toHaveBeenCalledWith(expect.objectContaining({ queue_request_ids: [task], expected_epoch: preview.epoch, storage_target: preview.target, confirm_namespace: 'models', expected_config_version: 3 }))
    expect(queue.legacyBodyResults?.results[0].status).toBe('scheduled')
    await queue.select(queue.selected, 'other')
    expect(queue.legacyBodyPreview).toBeNull()
    expect(queue.legacyBodyResults).toBeNull()
  })
})
