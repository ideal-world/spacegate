import { afterEach, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ list: vi.fn(), catalog: vi.fn(), upsert: vi.fn() }))
vi.mock('../miniprogram/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/api')>()
  return { ...actual, spacegate: { plugin: api } }
})
interface PluginPage {
  data: Record<string, unknown>
  setData: (patch: Record<string, unknown>) => void
  load: () => Promise<void>
  onSelectPlugin: (event: { currentTarget: { dataset: { index: number } } }) => Promise<void>
  onStartCreate: () => Promise<void>
  onSave: () => Promise<void>
}
afterEach(() => vi.unstubAllGlobals())

it('saves the selected plugin with its original version after a newer list refresh', async () => {
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  const items = [{ code: 'auth', kind: 'named', name: 'primary', spec: {} }]
  api.list.mockResolvedValue({ items, version: 7 })
  api.catalog.mockResolvedValue({ items: ['auth'], version: 7 })
  await import('../miniprogram/pages/plugins/index')
  if (!page)
    throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  await target.load()
  await target.onSelectPlugin({ currentTarget: { dataset: { index: 0 } } })
  api.list.mockResolvedValue({ items, version: 9 })
  await target.load()
  Object.assign(target.data, { code: 'other', name: 'different' })
  api.upsert.mockRejectedValue(new Error('version conflict'))
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ version: 7, plugin: expect.objectContaining({ id: { code: 'auth', kind: 'named', name: 'primary' } }) }))
  vi.stubGlobal('wx', { showModal: (options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: false }) })
  await target.onStartCreate()
  expect(target.data.editingIdJson).toBe(JSON.stringify({ code: 'auth', kind: 'named', name: 'primary' }))
})
