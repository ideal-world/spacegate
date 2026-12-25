import { expect, it } from 'vitest'
import { addRouteBackend, addRouteMatch, addRouteRule, buildRouteBackendRows, buildRoutePluginAvailabilityOptions, buildRoutePluginOptions, buildRoutePluginRows, buildRouteRuleRows, buildRouteWasmDefinitionOptions, newHttpRule, removeRouteBackend, removeRouteMatch, removeRouteRule, routeWasmBindingOwner, setRouteBackendKind, setRuleMatchAll, updateRouteBackend, updateRouteMatch, updateRouteMatchList } from '../miniprogram/lib/route-form'

it('adds and removes HTTP rules while retaining unknown route and rule fields', () => {
  const original = { keep: 'route', rules: [{ ...newHttpRule(), keep: 'rule' }] }
  const withSecond = addRouteRule(original)
  expect(withSecond.rules).toHaveLength(2)
  expect(withSecond.keep).toBe('route')
  expect((withSecond.rules as Array<Record<string, unknown>>)[0].keep).toBe('rule')
  expect(removeRouteRule(withSecond, 0).rules).toHaveLength(1)
  expect(removeRouteRule(original, 0)).toBe(original)
})

it('maps header and query matcher fields into native rows and clears empty arrays to null', () => {
  const config = { rules: [{ matches: [{
    path: { kind: 'RegExp', value: '^/v[0-9]+', replace: null },
    header: [{ kind: 'reg_exp', name: 'x-version', re: '^v[0-9]+$', replace: 'v' }],
    query: [{ kind: 'regular', value: { key: 'id', re: '^\\d+$' } }], method: null,
  }] }] }
  expect(buildRouteRuleRows(config)[0].matches[0]).toMatchObject({
    pathKindIndex: 2,
    headers: [{ kind: 'reg_exp', name: 'x-version', re: '^v[0-9]+$', replace: 'v' }],
    queries: [{ kind: 'regular', key: 'id', re: '^\\d+$' }],
  })
  const cleared = updateRouteMatchList(config, 0, 0, 'header', [])
  expect((cleared.rules as Array<Record<string, unknown>>)[0]).toMatchObject({ matches: [{ header: null }] })
})

it('manages HTTP and MCP backends with their minimum counts and host-kind shapes', () => {
  const http = { rules: [{ ...newHttpRule(), backends: [{ host: { kind: 'Host', host: 'api.local' }, port: 8080, plugins: [], extra: 'keep' }] }] }
  const changedHost = setRouteBackendKind(http, 0, 0, 'K8sService')
  expect(buildRouteBackendRows(changedHost)[0].backends[0]).toMatchObject({ hostKind: 'K8sService', serviceName: 'service-name', namespace: 'default', port: '8080' })
  const changedPort = updateRouteBackend(changedHost, 0, 0, { port: 9090, weight: 3, downgrade_http2: true })
  expect((changedPort.rules as Array<Record<string, any>>)[0].backends[0]).toMatchObject({ extra: 'keep', port: 9090, weight: 3, downgrade_http2: true })
  expect((addRouteBackend(http, 0).rules as Array<Record<string, unknown>>)[0]).toMatchObject({ backends: expect.arrayContaining([expect.objectContaining({ port: 80 })]) })
  const mcp = { kind: 'MCPRoute', backends: [{ host: { kind: 'File', path: '/srv' }, port: null }] }
  expect(buildRouteBackendRows(mcp)[0].backends[0]).toMatchObject({ hostKind: 'File', filePath: '/srv', port: '' })
  expect(removeRouteBackend(mcp, null, 0)).toBe(mcp)
  expect(((removeRouteBackend(http, 0, 0).rules as Array<Record<string, any>>)[0]).backends).toEqual([])
})

it('sets match-all to null, then adds editable match rows and preserves fields', () => {
  const original = { rules: [{ ...newHttpRule(), opaque: true }] }
  const all = setRuleMatchAll(original, 0, true)
  expect((all.rules as Array<Record<string, unknown>>)[0].matches).toBeNull()
  const restored = setRuleMatchAll(all, 0, false)
  const withAnother = addRouteMatch(restored, 0)
  const edited = updateRouteMatch(withAnother, 0, 0, match => ({ ...match, path: { kind: 'Exact', value: '/health', replace: null }, method: ['GET'] }))
  expect(buildRouteRuleRows(edited)[0]).toMatchObject({ matchesAll: false, matches: [{ pathKindIndex: 1, pathValue: '/health', methods: ['GET'] }, { pathValue: '/' }] })
  expect((edited.rules as Array<Record<string, unknown>>)[0].opaque).toBe(true)
  expect((removeRouteMatch(edited, 0, 0).rules as Array<Record<string, unknown>>)[0].matches).toHaveLength(1)
})

