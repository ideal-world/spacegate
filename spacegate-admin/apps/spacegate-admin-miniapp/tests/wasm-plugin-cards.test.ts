import { expect, it } from 'vitest'
import { buildWasmPluginCards, filterWasmPluginCards, planMiniGatewayWasmBinding, setWasmPluginEnabled } from '../miniprogram/lib/wasm-plugin-cards'

it('selects and sorts standalone Wasm definitions using legacy metadata precedence', () => {
  const rows = [
    { code: 'wasm.zeta', kind: 'named', name: 'zeta', idJson: '{"code":"wasm.zeta","kind":"named","name":"zeta"}', displayName: '', specJson: '{"priority":2,"plugin_name":"zeta-plugin","description":"Zeta"}' },
    { code: 'wasm.alpha', kind: 'named', name: 'alpha', idJson: '{"code":"wasm.alpha","kind":"named","name":"alpha"}', displayName: 'Alpha display', specJson: '{"priority":2,"plugin_name":"alpha-plugin","url":"https://alpha.test"}' },
    { code: 'wasm.low', kind: 'named', name: 'low', idJson: '{"code":"wasm.low","kind":"named","name":"low"}', displayName: '', specJson: '{"priority":-1}' },
    { code: 'wasm.bind', kind: 'named', name: 'binding', idJson: '{}', displayName: '', specJson: '{"binding_scope":"route"}' },
    { code: 'wasm.host', kind: 'named', name: 'ai-gateway-queue', idJson: '{}', displayName: '', specJson: '{"plugin_name":"ai-gateway-queue"}' },
    { code: 'wasm.anon', kind: 'anon', name: '', idJson: '{}', displayName: '', specJson: '{}' },
  ]
  const cards = buildWasmPluginCards(rows, { plugins: [{ code: 'wasm.zeta', kind: 'named', name: 'zeta' }] }, 'Wasm plugin instance')
  expect(cards.map(card => card.title)).toEqual(['Alpha display', 'zeta-plugin', 'low'])
  expect(cards.map(card => card.description)).toEqual(['https://alpha.test', 'Zeta', 'Wasm plugin instance'])
  expect(cards.map(card => card.enabled)).toEqual([false, true, false])
  expect(filterWasmPluginCards(cards, 'zeta').map(card => card.id)).toEqual([{ code: 'wasm.zeta', kind: 'named', name: 'zeta' }])
})

it('toggles only the selected Wasm reference and preserves other bindings with stable priorities', () => {
  const gateway = {
    name: 'edge',
    opaque: { keep: true },
    plugins: [{ code: 'auth', kind: 'named', name: 'primary' }, { code: 'wasm.demo', kind: 'named', name: 'binding', priority: 7 }],
  }
  expect(setWasmPluginEnabled(gateway, { code: 'wasm.demo', kind: 'named', name: 'base' }, true)).toEqual({
    ...gateway,
    plugins: [
      { code: 'auth', kind: 'named', name: 'primary', priority: 0 },
      { code: 'wasm.demo', kind: 'named', name: 'binding', priority: 7 },
      { code: 'wasm.demo', kind: 'named', name: 'base', priority: 0 },
    ],
  })
  expect(setWasmPluginEnabled(gateway, { code: 'wasm.demo', kind: 'named', name: 'binding' }, false).plugins).toEqual([
    { code: 'auth', kind: 'named', name: 'primary', priority: 0 },
  ])
})

it('uses the legacy title fallback order for card sorting without changing the displayed title', () => {
  const cards = buildWasmPluginCards([
    { code: 'wasm.z', kind: 'named', name: 'zeta', idJson: '{"code":"wasm.z","kind":"named","name":"zeta"}', displayName: '', specJson: '{"title":"A sort title","plugin_name":"z-plugin"}' },
    { code: 'wasm.a', kind: 'named', name: 'alpha', idJson: '{"code":"wasm.a","kind":"named","name":"alpha"}', displayName: '', specJson: '{"plugin_name":"b-plugin"}' },
  ], {}, 'Wasm instance')
  expect(cards.map(card => card.title)).toEqual(['z-plugin', 'b-plugin'])
  expect(cards.map(card => card.id)).toEqual([
    { code: 'wasm.z', kind: 'named', name: 'zeta' },
    { code: 'wasm.a', kind: 'named', name: 'alpha' },
  ])
})

