import { afterEach, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ delete: vi.fn(), rules: vi.fn(), resolve: vi.fn() }))
vi.mock('../miniprogram/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/api')>()
  return { ...actual, spacegate: { aiQueue: api } }
})

interface RulePage {
  data: Record<string, unknown>
  setData: (patch: Record<string, unknown>) => void
  onFilterPolicyChange: (event: { detail: { value: string } }) => void
  onPolicyChange: (event: { detail: { value: string } }) => void
  onTenantInput: (event: { detail: { value: string } }) => void
  onModelInput: (event: { detail: { value: string } }) => void
  onPathInput: (event: { detail: { value: string } }) => void
  filterPolicy: () => string | undefined
  buildRule: () => Record<string, unknown>
  onDeleteRule: () => Promise<void>
  onResolve: () => Promise<void>
  applyRule: (index: number, rule: unknown) => void
  onStartCreate: () => Promise<void>
  loadRules: () => Promise<void>
}
afterEach(() => vi.unstubAllGlobals())

it('keeps the rule policy separate from the list filter', async () => {
  let page: RulePage | undefined
  vi.stubGlobal('Page', (options: RulePage) => { page = options })
  await import('../miniprogram/pages/ai-queue/index')
  if (!page)
    throw new Error('page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.onPolicyChange({ detail: { value: '2' } })
  target.onFilterPolicyChange({ detail: { value: '1' } })
  expect(target.data.policyIndex).toBe(2)
  expect(target.filterPolicy()).toBe('abandon')
  Object.assign(target.data, { ruleJson: '{"tenant":"old","model":"old-model","path":"/old","policy":"queue"}', extraJson: '', tenant: 'tenant', model: '', path: '', policyIndex: 0 })
  const rule = target.buildRule()
  expect(rule).toEqual({ tenant: 'tenant', rps: 10, burst: 20, cost: 1 })
  Object.assign(target.data, { originalRuleJson: '{"tenant":"old","model":"old-model","policy":"queue"}' })
  vi.stubGlobal('wx', { showModal: (options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: true }), showToast: vi.fn() })
  api.delete.mockRejectedValue(new Error('failed'))
  await target.onDeleteRule()
  expect(api.delete).toHaveBeenCalledWith({ rule: { tenant: 'old', model: 'old-model', policy: 'queue' } })
  Object.assign(target.data, { ruleInitial: 'previous', ruleInitialized: true, tenant: 'unsaved' })
  vi.stubGlobal('wx', { showModal: (options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: false }) })
  await target.onStartCreate()
  expect(target.data.tenant).toBe('unsaved')
})

it('keeps the current saved rule edit draft when discarding to a new rule is canceled', async () => {
  vi.resetModules()
  let page: RulePage | undefined
  vi.stubGlobal('Page', (options: RulePage) => { page = options })
  const showModal = vi.fn((options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: false }))
  vi.stubGlobal('wx', { showModal })
  await import('../miniprogram/pages/ai-queue/index')
  if (!page)
    throw new Error('AI queue page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const savedRule = { tenant: 'saved-tenant', model: 'saved-model', policy: 'queue', rps: 4, burst: 8, cost: 2 }
  target.applyRule(0, savedRule)
  target.onTenantInput({ detail: { value: 'unsaved-tenant' } })

  await target.onStartCreate()

  expect(showModal).toHaveBeenCalledOnce()
  expect(target.data.editingIndex).toBe(0)
  expect(target.data.originalRuleJson).toBe(JSON.stringify(savedRule, null, 2))
  expect(target.data.tenant).toBe('unsaved-tenant')
})

