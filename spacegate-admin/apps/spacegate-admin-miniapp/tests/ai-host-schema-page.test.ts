import { afterEach, expect, it, vi } from 'vitest'
import type { NativeSchemaField } from '../miniprogram/lib/schema-form'

const api = vi.hoisted(() => ({ get: vi.fn(), upsert: vi.fn(), schema: vi.fn() }))
vi.mock('../miniprogram/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/api')>()
  return { ...actual, spacegate: { plugin: api, aiQueue: { schema: api.schema } } }
})
interface HostPage {
  data: Record<string, unknown>
  setData: (patch: Record<string, unknown>) => void
  onLoadHost: () => Promise<void>
  onHostSchemaInput: (event: { detail: { value: string }, currentTarget: { dataset: Record<string, unknown> } }) => void
  onHostSchemaBooleanChange: (event: { detail: { value: boolean }, currentTarget: { dataset: Record<string, unknown> } }) => void
  onHostSchemaEnumChange: (event: { detail: { value: number }, currentTarget: { dataset: Record<string, unknown> } }) => void
  onSaveHost: () => Promise<void>
}
afterEach(() => vi.unstubAllGlobals())

it('renders native host schema fields and saves their values without losing nested or unknown config', async () => {
  let page: HostPage | undefined
  vi.stubGlobal('Page', (options: HostPage) => { page = options })
  api.get.mockResolvedValue({ version: 7, plugin: { code: 'wasm', kind: 'named', name: 'ai-gateway-queue', spec: { url: 'old', plugin_name: 'ai-gateway-queue', clusters: { 'ai-gateway-service': 'http://old', other: 'keep' }, plugin_config: { model: 'gpt-4o', active: true, mode: 'safe', limits: { timeout: 1, unknown: true }, endpoints: ['/v1'], extra: 42 } } } })
  api.schema.mockResolvedValue({ schema: { type: 'object', properties: { model: { type: 'string', title: 'Model' }, active: { type: 'boolean' }, mode: { enum: ['fast', 'safe'] }, limits: { type: 'object', properties: { timeout: { type: 'number', title: 'Timeout' } } }, endpoints: { type: 'array', items: { type: 'string' } } } } })
  api.upsert.mockResolvedValue({ version: 8 })
  await import('../miniprogram/pages/ai-queue/index')
  if (!page) throw new Error('page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  await target.onLoadHost()
  const fields = target.data.hostSchemaFields as NativeSchemaField[]
  const index = (path: string) => fields.findIndex(field => field.path.join('.') === path)
  target.onHostSchemaInput({ detail: { value: 'claude-3' }, currentTarget: { dataset: { index: index('model') } } })
  target.onHostSchemaBooleanChange({ detail: { value: false }, currentTarget: { dataset: { index: index('active') } } })
  target.onHostSchemaEnumChange({ detail: { value: 0 }, currentTarget: { dataset: { index: index('mode') } } })
  target.onHostSchemaInput({ detail: { value: '2500' }, currentTarget: { dataset: { index: index('limits.timeout') } } })
  await target.onSaveHost()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({
    plugin: expect.objectContaining({ spec: expect.objectContaining({
      plugin_config: { model: 'claude-3', active: false, mode: 'fast', limits: { timeout: 2500, unknown: true }, endpoints: ['/v1'], extra: 42 },
    }) }),
  }))
})