it('sorts tied definition cards by the legacy spec display_name before plugin_name', () => {
  const cards = buildWasmPluginCards([
    { code: 'wasm.first', kind: 'named', name: 'first', idJson: '{"code":"wasm.first","kind":"named","name":"first"}', displayName: '', specJson: '{"display_name":"Zulu Display","plugin_name":"alpha-plugin"}' },
    { code: 'wasm.second', kind: 'named', name: 'second', idJson: '{"code":"wasm.second","kind":"named","name":"second"}', displayName: '', specJson: '{"display_name":"Alpha Display","plugin_name":"zulu-plugin"}' },
  ], {}, 'Wasm instance')

  expect(cards.map(card => card.id.code)).toEqual(['wasm.second', 'wasm.first'])
})


it('recognizes and removes gateway scoped references without changing unrelated priorities', () => {
  const base = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: {} }
  const binding = { id: { code: 'wasm', kind: 'named', name: 'legacy' }, spec: { binding_scope: 'gateway', binding_owner: 'edge-gateway', binding_base_plugin: 'auth' } }
  const gateway = { plugins: [{ ...binding.id, priority: 9 }, { code: 'other', kind: 'mono', priority: 3 }] }
  const rows = [base, binding].map(item => ({ code: item.id.code, kind: item.id.kind, name: item.id.name, displayName: '', idJson: JSON.stringify(item.id), specJson: JSON.stringify(item.spec) }))
  expect(buildWasmPluginCards(rows, gateway, '', 'edge')[0]?.enabled).toBe(true)
  expect(planMiniGatewayWasmBinding(base, gateway, [base, binding], 'edge', true)).toEqual({ gateway })
  expect(planMiniGatewayWasmBinding(base, gateway, [base, binding], 'edge', false).gateway.plugins).toEqual([{ code: 'other', kind: 'mono', priority: 3 }])
})

it('creates an isolated gateway binding from a copied default and reuses existing runtime configuration', () => {
  const base = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: { default_config: { limit: 2 } } }
  const plan = planMiniGatewayWasmBinding(base, { plugins: [] }, [base], 'edge', true)
  expect(plan.create).toMatchObject({ id: { name: expect.stringMatching(/^bind-v2-/) }, spec: { binding_gateway: 'edge', binding_scope: 'gateway', binding_config_mode: 'default', plugin_config: { limit: 2 } } })
  expect(plan.gateway.plugins).toEqual([{ ...plan.create!.id, priority: 0 }])
  const existing = { ...plan.create!, spec: { ...(plan.create!.spec as Record<string, unknown>), plugin_config: { limit: 8 } } }
  const reused = planMiniGatewayWasmBinding(base, { plugins: [] }, [base, existing], 'edge', true)
  expect(reused.create).toBeUndefined()
  expect(reused.gateway).toEqual(plan.gateway)
  expect(() => planMiniGatewayWasmBinding(base, { plugins: [] }, [base, { ...existing, spec: { ...existing.spec, binding_gateway: 'other' } }], 'edge', true)).toThrow('WASM_BINDING_IDENTITY_CONFLICT')
})


it('follows explicit gateway references regardless of historical scope or gateway metadata', () => {
  const base = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: {} }
  const routeBinding = { id: { code: 'wasm', kind: 'named', name: 'old-route' }, spec: { binding_scope: 'route', binding_base_plugin: 'auth', binding_gateway: 'other' } }
  const oldGatewayBinding = { id: { code: 'wasm', kind: 'named', name: 'old-gateway' }, spec: { binding_scope: 'gateway', binding_base_plugin: 'auth', binding_gateway: 'other' } }
  const gateway = { plugins: [{ ...routeBinding.id, priority: 7 }, { ...oldGatewayBinding.id, priority: 4 }, { code: 'native', kind: 'mono', priority: 2 }] }
  const items = [base, routeBinding, oldGatewayBinding]
  const rows = items.map(item => ({ ...item.id, displayName: '', idJson: JSON.stringify(item.id), specJson: JSON.stringify(item.spec) }))
  expect(buildWasmPluginCards(rows, gateway, '', 'edge')[0]?.enabled).toBe(true)
  expect(planMiniGatewayWasmBinding(base, gateway, items, 'edge', true)).toEqual({ gateway })
  expect(planMiniGatewayWasmBinding(base, gateway, items, 'edge', false).gateway.plugins).toEqual([{ code: 'native', kind: 'mono', priority: 2 }])
})
