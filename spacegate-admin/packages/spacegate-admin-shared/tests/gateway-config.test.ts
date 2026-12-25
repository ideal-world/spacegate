import { describe, expect, it } from 'vitest'
import { isGatewayResourceConfig } from '../src/lib/spacegate/gateway-config.js'

describe('gateway resource structure', () => {
  it('accepts known Rust gateway fields and preserves extension fields', () => {
    const resource = {
      name: 'edge',
      parameters: { observability: { traces: { sample_ratio: 0.25, custom: 'kept' } } },
      listeners: [{ name: 'public', port: 443, protocol: { type: 'https', tls: { mode: 'Terminate', key: '', cert: '' } } }],
      custom_gateway_field: { preserved: true },
    }

    expect(isGatewayResourceConfig(resource)).toBe(true)
    expect(resource.custom_gateway_field).toEqual({ preserved: true })
    expect(resource.parameters.observability.traces.custom).toBe('kept')
  })

  it('rejects invalid known field types at each gateway structure level', () => {
    expect(isGatewayResourceConfig({ listeners: [{ port: '443' }] })).toBe(false)
    expect(isGatewayResourceConfig({ parameters: { observability: { metrics: { enabled: 'yes' } } } })).toBe(false)
    expect(isGatewayResourceConfig({ listeners: [{ protocol: { type: 'https', tls: { mode: 'Terminate', key: '', cert: 1 } } }] })).toBe(false)
    expect(isGatewayResourceConfig({ listeners: null })).toBe(false)
    expect(isGatewayResourceConfig({ listeners: [{ name: null }] })).toBe(false)
    expect(isGatewayResourceConfig({ parameters: { observability: { enabled: null } } })).toBe(false)
  })

  it('rejects non-object imports', () => {
    expect(isGatewayResourceConfig([])).toBe(false)
    expect(isGatewayResourceConfig(null)).toBe(false)
  })
})
