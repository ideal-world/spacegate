import type { HttpTracingConfig } from '@h-ai/core'
import type { SpacegateAdminServerPlugin, SpacegateAdminServerPluginContext } from '../src/plugin-extension.js'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { audit } from '@h-ai/audit'
import { cache } from '@h-ai/cache'
import { core, HaiCommonError } from '@h-ai/core'
import { crypto } from '@h-ai/crypto'
import { iam } from '@h-ai/iam'
import { reldb } from '@h-ai/reldb'
import { storage } from '@h-ai/storage'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeModules, initializeModules } from '../src/server/runtime.js'

let storageRoot: string

beforeEach(async () => {
  storageRoot = await mkdtemp(path.join(os.tmpdir(), 'spacegate-admin-bootstrap-'))
  vi.stubEnv('HAI_DB_DATABASE', '":memory:"')
  vi.stubEnv('HAI_STORAGE_ROOT', storageRoot)
  vi.stubEnv('HAI_IAM_PASSWORD_REQUIREUPPERCASE', 'true')
  core.init({ configDir: './config' })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await closeModules()
  vi.unstubAllEnvs()
  await rm(storageRoot, { recursive: true, force: true })
})

it('checks plugin compatibility before starting modules or invoking init hooks', async () => {
  const plugin: SpacegateAdminServerPlugin = {
    id: 'reports',
    contractVersion: 1,
    contract: { reports: {} },
    createProcedures: () => ({ reports: {} }),
    init: vi.fn(),
  }
  Reflect.deleteProperty(plugin, 'contractVersion')
  await expect(initializeModules({ plugins: [plugin] })).rejects.toThrow(/reports.*contractVersion/)
  expect(plugin.init).not.toHaveBeenCalled()
  expect(reldb.isInitialized).toBe(false)
})

it('preserves the host tracing override in plugin init and retried close upstream calls', async () => {
  vi.stubEnv('HAI_ADMIN_DEFAULT_PASSWORD', 'Bootstrap-plugin-tracing-Admin123!')
  vi.stubEnv('HAI_SPACEGATE_ADMINBASEURL', 'http://localhost:9080')
  vi.stubEnv('HAI_SPACEGATE_ADMINAK', 'test-admin-ak')
  vi.stubEnv('HAI_SPACEGATE_ADMINSK', 'test-admin-sk')
  core.init({ configDir: './config' })
  const tracing: HttpTracingConfig = { traceHeader: 'X-Correlation-Id', compatTraceHeaders: [] }
  const inject = vi.spyOn(core.tracing, 'injectTraceHeaders')
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => String(input).endsWith('/auth/login')
    ? new Response(null, { headers: { 'set-cookie': 'jwt=test-token; HttpOnly; Path=/' } })
    : Response.json(['gateway'], { headers: { 'x-server-version': '1' } }))
  const request = async ({ spacegateClient }: SpacegateAdminServerPluginContext) => {
    const result = await spacegateClient.configNames()
    expect(result.success).toBe(true)
  }
  const close = vi.fn(request).mockImplementationOnce(async (context) => {
    await request(context)
    throw new Error('Transient plugin close failure')
  })
  const plugin: SpacegateAdminServerPlugin = {
    id: 'lifecycle-tracing',
    contractVersion: 1,
    contract: { lifecycleTracing: {} },
    createProcedures: () => ({ lifecycleTracing: {} }),
    init: request,
    close,
  }

  await initializeModules({ plugins: [plugin], tracing })
  expect(inject).toHaveBeenCalledTimes(2)
  const initRules = inject.mock.calls.map(([, rules]) => rules)
  inject.mockClear()

  await expect(closeModules()).rejects.toThrow('Application cleanup failed')
  expect(inject).toHaveBeenCalledTimes(2)
  const closeRules = inject.mock.calls.map(([, rules]) => rules)
  inject.mockClear()

  await closeModules()
  expect(close).toHaveBeenCalledTimes(2)
  expect(inject).toHaveBeenCalledTimes(2)
  expect([...initRules, ...closeRules, ...inject.mock.calls.map(([, rules]) => rules)].every(rules => rules === tracing)).toBe(true)
})

