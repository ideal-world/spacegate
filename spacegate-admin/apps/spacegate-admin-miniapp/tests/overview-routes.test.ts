import { expect, it } from 'vitest'
import { buildMiniRoutePreview } from '../miniprogram/lib/overview-routes'

it('summarizes at most six routes with type, match, backend, and priority', () => {
  const routes = Array.from({ length: 7 }, (_, index) => ({
    name: `route-${index}`,
    route: {
      priority: index,
      rules: [{ matches: [{ path: { kind: 'Prefix', value: `/v${index}` } }], backends: [{ host: { kind: 'Host', host: 'api.local' }, port: 8080 }] }],
    },
  }))

  expect(buildMiniRoutePreview(routes)).toEqual(Array.from({ length: 6 }, (_, index) => ({
    name: `route-${index}`,
    kind: 'http',
    match: `Prefix /v${index}`,
    backend: 'api.local:8080',
    priority: String(index),
  })))
})

it('summarizes MCP routes and marks missing instance fields safely', () => {
  expect(buildMiniRoutePreview([
    { name: 'mcp', route: { kind: 'MCPRoute', transport: 'legacy_sse', legacy_sse: { sse_path: '/events', message_path: '/messages' }, backends: [{ host: { kind: 'K8sService', name: 'svc', namespace: 'prod' }, port: 9000 }] } },
    { name: 'empty', route: {} },
  ])).toEqual([
    { name: 'mcp', kind: 'mcp', match: '/events + /messages', backend: 'svc.prod:9000', priority: '—' },
    { name: 'empty', kind: 'http', match: 'match all', backend: '—', priority: '—' },
  ])
})

it('distinguishes legacy match-all and custom match cases in the native preview', () => {
  expect(buildMiniRoutePreview([
    { name: 'no-rules', route: { rules: [] } },
    { name: 'match-all', route: { rules: [{ matches: null }] } },
    { name: 'custom', route: { rules: [{ matches: [] }] } },
    { name: 'custom-rule', route: { rules: [{ matches: [{}] }] } },
  ]).map(route => route.match)).toEqual(['match all', 'match all', 'custom match', 'custom match'])
})
