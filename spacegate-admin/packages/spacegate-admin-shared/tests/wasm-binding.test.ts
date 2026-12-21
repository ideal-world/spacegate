import { describe, expect, it } from 'vitest'
import { createWasmBindingConfig, gatewayWasmBindings, planGatewayWasmBinding, resolveWasmBindingInstance, stableWasmBindingId } from '../src/lib/spacegate/wasm-binding.js'

const base = {
  ref: { code: 'wasm', kind: 'named' as const, name: 'demo' },
  displayName: 'Demo',
  spec: {
    image_url: 'oci://example/demo',
    default_config: { threshold: 5 },
    oci_auth: { registry: 'registry.example', username: 'fixture-user', password: 'fixture-password' },
    http_headers: { Authorization: 'Bearer fixture-token' },
  },
  raw: {},
}

describe('wasm resource binding', () => {
  it('isolates new bindings by gateway and preserves case-sensitive resource identities', () => {
    const first = stableWasmBindingId('route', 'same-route', 'demo', 'gateway-a')
    expect(first).toMatch(/^bind-v2-/)
    expect(first).not.toBe(stableWasmBindingId('route', 'same-route', 'demo', 'gateway-b'))
    expect(first).not.toBe(stableWasmBindingId('route', 'Same-route', 'demo', 'gateway-a'))
    expect(stableWasmBindingId('route', 'a:b', 'c', 'gateway-a')).not.toBe(stableWasmBindingId('route', 'a', 'b:c', 'gateway-a'))
    expect(createWasmBindingConfig(base, 'route', 'same-route', {}, 'gateway-a').spec.binding_gateway).toBe('gateway-a')
  })

  it('only reopens a legacy binding through its explicit resource reference', () => {
    const old = createWasmBindingConfig(base, 'route', 'same-route', { threshold: 3 })
    const instance = { ref: old.id, displayName: 'Legacy', spec: old.spec, raw: {} }
    expect(resolveWasmBindingInstance(base, 'route', 'same-route', 'gateway-a', [instance], old.id)).toBe(instance)
    expect(resolveWasmBindingInstance(base, 'route', 'same-route', 'gateway-b', [instance])).toBeNull()
    const scoped = createWasmBindingConfig(base, 'route', 'same-route', {}, 'gateway-a')
    const other = { ref: scoped.id, displayName: '', spec: scoped.spec, raw: {} }
    expect(() => resolveWasmBindingInstance(base, 'route', 'same-route', 'gateway-b', [other], other.ref)).toThrow('WASM_BINDING_IDENTITY_CONFLICT')
  })

  it('recognizes both direct definitions and scoped gateway references', () => {
    const config = createWasmBindingConfig(base, 'gateway', 'gateway-a-gateway', {}, 'gateway-a')
    const instance = { ref: config.id, displayName: '', spec: config.spec, raw: {} }
    const bindings = [{ ...base.ref, priority: 3 }, { ...config.id, priority: 1 }, { code: 'basic', kind: 'named', name: 'keep' }]
    expect(gatewayWasmBindings(base, bindings, [instance])).toHaveLength(2)
    const plan = planGatewayWasmBinding(base, { name: 'gateway-a', plugins: bindings }, [instance], 'gateway-a', false)
    expect(plan.gateway.plugins).toEqual([bindings[2]])
    expect(plan.plugin).toBeUndefined()
  })

  it('enables a gateway with its own copy and never overwrites an existing independent config', () => {
    const plan = planGatewayWasmBinding(base, { name: 'gateway-a', custom: true }, [], 'gateway-a', true)
    expect(plan.plugin?.spec).toMatchObject({ binding_gateway: 'gateway-a', binding_scope: 'gateway', binding_config_mode: 'default', plugin_config: { threshold: 5 } })
    expect(plan.gateway).toMatchObject({ custom: true, plugins: [{ ...plan.plugin?.id, priority: 0 }] })
    const independent = { ref: plan.plugin!.id, displayName: 'Own', spec: { ...plan.plugin!.spec, plugin_config: { threshold: 99 } }, raw: {} }
    const reused = planGatewayWasmBinding(base, { name: 'gateway-a' }, [independent], 'gateway-a', true)
    expect(reused.plugin).toBeUndefined()
    expect(reused.gateway.plugins).toEqual([{ ...independent.ref, priority: 0 }])
    expect(independent.spec.plugin_config).toEqual({ threshold: 99 })
    const existing = planGatewayWasmBinding(base, { name: 'gateway-a', plugins: [{ ...base.ref, priority: 7 }] }, [], 'gateway-a', true)
    expect(existing.changed).toBe(false)
    expect(existing.plugin).toBeUndefined()
    expect(base.spec.default_config).toEqual({ threshold: 5 })
  })
  it('uses the legacy stable identity for each resource scope', () => {
    expect(stableWasmBindingId('route', 'route-a-route', 'demo')).toBe('bind-4c95e8f4')
    expect(stableWasmBindingId('rule', 'route-a-rule-1', 'demo')).toBe('bind-39f23172')
  })

  it('creates separate binding instances and keeps base configuration independent', () => {
    const route = createWasmBindingConfig(base, 'route', 'route-a-route', { threshold: 9 })
    const rule = createWasmBindingConfig(base, 'rule', 'route-a-rule-1', { threshold: 3 })
    expect(route.id).toEqual({ code: 'wasm', kind: 'named', name: 'bind-4c95e8f4' })
    expect(rule.id).toEqual({ code: 'wasm', kind: 'named', name: 'bind-39f23172' })
    expect(route.spec).toMatchObject({
      binding_scope: 'route',
      binding_owner: 'route-a-route',
      binding_base_plugin: 'demo',
      plugin_config: { threshold: 9 },
      image_url: 'oci://example/demo',
      oci_auth: { registry: 'registry.example', username: 'fixture-user', password: 'fixture-password' },
      http_headers: { Authorization: 'Bearer fixture-token' },
    })
    expect(rule.spec).toMatchObject({
      binding_scope: 'rule',
      plugin_config: { threshold: 3 },
      oci_auth: { registry: 'registry.example', username: 'fixture-user', password: 'fixture-password' },
      http_headers: { Authorization: 'Bearer fixture-token' },
    })
    expect(base.spec.default_config).toEqual({ threshold: 5 })
  })
})

