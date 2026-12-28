import type { HaiResult } from '@h-ai/core'
import type { SpacegateUpstreamClient } from '../src/server/upstream/spacegate-upstream-client.js'
import { audit } from '@h-ai/audit'
import { core, HaiCommonError } from '@h-ai/core'
import { serv } from '@h-ai/serv'
import { spacegateContract } from 'spacegate-admin-contract'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSpacegateProcedures } from '../src/server/procedures/spacegate-procedures.js'

const ACTOR_ID = 'admin-audit-actor'

function createMockClient(): SpacegateUpstreamClient {
  return {
    configNames: vi.fn(async () => core.ok({ items: ['edge'], version: 1 })),
    configGet: vi.fn(async () => core.ok({ item: null, version: 1 })),
    configUpdate: vi.fn(async () => core.ok({ version: 2 })),
    gatewayGet: vi.fn(async () => core.ok({ gateway: null, version: 2 })),
    gatewayUpsert: vi.fn(async () => core.ok({ version: 3 })),
    gatewayDelete: vi.fn(async () => core.ok({ version: 4 })),
    routeList: vi.fn(async () => core.ok({ items: [], version: 4 })),
    routeGet: vi.fn(async () => core.ok({ route: null, version: 4 })),
    routeUpsert: vi.fn(async () => core.ok({ version: 5 })),
    routeRename: vi.fn(async () => core.ok({ version: 6 })),
    routeDelete: vi.fn(async () => core.ok({ version: 7 })),
    pluginList: vi.fn(async () => core.ok({ items: [], version: 7 })),
    pluginGet: vi.fn(async () => core.ok({ plugin: null, version: 7 })),
    pluginUpsert: vi.fn(async () => core.ok({ version: 8 })),
    pluginDelete: vi.fn(async () => core.ok({ version: 9 })),
    pluginCatalog: vi.fn(async () => core.ok({ items: [], version: 9 })),
    pluginAttrAll: vi.fn(async () => core.ok({ items: [], version: 9 })),
    pluginAttr: vi.fn(async () => core.ok({ attr: null, version: 9 })),
    pluginSchema: vi.fn(async () => core.ok({ schema: null, version: 9 })),
    pluginWasmSchema: vi.fn(async () => core.ok({ schema: null, version: 9 })),
    pluginPreviewWasmSchema: vi.fn(async () => core.ok({ schema: null })),
    pluginRefresh: vi.fn(async () => core.ok({ items: [{ code: 'basic' }, { code: 'wasm.auth' }], version: 10 })),
    discoveryInstances: vi.fn(async () => core.ok({ items: ['pod-a'], version: 10 })),
    discoveryHealth: vi.fn(async () => core.ok({ health: {}, version: 10 })),
    discoveryObservability: vi.fn(async () => core.ok({ nodes: [], version: 10 })),
    discoveryReloadGateway: vi.fn(async () => core.ok({ version: 11 })),
    discoveryReloadGlobal: vi.fn(async () => core.ok({ version: 12 })),
    discoveryReloadRoute: vi.fn(async () => core.ok({ version: 13 })),
    discoveryPreviewReloadDylibs: vi.fn(async () => core.ok({ executed: false, requiresConfirmation: true, preview: null, report: null, error: null, version: 13 })),
    discoveryReloadDylibs: vi.fn(async () => core.ok({ executed: true, requiresConfirmation: false, preview: null, report: { updatedCodes: ['sayhello'], skippedUnchanged: 0, rejectedCount: 0, results: [] }, error: null, version: 14 })),
    discoveryBackends: vi.fn(async () => core.ok({ items: [], version: 14 })),
  }
}

