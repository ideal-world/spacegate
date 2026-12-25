import { describe, expect, it } from 'vitest'
import { normalizeWasmAuth } from '../src/lib/spacegate/wasm-auth.js'

describe('normalizeWasmAuth', () => {
  it('trims legacy OCI credential and HTTP header values while preserving explicit secret clearing', () => {
    const result = normalizeWasmAuth({
      registry: ' registry.example ',
      username: ' fixture-user ',
      password: ' fixture-password ',
      bearer_token: ' ',
      identity_token: '',
      custom_auth: { enabled: true },
    }, [
      { name: ' Authorization ', value: ' Bearer fixture-token ' },
      { name: ' ', value: ' ' },
    ])

    expect(result).toEqual({
      ociAuth: {
        registry: 'registry.example',
        username: 'fixture-user',
        password: 'fixture-password',
        bearer_token: '',
        identity_token: '',
        custom_auth: { enabled: true },
      },
      httpHeaders: { Authorization: 'Bearer fixture-token' },
    })
  })

  it('omits an entirely empty OCI auth object so users can clear it', () => {
    expect(normalizeWasmAuth({ registry: ' ', password: ' ' }, [])).toEqual({
      ociAuth: undefined,
      httpHeaders: {},
    })
  })
})
