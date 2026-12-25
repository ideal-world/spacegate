import { describe, expect, it } from 'vitest'
import { routeMatchSummary } from '../src/lib/spacegate/model.js'

describe('routeMatchSummary', () => {
  it('distinguishes match-all and custom match semantics from the legacy overview', () => {
    expect(routeMatchSummary({ rules: [] })).toBe('match all')
    expect(routeMatchSummary({ rules: [{ matches: null }] })).toBe('match all')
    expect(routeMatchSummary({ rules: [{ matches: [] }] })).toBe('custom match')
    expect(routeMatchSummary({ rules: [{ matches: [{}] }] })).toBe('custom match')
  })

  it('summarizes all legacy HTTP match types and extra rules', () => {
    expect(routeMatchSummary({ rules: [{ matches: [{ path: { kind: 'PathPrefix', value: '/api' } }] }] })).toBe('PathPrefix /api')
    expect(routeMatchSummary({ rules: [{ matches: [{ method: ['GET', 'POST'] }] }] })).toBe('GET, POST')
    expect(routeMatchSummary({ rules: [{ matches: [{ header: [{ name: 'x-a' }, { name: 'x-b' }] }] }] })).toBe('2 header matches')
    expect(routeMatchSummary({ rules: [{ matches: [{ query: [{ name: 'q' }] }] }] })).toBe('1 query matches')
    expect(routeMatchSummary({ rules: [{ matches: [{ method: ['GET'] }] }, { matches: [] }, { matches: [] }] })).toBe('GET  +2 more rules')
  })

  it('summarizes MCP transports with the legacy defaults', () => {
    expect(routeMatchSummary({ kind: 'MCPRoute', transport: 'legacy_sse', legacy_sse: {} })).toBe('/sse + /message')
    expect(routeMatchSummary({ kind: 'MCPRoute', transport: 'streamable_http', path: '/mcp' })).toBe('streamable_http /mcp')
  })
})