it('maps only attachable plugin instances into selectable bindings and displays their priority', () => {
  const options = buildRoutePluginOptions([
    { id: { code: 'cors', kind: 'named', name: 'edge-cors' }, display_name: 'Edge CORS', spec: {} },
    { id: { code: 'wasm', kind: 'named', name: 'geo-definition' }, spec: { image_url: 'oci://example/geo' } },
    { id: { code: 'wasm', kind: 'named', name: 'route-geo' }, display_name: 'Route Geo', spec: { binding_scope: 'route' } },
  ])
  const available = buildRoutePluginAvailabilityOptions([
    { id: { code: 'cors', kind: 'named', name: 'edge-cors' }, display_name: 'Edge CORS', spec: {} },
    { id: { code: 'wasm', kind: 'named', name: 'geo-definition' }, spec: { image_url: 'oci://example/geo' } },
    { id: { code: 'wasm', kind: 'named', name: 'route-geo' }, display_name: 'Route Geo', spec: { binding_scope: 'route' } },
  ])
  expect(options).toHaveLength(1)
  expect(options[0]).toMatchObject({ label: 'cors · edge-cors — Edge CORS', valueJson: '{"code":"cors","kind":"named","name":"edge-cors","priority":0}' })
  expect(buildRoutePluginRows([{ code: 'wasm', kind: 'named', name: 'route-geo', priority: 6 }], options, available)).toEqual([
    { index: 0, label: 'wasm · route-geo', priority: '6', isWasm: true, missing: false },
  ])
})

it('flags missing plugin instances while recognizing registered Wasm definitions', () => {
  const bindings = [
    { code: 'auth', kind: 'named', name: 'removed-auth', priority: 3 },
    { code: 'wasm', kind: 'named', name: 'route-geo', priority: 6 },
  ]
  const nativeOptions = buildRoutePluginOptions([{ id: { code: 'auth', kind: 'named', name: 'live-auth' } }])
  const wasmOptions = buildRouteWasmDefinitionOptions([{ id: { code: 'wasm', kind: 'named', name: 'route-geo' }, spec: {} }])
  const allInstances = buildRoutePluginAvailabilityOptions([{ id: { code: 'wasm', kind: 'named', name: 'route-geo' }, spec: { binding_scope: 'route' } }])

  expect(buildRoutePluginRows(bindings, nativeOptions, [...nativeOptions, ...wasmOptions]).map(row => row.missing)).toEqual([true, false])
  expect(buildRoutePluginRows([bindings[1]], nativeOptions, allInstances)[0].missing).toBe(false)
  expect(buildRoutePluginRows([bindings[0]], nativeOptions, [], false)[0].missing).toBe(false)
})

it('carries plugin availability warnings through rule and backend scopes', () => {
  const config = {
    rules: [{ plugins: [{ code: 'auth', kind: 'named', name: 'gone' }], backends: [{ plugins: [{ code: 'cors', kind: 'named', name: 'live' }] }] }],
  }
  const options = buildRoutePluginOptions([{ id: { code: 'cors', kind: 'named', name: 'live' } }])
  const rows = buildRouteRuleRows(config, options, options)

  expect(rows[0].pluginRows[0].missing).toBe(true)
  expect(rows[0].backends[0].pluginRows[0].missing).toBe(false)
})

it('selects only base Wasm definitions and uses the same route/rule/backend owners as copy migration', () => {
  const options = buildRouteWasmDefinitionOptions([
    { id: { code: 'wasm', kind: 'named', name: 'auth' }, display_name: 'Auth', spec: { image_url: 'oci://auth' } },
    { id: { code: 'wasm', kind: 'named', name: 'bound' }, spec: { binding_scope: 'route', binding_base_plugin: 'auth' } },
    { id: { code: 'cors', kind: 'named', name: 'cors' }, spec: {} },
    { id: { code: 'wasm', kind: 'anon', uid: 'anon' }, spec: {} },
  ])
  expect(options).toHaveLength(1)
  expect(options[0].label).toContain('Auth')
  expect(JSON.parse(options[0].valueJson)).toMatchObject({ code: 'wasm', kind: 'named', name: 'auth' })
  expect(routeWasmBindingOwner('api', 'route')).toBe('api-route')
  expect(routeWasmBindingOwner('api', 'rule', 1)).toBe('api-rule-2')
  expect(routeWasmBindingOwner('api', 'backend', 1, 2)).toBe('api-rule-2-backend-3')
  expect(routeWasmBindingOwner('api', 'backend', -1, 1, true)).toBe('api-mcp-backend-2')
})
