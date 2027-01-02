import type { HttpTracingConfig } from '@h-ai/core'
import type { TransportClient } from '@h-ai/crypto'
import type { ServContext } from '@h-ai/serv'
import type { Server } from 'node:http'
import type { SpacegateAdminServerPlugin } from '../src/plugin-extension.js'
import { Buffer } from 'node:buffer'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { apiContract } from '@h-ai/api-contract'
import { core } from '@h-ai/core'
import { crypto } from '@h-ai/crypto'
import { serv } from '@h-ai/serv'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createServerApp } from '../src/app-server.js'
import { closeModules, initializeModules } from '../src/server/runtime.js'

const TRACE_ID = '0123456789abcdef0123456789abcdef'
const PARENT_ID = '0123456789abcdef'
const TRACEPARENT = `00-${TRACE_ID}-${PARENT_ID}-01`
const rules: HttpTracingConfig = {
  traceHeader: 'X-Correlation-Id',
  compatTraceHeaders: ['X-Legacy-Correlation'],
  propagateHeaders: [{ header: 'X-Region', allowedValues: ['east'], spanAttribute: 'deployment.region' }],
}
const probeContract = {
  read: apiContract.route({ method: 'POST', path: '/trace-probe' })
    .output(apiContract.haiResultSchema(z.object({ requestId: z.string(), traceId: z.string() }))),
}
const plugin: SpacegateAdminServerPlugin = {
  id: 'trace-probe',
  contractVersion: 1,
  contract: { traceProbe: probeContract },
  createProcedures: ({ spacegateClient }) => ({
    traceProbe: serv.implement(probeContract).context<ServContext>().route('read', async ({ context }) => {
      const result = await spacegateClient.configNames()
      if (!result.success)
        return result
      return core.ok({ requestId: context.requestId, traceId: context.traceId ?? '' })
    }).build(),
  }),
}
const SpanSchema = z.object({
  name: z.string(),
  traceId: z.string(),
  spanId: z.string(),
  parentSpanId: z.string().optional(),
  kind: z.number(),
  attributes: z.array(z.object({ key: z.string(), value: z.unknown() })).optional(),
})
const ExportSchema = z.object({
  resourceSpans: z.array(z.object({
    resource: z.object({ attributes: z.array(z.object({ key: z.string(), value: z.unknown() })) }),
    scopeSpans: z.array(z.object({ spans: z.array(SpanSchema) })),
  })),
})

let storageRoot: string
let receiver: Server
let upstream: Server
let collectorUrl: string
let transport: TransportClient | undefined
const exports: { path: string, body: unknown }[] = []
const requests: { path: string, headers: Headers }[] = []

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Expected a TCP listener')
  return `http://127.0.0.1:${address.port}`
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

beforeEach(async () => {
  exports.length = 0
  requests.length = 0
  storageRoot = await mkdtemp(path.join(os.tmpdir(), 'spacegate-admin-tracing-'))
  for (const name of ['OTEL_SDK_DISABLED', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'OTEL_SERVICE_NAME', 'HAI_CORE_TELEMETRY', 'HAI_CORE_TELEMETRY_ENABLED', 'HAI_CORE_TELEMETRY_PROTOCOL', 'HAI_CORE_TELEMETRY_SAMPLERATIO', 'HAI_CORE_TRACING'])
    vi.stubEnv(name, undefined)
  vi.stubEnv('OTEL_EXPORTER_OTLP_PROTOCOL', 'http/json')
  vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_PROTOCOL', 'http/json')
  vi.stubEnv('OTEL_TRACES_SAMPLER_ARG', '1')
  vi.stubEnv('HAI_DB_DATABASE', '":memory:"')
  vi.stubEnv('HAI_STORAGE_ROOT', storageRoot)
  vi.stubEnv('HAI_ADMIN_DEFAULT_PASSWORD', 'Tracing-test-Admin123!')
  vi.stubEnv('HAI_SPACEGATE_ADMINAK', 'test-admin-ak')
  vi.stubEnv('HAI_SPACEGATE_ADMINSK', 'test-admin-sk')
  receiver = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      exports.push({ path: request.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString()) as unknown })
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    })
  })
  collectorUrl = await listen(receiver)
  upstream = createServer((request, response) => {
    const headers = new Headers()
    for (const [name, value] of Object.entries(request.headers)) {
      if (typeof value === 'string')
        headers.set(name, value)
    }
    requests.push({ path: request.url ?? '', headers })
    if (request.url === '/auth/login')
      response.writeHead(200, { 'set-cookie': 'jwt=test-upstream-token; HttpOnly; Path=/' }).end()
    else
      response.writeHead(200, { 'content-type': 'application/json', 'x-server-version': '1' }).end('["gateway"]')
  })
  vi.stubEnv('HAI_SPACEGATE_ADMINBASEURL', await listen(upstream))
})

afterEach(async () => {
  transport?.destroy()
  transport = undefined
  await closeModules()
  await Promise.all([close(receiver), close(upstream)])
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(storageRoot, { recursive: true, force: true })
})

