import { describe, expect, it } from 'vitest'
import { buildWasmDefinitionSpec, normalizeWasmDefinitionName } from '../src/lib/spacegate/wasm-definition.js'

describe('legacy custom Wasm definition contract', () => {
  it('rebuilds runtime config from defaults and rules on every save', () => {
    const rules = [{ domain: ['api.example.com'], config: { enabled: true } }]
    const result = buildWasmDefinitionSpec('custom-auth', 'Custom auth', { image_url: 'oci://registry/auth:v2', default_config: { enabled: true }, match_rules: rules, plugin_config: { stale: true }, unknown: { keep: true } })
    expect(result.plugin_config).toEqual({ enabled: true, _rules_: rules })
    expect(result).toMatchObject({ title: 'Custom auth', image_repository: 'oci://registry/auth', image_version: 'v2', unknown: { keep: true } })
    expect(buildWasmDefinitionSpec('custom-auth', '', { ...result, default_config_disable: true }).plugin_config).toEqual({ _rules_: rules })
  })

  it.each([false, 0, 'text', ['a', 'b'], null])('preserves JSON default configuration %j', (value) => {
    const result = buildWasmDefinitionSpec('custom-auth', '', { url: 'oci://registry/auth:v1', default_config: value })
    expect(result.default_config).toEqual(value)
    expect(result.plugin_config).toEqual(value === null ? {} : { _config_: value })
  })

  it('uses existing runtime config when old data has no default_config and leaves the input unchanged', () => {
    const draft = { url: 'oci://registry/auth:v1', plugin_config: { enabled: true }, display_name: 'old', description: ' ' }
    const result = buildWasmDefinitionSpec('custom-auth', ' New name ', draft)
    expect(result).toMatchObject({ default_config: { enabled: true }, plugin_config: { enabled: true }, title: 'New name', display_name: 'New name' })
    expect(result).not.toHaveProperty('description')
    expect(draft.display_name).toBe('old')
  })

  it('normalizes only a newly created name', () => {
    expect(normalizeWasmDefinitionName(' Custom_Auth ')).toBe('custom-auth')
    expect(normalizeWasmDefinitionName('')).toBe('custom-wasm-plugin')
  })
})
