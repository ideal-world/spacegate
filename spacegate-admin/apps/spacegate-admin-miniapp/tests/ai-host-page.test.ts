import { afterEach, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ get: vi.fn(), upsert: vi.fn(), schema: vi.fn() }))
vi.mock('../miniprogram/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/api')>()
  return { ...actual, spacegate: { plugin: api, aiQueue: { schema: api.schema } } }
})
interface HostPage {
  data: Record<string, unknown>
  setData: (patch: Record<string, unknown>) => void
  onLoadHost: () => Promise<void>
  onSaveHost: () => Promise<void>
  onCloseHost: () => Promise<void>
}
afterEach(() => vi.unstubAllGlobals())

it('edits AI host with its read version while preserving other clusters and fields', async () => {
  let page: HostPage | undefined
  vi.stubGlobal('Page', (options: HostPage) => { page = options })
  api.get.mockResolvedValue({ version: 7, plugin: { code: 'wasm', kind: 'named', name: 'ai-gateway-queue', spec: { url: 'old', plugin_name: 'ai-gateway-queue', clusters: { 'ai-gateway-service': 'http://old', other: 'keep' }, unknown: 3, plugin_config: { x: 1 } } } })
  api.schema.mockResolvedValue({ schema: { type: 'object', properties: {} } })
  api.upsert.mockRejectedValue(new Error('version conflict'))
  await import('../miniprogram/pages/ai-queue/index')
  if (!page)
    throw new Error('page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  await target.onLoadHost()
  Object.assign(target.data, { hostConfigJson: '{ invalid' })
  vi.stubGlobal('wx', { showModal: (options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: false }) })
  await target.onCloseHost()
  expect(target.data.hostOpen).toBe(true)
  await target.onSaveHost()
  expect(api.upsert).not.toHaveBeenCalled()
  Object.assign(target.data, { hostConfigJson: '{"x":1}' })
  Object.assign(target.data, { hostUrl: 'new', hostService: 'http://new' })
  await target.onSaveHost()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ version: 7, create: false, plugin: expect.objectContaining({ spec: expect.objectContaining({ url: 'new', unknown: 3, clusters: { 'ai-gateway-service': 'http://new', other: 'keep' }, plugin_config: { x: 1 } }) }) }))
})