describe('spacegate write procedures audit logging', () => {
  let client: SpacegateUpstreamClient
  let app: ReturnType<typeof serv.createApp>
  let auditSpy: ReturnType<typeof vi.spyOn>

  async function call<T>(path: string, body: Record<string, unknown>): Promise<HaiResult<T>> {
    const response = await app.fetch(new Request(`http://localhost/api/v1${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': 'Bearer admin-test-token',
      },
      body: JSON.stringify(body),
    }))
    return response.json() as Promise<HaiResult<T>>
  }

  beforeEach(() => {
    client = createMockClient()
    app = serv.createApp({
      contract: { spacegate: spacegateContract },
      procedures: { spacegate: createSpacegateProcedures(client) },
      auth: { verifyToken: async () => core.ok({ userId: ACTOR_ID, roles: ['admin'], permissions: [] }) },
    })
    auditSpy = vi.spyOn(audit, 'log').mockResolvedValue(core.ok({ id: 'audit-entry-1' } as never))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('records sanitized audit events for all 12 SpaceGate write and reload procedures without leaking specs or secrets', async () => {
    const secretMarker = 'super-secret-upstream-token-value'
    const cases: Array<{
      path: string
      body: Record<string, unknown>
      expected: { action: string, resource: string, resourceId?: string, details: Record<string, unknown> }
    }> = [
      {
        path: '/spacegate/config/update',
        body: { item: { secret: secretMarker }, version: 1 },
        expected: { action: 'update', resource: 'spacegate-config', resourceId: undefined, details: { baseVersion: 1, version: 2 } },
      },
      {
        path: '/spacegate/gateway/upsert',
        body: { name: 'edge', gateway: { name: 'edge', tls_key: secretMarker }, version: 2, create: true },
        expected: { action: 'create', resource: 'spacegate-gateway', resourceId: 'edge', details: { baseVersion: 2, version: 3 } },
      },
      {
        path: '/spacegate/gateway/delete',
        body: { name: 'edge', version: 3 },
        expected: { action: 'delete', resource: 'spacegate-gateway', resourceId: 'edge', details: { baseVersion: 3, version: 4 } },
      },
      {
        path: '/spacegate/route/upsert',
        body: { gateway: 'edge', route: 'api', config: { secret: secretMarker }, version: 4, create: false },
        expected: { action: 'update', resource: 'spacegate-route', resourceId: 'edge/api', details: { gateway: 'edge', route: 'api', baseVersion: 4, version: 5 } },
      },
      {
        path: '/spacegate/route/rename',
        body: { gateway: 'edge', route: 'api', newName: 'api-v2', config: { secret: secretMarker }, version: 5 },
        expected: { action: 'rename', resource: 'spacegate-route', resourceId: 'edge/api-v2', details: { gateway: 'edge', previousRoute: 'api', route: 'api-v2', baseVersion: 5, version: 6 } },
      },
      {
        path: '/spacegate/route/delete',
        body: { gateway: 'edge', route: 'api-v2', version: 6 },
        expected: { action: 'delete', resource: 'spacegate-route', resourceId: 'edge/api-v2', details: { gateway: 'edge', route: 'api-v2', baseVersion: 6, version: 7 } },
      },
      {
        path: '/spacegate/plugin/upsert',
        body: {
          plugin: {
            id: { code: 'wasm.auth', kind: 'named', name: 'auth-edge' },
            displayName: 'Auth Edge',
            spec: { http_headers: { Authorization: `Bearer ${secretMarker}` } },
          },
          version: 7,
          create: true,
        },
        expected: {
          action: 'create',
          resource: 'spacegate-plugin',
          resourceId: 'wasm.auth:named:auth-edge',
          details: { code: 'wasm.auth', kind: 'named', displayName: 'Auth Edge', baseVersion: 7, version: 8 },
        },
      },
      {
        path: '/spacegate/plugin/delete',
        body: { id: { code: 'wasm.auth', kind: 'anon', uid: 'u-123' }, version: 8 },
        expected: {
          action: 'delete',
          resource: 'spacegate-plugin',
          resourceId: 'wasm.auth:anon:u-123',
          details: { code: 'wasm.auth', kind: 'anon', baseVersion: 8, version: 9 },
        },
      },
      {
        path: '/spacegate/plugin/refresh',
        body: {},
        expected: { action: 'refresh', resource: 'spacegate-plugin-catalog', resourceId: undefined, details: { count: 2, version: 10 } },
      },
      {
        path: '/spacegate/discovery/reload-gateway',
        body: { instance: 'pod-a', gateway: 'edge', version: 10 },
        expected: { action: 'reload', resource: 'spacegate-gateway', resourceId: 'pod-a/edge', details: { instance: 'pod-a', gateway: 'edge', version: 11 } },
      },
      {
        path: '/spacegate/discovery/reload-global',
        body: { instance: 'pod-a', version: 11 },
        expected: { action: 'reload', resource: 'spacegate-global', resourceId: 'pod-a', details: { instance: 'pod-a', version: 12 } },
      },
      {
        path: '/spacegate/discovery/reload-route',
        body: { instance: 'pod-a', gateway: 'edge', route: 'api-v2', version: 12 },
        expected: { action: 'reload', resource: 'spacegate-route', resourceId: 'pod-a/edge/api-v2', details: { instance: 'pod-a', gateway: 'edge', route: 'api-v2', version: 13 } },
      },
    ]

    for (const item of cases) {
      auditSpy.mockClear()
      const res = await call(item.path, item.body)
      expect(res.success, `${item.path} failed: ${JSON.stringify(res)}`).toBe(true)
      expect(auditSpy, `${item.path} should log one audit record`).toHaveBeenCalledTimes(1)
      const entry = auditSpy.mock.calls[0]?.[0] as Record<string, unknown>
      expect(entry).toMatchObject({
        userId: ACTOR_ID,
        action: item.expected.action,
        resource: item.expected.resource,
        resourceId: item.expected.resourceId,
        details: item.expected.details,
      })
      expect(JSON.stringify(entry)).not.toContain(secretMarker)
    }
  })

  it('formats mono plugin ids and skips audit logging when upstream mutation fails', async () => {
    const monoRes = await call('/spacegate/plugin/upsert', {
      plugin: { id: { code: 'limit', kind: 'mono' }, spec: { qps: 10 } },
      version: 7,
      create: false,
    })
    expect(monoRes.success).toBe(true)
    expect(auditSpy).toHaveBeenCalledWith(expect.objectContaining({
      action: 'update',
      resource: 'spacegate-plugin',
      resourceId: 'limit:mono',
    }))

    auditSpy.mockClear()
    vi.mocked(client.gatewayDelete).mockResolvedValueOnce(core.err(HaiCommonError.CONFLICT, 'version mismatch'))
    const failed = await call('/spacegate/gateway/delete', { name: 'edge', version: 1 })
    expect(failed.success).toBe(false)
    expect(auditSpy).not.toHaveBeenCalled()
  })
})