it.each([
  { password: 'abc', reason: /at least 8 characters|至少为 8 个字符/ },
  { password: 'lowercase123!', reason: /uppercase letters|大写字母/ },
])('startup explains the failed password policy and permits a clean retry: $password', async ({ password, reason }) => {
  vi.stubEnv('HAI_ADMIN_DEFAULT_PASSWORD', password)
  await expect(initializeModules()).rejects.toThrow(reason)
  for (const module of [audit, iam, storage, crypto, cache, reldb])
    expect(module.isInitialized).toBe(false)

  // 失败后再次初始化，确认未保留半成品管理员或未释放的模块。
  vi.stubEnv('HAI_ADMIN_DEFAULT_PASSWORD', 'Bootstrap-retry-Admin123!')
  await initializeModules()
  const users = await iam.user.listUsers({ page: 1, pageSize: 10 })
  expect(users.success).toBe(true)
  if (users.success) {
    expect(users.data.total).toBe(1)
    expect(users.data.items[0]?.username).toBe('admin')
  }
})

it('closes already initialized plugins in reverse order when a later plugin init fails', async () => {
  vi.stubEnv('HAI_ADMIN_DEFAULT_PASSWORD', 'Bootstrap-plugin-rollback-Admin123!')
  const order: string[] = []
  const first: SpacegateAdminServerPlugin = {
    id: 'plugin-first',
    contractVersion: 1,
    contract: { firstPlugin: {} },
    createProcedures: () => ({ firstPlugin: {} }),
    init: () => { order.push('init:first') },
    close: () => { order.push('close:first') },
  }
  const second: SpacegateAdminServerPlugin = {
    id: 'plugin-second',
    contractVersion: 1,
    contract: { secondPlugin: {} },
    createProcedures: () => ({ secondPlugin: {} }),
    init: () => {
      order.push('init:second')
      throw new Error('second plugin init failed')
    },
    close: () => { order.push('close:second') },
  }

  await expect(initializeModules({ plugins: [first, second] })).rejects.toThrow(/second plugin init failed/)
  expect(order).toEqual(['init:first', 'init:second', 'close:first'])
  expect(reldb.isInitialized).toBe(false)
})

it('retains plugins whose close hook failed so closeModules retry closes them cleanly', async () => {
  vi.stubEnv('HAI_ADMIN_DEFAULT_PASSWORD', 'Bootstrap-plugin-close-retry-Admin123!')
  const firstClose = vi.fn().mockRejectedValueOnce(new Error('first close transient failure')).mockResolvedValueOnce(undefined)
  const secondClose = vi.fn().mockResolvedValue(undefined)
  const first: SpacegateAdminServerPlugin = {
    id: 'plugin-retry-first',
    contractVersion: 1,
    contract: { retryFirst: {} },
    createProcedures: () => ({ retryFirst: {} }),
    close: firstClose,
  }
  const second: SpacegateAdminServerPlugin = {
    id: 'plugin-retry-second',
    contractVersion: 1,
    contract: { retrySecond: {} },
    createProcedures: () => ({ retrySecond: {} }),
    close: secondClose,
  }

  await initializeModules({ plugins: [first, second] })
  await expect(closeModules()).rejects.toThrow(/Application cleanup failed/)
  expect(secondClose).toHaveBeenCalledTimes(1)
  expect(firstClose).toHaveBeenCalledTimes(1)

  await closeModules()
  expect(secondClose).toHaveBeenCalledTimes(1)
  expect(firstClose).toHaveBeenCalledTimes(2)
  expect(reldb.isInitialized).toBe(false)
})

it('closes telemetry on startup rollback and reports safe failure codes on shutdown', async () => {
  vi.stubEnv('HAI_ADMIN_DEFAULT_PASSWORD', 'abc')
  const close = vi.spyOn(core.telemetry, 'close').mockResolvedValue(core.ok(undefined))
  await expect(initializeModules()).rejects.toThrow()
  expect(close).toHaveBeenCalledOnce()
  close.mockResolvedValueOnce(core.err(HaiCommonError.INTERNAL_ERROR, 'sensitive collector details'))
  const error = vi.spyOn(core.logger, 'error')
  await expect(closeModules()).rejects.toThrow('Application cleanup failed')
  expect(error).toHaveBeenCalledWith('Failed to close telemetry', { error: HaiCommonError.INTERNAL_ERROR.code })
  expect(JSON.stringify(error.mock.calls)).not.toContain('sensitive collector details')
  await closeModules()
})

it('stops startup and closes telemetry when native telemetry initialization fails', async () => {
  const init = vi.spyOn(core.telemetry, 'init').mockResolvedValueOnce(core.err(HaiCommonError.INTERNAL_ERROR, 'telemetry initialization failed'))
  const close = vi.spyOn(core.telemetry, 'close')
  const databaseInit = vi.spyOn(reldb, 'init')
  await expect(initializeModules()).rejects.toThrow('Failed to initialize telemetry')
  expect(init).toHaveBeenCalledExactlyOnceWith()
  expect(databaseInit).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledOnce()
})
