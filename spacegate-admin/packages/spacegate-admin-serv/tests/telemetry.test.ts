import type { CoreConfig } from '@h-ai/core'
import { core } from '@h-ai/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

beforeEach(() => {
  for (const name of ['HAI_CORE_TELEMETRY', 'HAI_CORE_TELEMETRY_ENABLED', 'HAI_CORE_TELEMETRY_PROTOCOL', 'HAI_CORE_TELEMETRY_SAMPLERATIO'])
    vi.stubEnv(name, undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('native telemetry configuration', () => {
  it('loads the standard disabled defaults from the service configuration', () => {
    core.init({ configDir: './config' })
    expect(core.config.getOrThrow<CoreConfig>('core').telemetry).toEqual({
      enabled: false,
      protocol: 'http/protobuf',
      sampleRatio: 1,
    })
  })

  it('loads the standard framework environment overrides without application rewriting', () => {
    vi.stubEnv('HAI_CORE_TELEMETRY_ENABLED', 'true')
    vi.stubEnv('HAI_CORE_TELEMETRY_PROTOCOL', 'http/json')
    vi.stubEnv('HAI_CORE_TELEMETRY_SAMPLERATIO', '0.25')
    core.init({ configDir: './config' })
    expect(core.config.getOrThrow<CoreConfig>('core').telemetry).toEqual({
      enabled: true,
      protocol: 'http/json',
      sampleRatio: 0.25,
    })
  })
})
