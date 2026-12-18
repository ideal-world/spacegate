import { describe, expect, it, vi } from 'vitest'
import { NativeQueueTargetStore } from '../src/lib/stores/native-queue-target-store.svelte.js'

const api = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn() }))
vi.mock('../src/lib/api/api-client.js', () => ({ managementApi: { spacegate: { nativeQueue: { targets: api } } } }))
const target = { id: 'local', gateway: 'hub', baseUrl: 'http://gateway:8888', tokenEnv: 'HAI_QUEUE_ADMIN_TOKEN' }
const settings = { mode: 'database' as const, source: 'environment' as const, revision: null, updatedAt: null, updatedBy: null, targets: [target], allowlist: [{ baseUrl: target.baseUrl, tokenEnvs: [target.tokenEnv] }] }

describe('queue target editing state', () => {
  it('keeps environment mode read-only and sends no save request', async () => {
    api.get.mockResolvedValue({ success: true, data: { ...settings, mode: 'environment' } })
    api.save.mockClear()
    const store = new NativeQueueTargetStore()
    await store.load()
    expect(store.editable).toBe(false)
    expect(await store.save()).toBe(false)
    expect(api.save).not.toHaveBeenCalled()
    store.dispose()
  })

  it('saves an explicit empty list with the observed revision and retains drafts on conflict', async () => {
    api.get.mockResolvedValue({ success: true, data: settings })
    api.save.mockResolvedValueOnce({ success: false, error: { message: 'queue_targets_conflict' } }).mockResolvedValueOnce({ success: true, data: { ...settings, source: 'database', revision: 1, targets: [] } })
    const store = new NativeQueueTargetStore()
    await store.load()
    store.draft = []
    expect(await store.save()).toBe(false)
    expect(store.error).toBe('queue_targets_conflict')
    expect(store.draft).toEqual([])
    expect(store.settings?.revision).toBe(null)
    expect(await store.save()).toBe(true)
    expect(api.save.mock.lastCall?.[0]).toEqual({ revision: null, targets: [] })
    expect(store.settings).toMatchObject({ revision: 1, source: 'database', targets: [] })
    store.dispose()
  })

  it('preserves the last draft on reload failure and blocks saving until a successful reload', async () => {
    api.get.mockResolvedValueOnce({ success: true, data: settings }).mockRejectedValueOnce(new Error('network'))
    const store = new NativeQueueTargetStore()
    await store.load()
    store.draft[0]!.id = 'unsaved'
    await store.load()
    expect(store.draft[0]?.id).toBe('unsaved')
    expect(store.error).toBe('queue_targets_unavailable')
    expect(store.editable).toBe(false)
    store.dispose()
  })

  it('does not report a transport interruption as a confirmed failed save', async () => {
    api.get.mockResolvedValue({ success: true, data: settings })
    api.save.mockRejectedValueOnce(new Error('connection lost'))
    const store = new NativeQueueTargetStore()
    await store.load()
    expect(await store.save()).toBe(false)
    expect(store.error).toBe('queue_targets_save_unknown')
    expect(store.draft).toEqual([target])
    store.dispose()
  })
})