async function requestProbe(tracing?: HttpTracingConfig): Promise<void> {
  core.init({ configDir: './config', logging: { level: 'error' } })
  await initializeModules()
  const key = crypto.asymmetric.generateKeyPair()
  if (!key.success)
    throw new Error(key.error.message)
  vi.stubEnv('HAI_CRYPTO_TRANSPORT_SERVERKEYRING', JSON.stringify({ activeKeyId: 'test', keys: { test: key.data } }))
  const app = createServerApp({ plugins: [plugin], tracing })
  transport = crypto.transport.createClient({
    keyExchangeUrl: 'http://localhost/api/v1/_hai/key-exchange',
    fetch: async (input, init) => app.fetch(new Request(input, init)),
  })
  const response = await transport.encryptedFetch('http://localhost/api/v1/trace-probe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'traceparent': TRACEPARENT, 'x-correlation-id': 'correlation-1', 'x-region': 'east', 'x-request-id': 'request-1' },
    body: '{}',
  })
  expect(await response.json()).toMatchObject({ success: true, data: { requestId: 'request-1', traceId: TRACE_ID } })
  expect(response.headers.get('x-trace-id')).toBe(TRACE_ID)
  expect(response.headers.get('x-correlation-id')).toBe('correlation-1')
  expect(requests.map(request => request.path)).toEqual(['/auth/login', '/config/names'])
  for (const request of requests) {
    expect(request.headers.get('traceparent')).toMatch(new RegExp(`^00-${TRACE_ID}-[a-f0-9]{16}-01$`))
    expect(request.headers.get('traceparent')).not.toBe(TRACEPARENT)
    expect(request.headers.get('x-correlation-id')).toBe('correlation-1')
    expect(request.headers.get('x-region')).toBe('east')
  }
}

it.each([false, true])('keeps native telemetry disabled while propagating traces with endpoint configured: %s', async (hasEndpoint) => {
  if (hasEndpoint)
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', collectorUrl)
  vi.stubEnv('HAI_CORE_TRACING', JSON.stringify(rules))
  const init = vi.spyOn(core.telemetry, 'init')
  await requestProbe()
  expect(init).toHaveBeenCalledExactlyOnceWith()
  await closeModules()
  expect(exports).toEqual([])
})

it('honors the native SDK disable switch even when telemetry is enabled while retaining trace propagation', async () => {
  vi.stubEnv('HAI_CORE_TELEMETRY_ENABLED', 'true')
  vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', collectorUrl)
  vi.stubEnv('OTEL_SDK_DISABLED', 'true')
  const init = vi.spyOn(core.telemetry, 'init')
  await requestProbe(rules)
  expect(init).toHaveBeenCalledExactlyOnceWith()
  await closeModules()
  expect(exports).toEqual([])
})

it.each(['base', 'signal', 'configured'] as const)('exports continued server and active upstream child spans using a %s endpoint and explicit tracing override', async (mode) => {
  vi.stubEnv('HAI_CORE_TELEMETRY_ENABLED', 'true')
  if (mode === 'base')
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', collectorUrl)
  else if (mode === 'signal')
    vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', `${collectorUrl}/v1/traces`)
  else
    vi.stubEnv('HAI_CORE_TELEMETRY', JSON.stringify({ enabled: true, endpoint: `${collectorUrl}/v1/traces` }))
  vi.stubEnv('OTEL_SERVICE_NAME', 'spacegate-admin-test')
  vi.stubEnv('HAI_CORE_TRACING', JSON.stringify({ traceHeader: 'X-Other-Correlation' }))
  const init = vi.spyOn(core.telemetry, 'init')
  await requestProbe(rules)
  expect(init).toHaveBeenCalledExactlyOnceWith()
  await closeModules()
  expect(exports.length).toBeGreaterThan(0)
  const resources = exports.flatMap((entry) => {
    expect(entry.path).toBe('/v1/traces')
    return ExportSchema.parse(entry.body).resourceSpans
  })
  expect(resources[0]?.resource.attributes).toContainEqual({ key: 'service.name', value: { stringValue: 'spacegate-admin-test' } })
  const spans = resources.flatMap(resource => resource.scopeSpans.flatMap(scope => scope.spans)).filter(span => span.traceId === TRACE_ID)
  const server = spans.find(span => span.kind === 2)
  expect(server).toMatchObject({ parentSpanId: PARENT_ID })
  expect(server?.attributes).toContainEqual({ key: 'deployment.region', value: { stringValue: 'east' } })
  const children = spans.filter(span => span.name === 'spacegate.upstream')
  expect(children).toHaveLength(2)
  for (const [index, span] of children.entries()) {
    expect(span).toMatchObject({ kind: 3, parentSpanId: server?.spanId })
    expect(requests[index]?.headers.get('traceparent')).toBe(`00-${TRACE_ID}-${span.spanId}-01`)
  }
  expect(JSON.stringify(exports)).not.toMatch(/test-admin-ak|test-admin-sk|test-upstream-token|authorization|cookie/i)
})
