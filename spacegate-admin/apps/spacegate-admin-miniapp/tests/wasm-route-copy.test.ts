import { expect, it } from 'vitest'
import { createMiniWasmBinding, miniStableWasmBindingId, planRouteWasmBindings } from '../miniprogram/lib/wasm-route-copy'

it('creates a scoped binding from a named Wasm definition and preserves runtime source fields', () => {
  const source = { id: { code: 'wasm', kind: 'named', name: 'auth' }, display_name: 'Auth', spec: { image_url: 'oci://registry/auth', http_headers: { Authorization: 'secret' }, default_config: { mode: 'safe' } } }
  const binding = createMiniWasmBinding(source, 'rule', 'api-rule-1', { mode: 'strict' })
  expect(binding.id).toEqual({ code: 'wasm', kind: 'named', name: miniStableWasmBindingId('rule', 'api-rule-1', 'auth') })
  expect(binding.spec).toMatchObject({
    image_url: 'oci://registry/auth',
    http_headers: { Authorization: 'secret' },
    binding_scope: 'rule',
    binding_owner: 'api-rule-1',
    binding_base_plugin: 'auth',
    binding_config_mode: 'schema',
    plugin_config: { mode: 'strict' },
    default_config: { mode: 'strict' },
  })
  const sameScope = createMiniWasmBinding(source, 'rule', 'api-rule-1', {})
  const otherScope = createMiniWasmBinding(source, 'backend', 'api-backend-1', {})
  expect(sameScope.id.kind === 'named' && binding.id.kind === 'named' ? sameScope.id.name : '').toBe(binding.id.kind === 'named' ? binding.id.name : '')
  expect(otherScope.id.kind === 'named' && binding.id.kind === 'named' ? otherScope.id.name : '').not.toBe(binding.id.kind === 'named' ? binding.id.name : '')
})

it('rejects non-definition Wasm instances when creating a new binding', () => {
  expect(() => createMiniWasmBinding({ id: { code: 'wasm', kind: 'anon', uid: 'x' }, spec: {} }, 'route', 'r-route', {})).toThrow('A named Wasm definition is required')
})

it('creates a separate binding for a renamed route while keeping runtime config', () => {
  const route = { route_name: 'renamed', plugins: [{ code: 'wasm', kind: 'named', name: 'old', priority: 2 }] }
  const items = [
    { code: 'wasm', kind: 'named', name: 'demo', spec: { image_url: 'img' } },
    { code: 'wasm', kind: 'named', name: 'old', spec: { binding_scope: 'route', binding_owner: 'original-route', binding_base_plugin: 'demo', binding_config_mode: 'json', plugin_config: { limit: 7 } } },
  ]
  const plan = planRouteWasmBindings(route, items)
  expect(plan.creates).toHaveLength(1)
  expect(plan.creates[0]).toMatchObject({ spec: { binding_owner: 'renamed-route', plugin_config: { limit: 7 } } })
  expect((plan.route.plugins as Array<Record<string, unknown>>)[0]?.name).not.toBe('old')
  expect(route.plugins[0]?.name).toBe('old')
})


it('namespaces scoped IDs by gateway while preserving the legacy algorithm and case-sensitive identity', () => {
  expect(miniStableWasmBindingId(' Rule ', 'API', 'AUTH')).toBe(miniStableWasmBindingId('rule', 'api', 'auth'))
  const first = miniStableWasmBindingId('route', 'api-route', 'auth', 'gateway-a')
  expect(first).toMatch(/^bind-v2-[0-9a-f]{8}$/)
  expect(first).not.toBe(miniStableWasmBindingId('route', 'api-route', 'auth', 'gateway-b'))
  expect(first).not.toBe(miniStableWasmBindingId('route', 'API-route', 'auth', 'gateway-a'))
  expect(miniStableWasmBindingId('route', 'a:b', 'c', 'gw')).not.toBe(miniStableWasmBindingId('route', 'a', 'b:c', 'gw'))
  const base = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: {} }
  expect(createMiniWasmBinding(base, 'route', 'api-route', {}, ' gateway-a ')).toMatchObject({ id: { name: first }, spec: { binding_gateway: 'gateway-a' } })
})

it('copies same-name routes across gateways and rejects a mismatched gateway at the target ID', () => {
  const route = { route_name: 'api', plugins: [{ code: 'wasm', kind: 'named', name: 'legacy', priority: 8 }] }
  const items = [
    { code: 'wasm', kind: 'named', name: 'auth', spec: {} },
    { code: 'wasm', kind: 'named', name: 'legacy', spec: { binding_scope: 'route', binding_owner: 'api-route', binding_gateway: 'gateway-a', binding_base_plugin: 'auth', plugin_config: { limit: 7 } } },
  ]
  const plan = planRouteWasmBindings(route, items, 'gateway-b')
  expect(plan.creates).toHaveLength(1)
  expect(plan.creates[0]).toMatchObject({ id: { name: miniStableWasmBindingId('route', 'api-route', 'auth', 'gateway-b') }, spec: { binding_gateway: 'gateway-b', plugin_config: { limit: 7 } } })
  expect(plan.route.plugins).toEqual([{ ...plan.creates[0]!.id, priority: 8 }])
  expect(() => planRouteWasmBindings(route, [...items, { ...plan.creates[0], spec: { ...(plan.creates[0]!.spec as Record<string, unknown>), binding_gateway: 'gateway-a' } }], 'gateway-b')).toThrow('WASM_BINDING_IDENTITY_CONFLICT')
})

it('keeps explicit legacy references unchanged for the same route and gateway', () => {
  const route = { route_name: 'api', plugins: [{ code: 'wasm', kind: 'named', name: 'legacy', priority: 8 }] }
  const items = [{ code: 'wasm', kind: 'named', name: 'legacy', spec: { binding_scope: 'route', binding_owner: 'api-route', binding_base_plugin: 'auth' } }]
  expect(planRouteWasmBindings(route, items, 'gateway-a')).toEqual({ route, creates: [] })
})
