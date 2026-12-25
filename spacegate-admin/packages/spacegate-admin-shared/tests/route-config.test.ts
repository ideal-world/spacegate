import { describe, expect, it } from 'vitest'
import { isRouteResourceConfig } from '../src/lib/spacegate/route-config.js'

describe('route resource structure', () => {
  it('accepts HTTP and MCP resources while preserving extension fields', () => {
    const http = {
      route_name: 'api',
      rules: [{ matches: [{ path: { kind: 'Prefix', value: '/', replace: null } }], backends: [{ host: { kind: 'Host', host: '127.0.0.1' }, port: 8080, plugins: [] }] }],
      extension: { enabled: true },
    }
    const mcp = {
      kind: 'MCPRoute',
      route_name: 'tools',
      transport: 'legacy_sse',
      path: '/mcp',
      legacy_sse: { sse_path: '/sse', message_path: '/messages' },
      backends: [{ host: { kind: 'File', path: '/tmp/tools' } }],
      plugins: [],
      timeout_mode: 'disabled',
      session_affinity: 'mcp_session',
      extension: 'kept',
    }

    expect(isRouteResourceConfig(http)).toBe(true)
    expect(http.extension).toEqual({ enabled: true })
    expect(isRouteResourceConfig(mcp)).toBe(true)
    expect(mcp.extension).toBe('kept')
  })

  it('rejects malformed nested route structures and known field types', () => {
    expect(isRouteResourceConfig({ route_name: 'api', rules: [{ matches: 'any', backends: [] }] })).toBe(false)
    expect(isRouteResourceConfig({ route_name: 'api', rules: [{ matches: [{ path: { kind: 'prefix', value: '/' } }], backends: [] }] })).toBe(false)
    expect(isRouteResourceConfig({ route_name: 'api', rules: [{ matches: [], backends: [{ host: { kind: 'Host', host: 1 } }] }] })).toBe(false)
    expect(isRouteResourceConfig({ kind: 'MCPRoute', route_name: 'mcp', path: '/mcp', transport: 'http', backends: [] })).toBe(false)
  })

  it('rejects non-object route imports', () => {
    expect(isRouteResourceConfig([])).toBe(false)
    expect(isRouteResourceConfig(null)).toBe(false)
  })
})
