import { apiContract } from '@h-ai/api-contract'
import { describe, expect, it } from 'vitest'
import * as contracts from '../src/index.js'

describe('spacegate-admin-contract', () => {
  it('defines app contract routes', () => {
    expect(contracts.spacegateAdminContract.app).toBeDefined()
    expect(contracts.appContract.info).toBeDefined()
    expect(apiContract.pathOf(contracts.appContract.info)).toBe('/app/info')
  })

  it('validates app info payload', () => {
    expect(contracts.AppInfoOutputDataSchema.safeParse({
      name: 'spacegate-admin-serv',
      version: '0.1.0',
      env: 'test',
      defaultLocale: 'zh-CN',
      supportedLocales: ['zh-CN', 'en-US'],
      startedAt: '2026-01-01T00:00:00.000Z',
      frontends: [...contracts.ENABLED_FRONTENDS],
    }).success).toBe(true)
  })

  it('validates app echo boundaries', () => {
    expect(contracts.AppEchoInputSchema.safeParse({ message: 'hello' }).success).toBe(true)
    expect(contracts.AppEchoInputSchema.safeParse({ message: '' }).success).toBe(false)
  })

  it('accepts a singleton plugin ID without a name or uid', () => {
    expect(contracts.PluginInstanceIdSchema.safeParse({ code: 'singleton', kind: 'mono' }).success).toBe(true)
    expect(contracts.PluginInstanceIdSchema.safeParse({ code: 'singleton', kind: 'mono', name: 'other' }).success).toBe(false)
  })

  it('rejects reserved and duplicate plugin contract namespaces', () => {
    expect(() => contracts.assertNoReservedContractNamespace({ app: contracts.appContract })).toThrow(/reserved/)
    expect(() => contracts.assertNoReservedContractNamespace({ example: contracts.appContract }, new Set(['example']))).toThrow(/already registered/)
    expect(contracts.assertNoReservedContractNamespace({ example: contracts.appContract }).example).toBeDefined()
  })

  it('validates plugin versions, identifiers and the complete extension set before use', () => {
    const contractVersion = contracts.ADMIN_PLUGIN_CONTRACT_VERSION
    const reports = { id: 'reports', contractVersion, contract: { reports: contracts.appContract } } as const
    expect(contractVersion).toBe(1)
    expect(contracts.validateAdminPlugins([reports, { id: 'navigation', contractVersion }])).toEqual(reports.contract)
    expect(() => contracts.validateAdminPlugins([reports, reports])).toThrow(/id must be unique/)
    expect(() => contracts.validateAdminPlugins([reports, { ...reports, id: 'duplicate' }])).toThrow(/already registered/)
    expect(() => contracts.validateAdminPlugins([{ ...reports, contract: { close: contracts.appContract } }])).toThrow(/reserved/)
  })
})