it('parses YAML object configuration and rejects arrays and invalid YAML', async () => {
  const { parseWasmYaml } = await import('../src/lib/spacegate/wasm-binding.js')
  expect(parseWasmYaml('limit: 8\nnested:\n  enabled: true')).toEqual({ limit: 8, nested: { enabled: true } })
  expect(() => parseWasmYaml('- not-an-object')).toThrow()
  expect(() => parseWasmYaml('bad: [')).toThrow()
})

it('refreshes a binding source while preserving its independent runtime configuration', async () => {
  const { refreshWasmBindingSource } = await import('../src/lib/spacegate/wasm-binding.js')
  const base = { ref: { code: 'wasm', kind: 'named', name: 'demo' }, displayName: 'Demo', spec: { image_url: 'new', plugin_config: { base: true }, extra: 1 }, raw: {} } as const
  const binding = { ref: { code: 'wasm', kind: 'named', name: 'bound' }, displayName: 'Bound', spec: { image_url: 'old', binding_base_plugin: 'demo', binding_scope: 'route', plugin_config: { own: true }, default_config: { own: true } }, raw: {} } as const
  expect(refreshWasmBindingSource(base, binding)).toMatchObject({ spec: { image_url: 'new', extra: 1, binding_scope: 'route', plugin_config: { own: true }, default_config: { own: true } } })
})

it('plans isolated Wasm bindings for a copied route and preserves their config', async () => {
  const { planRouteWasmBindings, stableWasmBindingId } = await import('../src/lib/spacegate/wasm-binding.js')
  const base = { ref: { code: 'wasm', kind: 'named', name: 'demo' }, displayName: 'Demo', spec: { image_url: 'img' }, raw: {} } as const
  const oldName = stableWasmBindingId('route', 'route-a-route', 'demo')
  const old = { ref: { code: 'wasm', kind: 'named', name: oldName }, displayName: 'old', spec: { image_url: 'img', binding_scope: 'route', binding_owner: 'route-a-route', binding_base_plugin: 'demo', binding_config_mode: 'xml', plugin_config: '<config />', default_config: '<config />' }, raw: {} } as const
  const route = { route_name: 'route-a-copy', plugins: [{ ...old.ref, priority: 4 }], rules: [] }
  const result = planRouteWasmBindings(route, [base, old])
  const newName = stableWasmBindingId('route', 'route-a-copy-route', 'demo')
  expect(result.route.plugins).toEqual([{ code: 'wasm', kind: 'named', name: newName, priority: 4 }])
  expect(result.creates).toHaveLength(1)
  expect(result.creates[0]).toMatchObject({ id: { name: newName }, spec: { binding_owner: 'route-a-copy-route', binding_config_mode: 'xml', plugin_config: '<config />' } })
  expect(route.plugins[0]?.name).toBe(oldName)
})

it('plans independent rule and backend bindings and rejects an occupied target ID', async () => {
  const { planRouteWasmBindings, stableWasmBindingId } = await import('../src/lib/spacegate/wasm-binding.js')
  const base = { ref: { code: 'wasm', kind: 'named', name: 'demo' }, displayName: 'Demo', spec: {}, raw: {} } as const
  const old = { ref: { code: 'wasm', kind: 'named', name: 'old' }, displayName: 'old', spec: { binding_scope: 'rule', binding_owner: 'a-rule-1', binding_base_plugin: 'demo', plugin_config: { n: 1 } }, raw: {} } as const
  const route = { route_name: 'b', rules: [{ plugins: [{ ...old.ref, priority: 0 }], backends: [{ plugins: [{ ...old.ref, priority: 2 }] }] }] }
  const plan = planRouteWasmBindings(route, [base, old])
  expect(plan.creates.map(item => item.spec.binding_owner)).toEqual(['b-rule-1', 'b-rule-1-backend-1'])
  const collision = { ref: { code: 'wasm', kind: 'named', name: stableWasmBindingId('rule', 'b-rule-1', 'demo') }, displayName: '', spec: { binding_scope: 'rule', binding_owner: 'another' }, raw: {} } as const
  expect(() => planRouteWasmBindings(route, [base, old, collision])).toThrow('WASM_BINDING_IDENTITY_CONFLICT')
})

it('copies a route binding into the target gateway namespace without modifying its old instance', async () => {
  const { planRouteWasmBindings } = await import('../src/lib/spacegate/wasm-binding.js')
  const oldConfig = createWasmBindingConfig(base, 'route', 'same-route', { threshold: 9 }, 'gateway-a')
  const old = { ref: oldConfig.id, displayName: 'Old', spec: oldConfig.spec, raw: {} }
  const plan = planRouteWasmBindings({ route_name: 'same', plugins: [{ ...old.ref, priority: 7 }], rules: [] }, [base, old], 'gateway-b')
  expect(plan.creates).toHaveLength(1)
  expect(plan.creates[0]).toMatchObject({ spec: { binding_gateway: 'gateway-b', plugin_config: { threshold: 9 } } })
  expect(plan.creates[0].id).not.toEqual(old.ref)
  expect(old.spec.binding_gateway).toBe('gateway-a')
})
