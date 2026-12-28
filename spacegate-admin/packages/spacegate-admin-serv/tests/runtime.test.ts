import type { SpacegateAdminServerPlugin } from '../src/plugin-extension.js'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { audit } from '@h-ai/audit'
import { cache } from '@h-ai/cache'
import { core } from '@h-ai/core'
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