it('saves structured quota values, clears TTL for forever, and preserves opaque fields', async () => {
  vi.resetModules()
  let page: RulePage | undefined
  vi.stubGlobal('Page', (options: RulePage) => { page = options })
  await import('../miniprogram/pages/ai-queue/index')
  if (!page) throw new Error('page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    ruleJson: JSON.stringify({ tenant: 'tenant-old', rps: 2, burst: 20, cost: 1, ttl_secs: 600, ttl_remaining_secs: 100, key: 'generated', opaque: { keep: true } }),
    extraJson: '', tenant: 'tenant-a', model: 'model-a', path: '/v1/chat', policyIndex: 1,
    rps: '12', burst: '24', cost: '3', ttl: '',
    labels: { mini_required: 'Required', ai_validation_tenant: 'Tenant required', ai_validation_separator: 'No colon', ai_validation_number: 'Numbers must be positive', ai_validation_cost: 'Cost cannot exceed burst', ai_validation_ttl: 'TTL must be positive' },
  })

  const rule = target.buildRule()

  expect(rule).toMatchObject({ tenant: 'tenant-a', model: 'model-a', path: '/v1/chat', policy: 'abandon', rps: 12, burst: 24, cost: 3, opaque: { keep: true } })
  expect(rule).not.toHaveProperty('ttl_secs')
  expect(rule).not.toHaveProperty('ttl_remaining_secs')
  expect(rule).not.toHaveProperty('key')
})

it('validates quota values and positive optional TTL before save', async () => {
  vi.resetModules()
  let page: RulePage | undefined
  vi.stubGlobal('Page', (options: RulePage) => { page = options })
  await import('../miniprogram/pages/ai-queue/index')
  if (!page) throw new Error('page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    ruleJson: '{}', extraJson: '', tenant: 'tenant-a', model: '', path: '', policyIndex: 0,
    rps: '1', burst: '1', cost: '2', ttl: '0',
    labels: { mini_required: 'Required', ai_validation_tenant: 'Tenant required', ai_validation_separator: 'No colon', ai_validation_number: 'Numbers must be positive', ai_validation_cost: 'Cost cannot exceed burst', ai_validation_ttl: 'TTL must be positive' },
  })

  target.setData({ tenant: 'tenant:a' })
  expect(() => target.buildRule()).toThrow('Tenant required')
  target.setData({ tenant: 'tenant-a', model: 'model:a' })
  expect(() => target.buildRule()).toThrow('No colon')
  target.setData({ model: '', rps: '0' })
  expect(() => target.buildRule()).toThrow('Numbers must be positive')
  target.setData({ rps: '1' })
  expect(() => target.buildRule()).toThrow('Cost cannot exceed burst')
  target.setData({ cost: '1', ttl: '0' })
  expect(() => target.buildRule()).toThrow('TTL must be positive')
})

it('previews the most specific Redis key as the rule dimensions change', async () => {
  vi.resetModules()
  let page: RulePage | undefined
  vi.stubGlobal('Page', (options: RulePage) => { page = options })
  await import('../miniprogram/pages/ai-queue/index')
  if (!page) throw new Error('page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.onTenantInput({ detail: { value: 'tenant a' } })
  target.onModelInput({ detail: { value: 'gpt 4o' } })
  target.onPathInput({ detail: { value: '/v1/chat completions' } })
  target.onPolicyChange({ detail: { value: '1' } })

  expect(target.data.keyPreview).toBe('ai:tenant:ratelimit:tenant_a:model:gpt_4o:path:_v1_chat_completions:policy:abandon')
})

it('resolves the selected tenant dimensions and renders matched quota results', async () => {
  vi.resetModules()
  let page: RulePage | undefined
  vi.stubGlobal('Page', (options: RulePage) => { page = options })
  api.resolve.mockResolvedValue({ resolution: { matched: true, rule: { tenant: 'tenant-a', rps: 8 }, candidate_keys: ['ai:tenant:ratelimit:tenant-a'] } })
  await import('../miniprogram/pages/ai-queue/index')
  if (!page) throw new Error('page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ filterTenant: 'tenant-a', filterModel: 'model-a', filterPath: '/v1/chat', filterPolicyIndex: 2 })

  await target.onResolve()

  expect(api.resolve).toHaveBeenCalledWith({ tenant: 'tenant-a', model: 'model-a', path: '/v1/chat', policy: 'queue' })
  expect(JSON.parse(target.data.resolveJson as string)).toMatchObject({ matched: true, rule: { rps: 8 }, candidate_keys: ['ai:tenant:ratelimit:tenant-a'] })
})
