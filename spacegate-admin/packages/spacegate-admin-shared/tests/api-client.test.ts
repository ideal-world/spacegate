import type { TransportKeyStore } from '@h-ai/crypto'
import { HaiApiClientError } from '@h-ai/api-client'
import { crypto } from '@h-ai/crypto'
import { spacegateAdminContract } from 'spacegate-admin-contract'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { callPluginApi, closeManagementApi, createPluginApiClient, initializeManagementApi, managementApi, resolveAvatarUrl } from '../src/lib/api/api-client.js'

const examplePluginContract = { example: { info: spacegateAdminContract.app.info, nested: { echo: spacegateAdminContract.app.echo } } }

const runtimeInfo = {
  name: 'Configured workspace',
  version: '9.8.7',
  env: 'test',
  defaultLocale: 'zh-CN',
  supportedLocales: ['zh-CN', 'en-US'],
  startedAt: '2026-01-01T00:00:00.000Z',
  frontends: ['web'],
}

/** 控制并发请求的交错次序，不依赖机器执行速度。 */
function createGate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

/** 测试用内存传输密钥存储，替代 1.0.0-rc.1 移除的 createInMemoryKeyStore 顶层导出。 */
function createTestKeyStore(): TransportKeyStore {
  const keys = new Map<string, string>()
  const used = new Set<string>()
  let seq = 0
  return {
    stateScope: 'local',
    async register(publicKey) {
      const id = `test-client-${++seq}`
      keys.set(id, publicKey)
      return id
    },
    async get(clientId) {
      return keys.get(clientId)
    },
    async claimRequest(clientId, requestId) {
      const key = `${clientId}:${requestId}`
      if (used.has(key))
        return false
      used.add(key)
      return true
    },
    async delete(clientId) {
      keys.delete(clientId)
    },
  }
}

/** 使用真实 crypto 公共入口模拟对端，覆盖握手及双向加解密。 */
function createServerFetch() {
  const key = crypto.asymmetric.generateKeyPair()
  if (!key.success)
    throw new Error(key.error.message)
  const keyStore = createTestKeyStore()
  const created = crypto.transport.createServer({ serverKeyRing: { activeKeyId: 'test-v1', keys: { 'test-v1': key.data } }, keyStore })
  if (!created.success)
    throw new Error(created.error.message)
  const server = created.data
  const requests: Request[] = []
  const messages: string[] = []
  const clientIds: string[] = []
  let keyExchanges = 0
  let businessEchoCalls = 0
  let nextEchoEncrypted400 = false
  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    requests.push(request.clone())
    const url = new URL(request.url)
    if (url.pathname.endsWith('/_hai/key-exchange')) {
      keyExchanges++
      const body = await request.json() as { clientPublicKey: string }
      const clientId = await server.registerClientKey(body.clientPublicKey)
      clientIds.push(clientId)
      return Response.json({
        serverKeyId: server.getServerKeyId(),
        serverPublicKey: server.getServerPublicKey(),
        clientId,
        maxPlaintextBytes: server.bodyLimits.plaintextBytes,
      })
    }
    const clientId = request.headers.get(crypto.transport.protocol.CLIENT_ID_HEADER)
    if (!clientId)
      return Response.json({ error: 'Missing X-Client-Id' }, { status: 400 })
    const verified = await crypto.transport.authenticateRequest(server, request)
    if (!verified.success)
      return Response.json({ error: 'Failed to decrypt request' }, { status: 400 })
    let data: unknown = runtimeInfo
    let status = 200
    let bodyPayload: unknown
    if (url.pathname.endsWith('/app/echo')) {
      expect(request.headers.get(crypto.transport.protocol.ENCRYPTED_HEADER)).toBe(crypto.transport.protocol.ENCRYPTED_HEADER_VALUE)
      businessEchoCalls++
      if (nextEchoEncrypted400) {
        nextEchoEncrypted400 = false
        status = 400
        bodyPayload = { success: false, error: { code: 'hai:common:001', message: 'Validation failed', httpStatus: 400 } }
      }
      else {
        const payload = JSON.parse(verified.data.plaintext) as { message: string }
        messages.push(payload.message)
        data = { message: payload.message, echoedAt: '2026-01-01T00:00:00.000Z', requestId: 'test-request' }
      }
    }
    const response = await server.encryptResponse(verified.data.context, JSON.stringify(bodyPayload ?? { success: true, data }), status)
    if (!response.success)
      throw new Error(response.error.message)
    return Response.json(response.data, { status, headers: { [crypto.transport.protocol.ENCRYPTED_HEADER]: crypto.transport.protocol.ENCRYPTED_HEADER_VALUE } })
  }
  return {
    fetchFn,
    requests,
    messages,
    clientIds,
    get keyExchanges() { return keyExchanges },
    get businessEchoCalls() { return businessEchoCalls },
    expireClientKeys: async () => {
      for (const id of clientIds)
        await keyStore.delete(id)
    },
    failNextEchoWithEncrypted400: () => {
      nextEchoEncrypted400 = true
    },
  }
}

describe('shared API transport', () => {
  beforeAll(async () => {
    expect((await crypto.init()).success).toBe(true)
  })
  afterEach(() => managementApi.close())
  afterAll(async () => {
    await managementApi.close()
    await crypto.close()
  })

  it('decrypts configured core metadata and includes refresh cookies', async () => {
    const server = createServerFetch()
    expect((await initializeManagementApi({ fetchFn: server.fetchFn, baseUrl: 'https://api.example.com', clientName: 'configured-client' })).success).toBe(true)
    const info = await managementApi.app.info()
    expect(info.success).toBe(true)
    if (info.success)
      expect(info.data).toEqual(runtimeInfo)
    expect(server.requests.every(request => request.credentials === 'include')).toBe(true)
    expect(server.requests.at(-1)?.headers.get('x-request-client')).toBe('configured-client')
  })

  it('creates an example plugin client view over the same transport session', async () => {
    const server = createServerFetch()
    expect((await initializeManagementApi({ fetchFn: server.fetchFn, baseUrl: 'https://api.example.com/api/v1', contractExtensions: [examplePluginContract] })).success).toBe(true)
    try {
      const client = createPluginApiClient(examplePluginContract)
      const result = await client.example.info()
      expect(result.success).toBe(true)
      if (result.success)
        expect(result.data).toEqual(runtimeInfo)
      const echoed = await callPluginApi(examplePluginContract, api => api.example.nested.echo({ message: 'typed' }))
      expect(echoed.success && echoed.data.message).toBe('typed')
      expect(() => createPluginApiClient({ example: { bad: spacegateAdminContract.app.info } })).toThrow(/example/)
      expect(server.keyExchanges).toBe(1)
    }
    finally {
      await managementApi.close()
    }
  })

  it('shares one client across simultaneous owners and ignores duplicate releases', async () => {
    const server = createServerFetch()
    const first = Symbol('first')
    const second = Symbol('second')
    using createTransport = vi.spyOn(crypto.transport, 'createClient')
    const options = { fetchFn: server.fetchFn, baseUrl: 'https://api.example.com', contractExtensions: [examplePluginContract] }
    const starts = await Promise.all([initializeManagementApi(options, first), initializeManagementApi(options, second)])
    expect(starts.every(result => result.success)).toBe(true)
    expect(createTransport).toHaveBeenCalledTimes(1)
    const client = createPluginApiClient(examplePluginContract)
    expect((await client.example.info()).success).toBe(true)
    expect((await initializeManagementApi({ ...options }, second)).success).toBe(true)
    await closeManagementApi(first)
    await closeManagementApi(first)
    expect((await client.example.info()).success).toBe(true)
    expect((await managementApi.app.info()).success).toBe(true)
    expect(server.keyExchanges).toBe(1)
    await closeManagementApi(second)
    expect(managementApi.isInitialized).toBe(false)
    await expect(callPluginApi(examplePluginContract, api => api.example.info())).rejects.toThrow(/not initialized/)
  })

  it('does not replace an owned client with conflicting credentials or an API origin', async () => {
    const server = createServerFetch()
    const options = { fetchFn: server.fetchFn, baseUrl: 'https://api.example.com' }
    const owner = Symbol('owner')
    expect((await initializeManagementApi(options, owner)).success).toBe(true)
    const result = await initializeManagementApi({ ...options, baseUrl: 'https://other.example.com' }, Symbol('other'))
    expect(result.success).toBe(false)
    expect((await managementApi.app.info()).success).toBe(true)
    expect(server.requests.every(request => new URL(request.url).origin === options.baseUrl)).toBe(true)
    await closeManagementApi(owner)
    expect(managementApi.isInitialized).toBe(false)
  })

  it('cannot restore an abandoned client after a new generation starts', async () => {
    const owner = Symbol('abandoned')
    const nextOwner = Symbol('next')
    const first = createServerFetch()
    const second = createServerFetch()
    const initial = initializeManagementApi({ fetchFn: first.fetchFn }, owner)
    const closing = closeManagementApi(owner)
    const next = initializeManagementApi({ fetchFn: second.fetchFn }, nextOwner)
    await Promise.all([initial, closing])
    expect((await next).success).toBe(true)
    expect((await managementApi.app.info()).success).toBe(true)
    expect(first.keyExchanges).toBe(0)
    expect(second.keyExchanges).toBe(1)
  })

  it.each([false, true])('uses the injected API origin when native configuration is required: %s', async (requireApiBase) => {
    Object.assign(globalThis, { __HAI_PUBLIC_CONFIG__: { apiBase: 'https://runtime.example.com' } })
    const server = createServerFetch()
    try {
      expect((await initializeManagementApi({ fetchFn: server.fetchFn, requireApiBase })).success).toBe(true)
      expect((await managementApi.app.info()).success).toBe(true)
      expect(server.requests.every(request => request.url.startsWith('https://runtime.example.com/api/v1/'))).toBe(true)
    }
    finally {
      Reflect.deleteProperty(globalThis, '__HAI_PUBLIC_CONFIG__')
    }
  })

  it('encrypts business input and preserves the native token transport header', async () => {
    const server = createServerFetch()
    const init = await initializeManagementApi({ fetchFn: server.fetchFn, baseUrl: 'https://api.example.com/api/v1', headers: { 'X-HAI-Token-Transport': 'body' } })
    expect(init.success).toBe(true)
    try {
      const result = await managementApi.app.echo({ message: 'private message' })
      expect(result.success).toBe(true)
      if (result.success)
        expect(result.data.message).toBe('private message')
      expect(server.messages).toEqual(['private message'])
      expect(server.requests.at(-1)?.headers.get('X-HAI-Token-Transport')).toBe('body')
    }
    finally {
      await managementApi.close()
    }
  })

  it('resolves avatars only under the configured API origin', async () => {
    const server = createServerFetch()
    expect((await initializeManagementApi({ fetchFn: server.fetchFn, baseUrl: 'https://trusted.example.com/api/v1' })).success).toBe(true)
    try {
      const path = '/api/v1/assets/avatars/user-id/asset-id.png'
      expect(resolveAvatarUrl(path)).toBe(`https://trusted.example.com${path}`)
      expect(resolveAvatarUrl(`https://host-injection.example.com${path}`)).toBe(`https://trusted.example.com${path}`)
      expect(resolveAvatarUrl('https://host-injection.example.com/pixel.png')).toBeUndefined()
      expect(resolveAvatarUrl('/api/v1/assets/avatars/../secrets.txt')).toBeUndefined()
      expect(resolveAvatarUrl('data:image/svg+xml,<svg/>')).toBeUndefined()
    }
    finally {
      await managementApi.close()
    }
  })

  it('requires an explicit API origin for a native build', async () => {
    vi.stubEnv('PUBLIC_API_BASE', '')
    try {
      const result = await initializeManagementApi({ requireApiBase: true })
      expect(result.success).toBe(false)
      if (!result.success)
        expect(result.error.code).toBe(HaiApiClientError.CONFIG_ERROR.code)
    }
    finally {
      vi.unstubAllEnvs()
    }
  })

  it('preserves a configured API prefix for transport and avatars', async () => {
    const server = createServerFetch()
    expect((await initializeManagementApi({ fetchFn: server.fetchFn, baseUrl: 'https://trusted.example.com/custom-api/' })).success).toBe(true)
    try {
      expect((await managementApi.app.info()).success).toBe(true)
      expect(server.requests.every(request => request.url.startsWith('https://trusted.example.com/custom-api/'))).toBe(true)
      const avatar = '/custom-api/assets/avatars/user-id/asset-id.png'
      expect(resolveAvatarUrl(avatar)).toBe(`https://trusted.example.com${avatar}`)
      expect(resolveAvatarUrl('/api/v1/assets/avatars/user-id/asset-id.png')).toBeUndefined()
    }
    finally {
      await managementApi.close()
    }
  })

  it('re-exchanges transport keys and retries once when the server drops an expired clientId', async () => {
    const server = createServerFetch()
    expect((await initializeManagementApi({ fetchFn: server.fetchFn, baseUrl: 'https://api.example.com/api/v1' })).success).toBe(true)
    try {
      expect((await managementApi.app.info()).success).toBe(true)
      expect(server.keyExchanges).toBe(1)

      // 模拟服务端 3600s 过期或缓存清空：旧 clientId 失效后返回明文 400。
      await server.expireClientKeys()
      const [first, second] = await Promise.all([
        managementApi.app.echo({ message: 'after-expiry-1' }),
        managementApi.app.echo({ message: 'after-expiry-2' }),
      ])
      expect(first.success).toBe(true)
      expect(second.success).toBe(true)
      // 并发请求应共享一次重新握手，并各自携带原正文重试成功。
      expect(server.keyExchanges).toBe(2)
      expect(server.messages.sort()).toEqual(['after-expiry-1', 'after-expiry-2'])
    }
    finally {
      await managementApi.close()
    }
  })

  it('does not re-exchange or retry on encrypted business 400 responses', async () => {
    const server = createServerFetch()
    expect((await initializeManagementApi({ fetchFn: server.fetchFn, baseUrl: 'https://api.example.com/api/v1' })).success).toBe(true)
    try {
      expect((await managementApi.app.info()).success).toBe(true)
      expect(server.keyExchanges).toBe(1)

      server.failNextEchoWithEncrypted400()
      const result = await managementApi.app.echo({ message: 'invalid' })
      expect(result.success).toBe(false)
      if (!result.success)
        expect(result.error.httpStatus).toBe(400)
      expect(server.keyExchanges).toBe(1)
      expect(server.businessEchoCalls).toBe(1)
    }
    finally {
      await managementApi.close()
    }
  })

  it.each([400, 500, 200])('bounds recovery for plaintext HTTP %s responses', async (status) => {
    const server = createServerFetch()
    let attempts = 0
    const fetchFn: typeof fetch = async (input, init) => {
      const request = new Request(input, init)
      if (request.url.endsWith('/app/echo')) {
        attempts++
        return Response.json({ error: 'Transport rejected' }, { status })
      }
      return server.fetchFn(request)
    }
    expect((await initializeManagementApi({ fetchFn, baseUrl: 'https://api.example.com/api/v1' })).success).toBe(true)
    try {
      expect((await managementApi.app.info()).success).toBe(true)
      expect((await managementApi.app.echo({ message: 'no unbounded retry' })).success).toBe(false)
      expect(attempts).toBe(status === 400 ? 2 : 1)
      expect(server.keyExchanges).toBe(status === 400 ? 2 : 1)
      expect(server.businessEchoCalls).toBe(0)
    }
    finally {
      await managementApi.close()
    }
  })

  it('preserves in-flight response decryption while another request rekeys', async () => {
    const server = createServerFetch()
    const responseReady = createGate()
    const releaseResponse = createGate()
    let wall = 1_700_000_000_000
    const fetchFn: typeof fetch = async (input, init) => {
      const request = new Request(input, init)
      const response = await server.fetchFn(request)
      if (request.url.endsWith('/app/echo')) {
        responseReady.release()
        await releaseResponse.promise
      }
      return response
    }
    expect((await initializeManagementApi({ fetchFn, baseUrl: 'https://api.example.com/api/v1', transportRekeyMs: 60_000, now: () => wall })).success).toBe(true)
    try {
      expect((await managementApi.app.info()).success).toBe(true)
      const slow = managementApi.app.echo({ message: 'in-flight write' })
      await responseReady.promise
      wall += 61_000
      expect((await managementApi.app.info()).success).toBe(true)
      releaseResponse.release()
      expect((await slow).success).toBe(true)
      expect(server.messages).toEqual(['in-flight write'])
      expect(server.businessEchoCalls).toBe(1)
      expect(server.keyExchanges).toBe(2)
    }
    finally {
      releaseResponse.release()
      await managementApi.close()
    }
  })

  it('cancels a request waiting for rekey without cancelling the shared handshake', async () => {
    const server = createServerFetch()
    const handshakeStarted = createGate()
    const releaseHandshake = createGate()
    let settled = false
    let wall = 1_700_000_000_000
    const fetchFn: typeof fetch = async (input, init) => {
      const request = new Request(input, init)
      if (request.url.endsWith('/_hai/key-exchange') && server.keyExchanges === 1) {
        handshakeStarted.release()
        await releaseHandshake.promise
      }
      return server.fetchFn(request)
    }
    expect((await initializeManagementApi({ fetchFn, baseUrl: 'https://api.example.com/api/v1', transportRekeyMs: 60_000, now: () => wall })).success).toBe(true)
    try {
      expect((await managementApi.app.info()).success).toBe(true)
      wall += 61_000
      const controller = new AbortController()
      const pending = managementApi.app.echo({ message: 'cancelled' }, { signal: controller.signal })
      void pending.then(() => {
        settled = true
      })
      await handshakeStarted.promise
      controller.abort()
      // 有界等待仅用于证明取消发生于握手释放之前；握手由 gate 精确控制。
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 1_000 })
      releaseHandshake.release()
      expect((await pending).success).toBe(false)
      expect((await managementApi.app.info()).success).toBe(true)
      expect(server.keyExchanges).toBe(2)
      expect(server.businessEchoCalls).toBe(0)
    }
    finally {
      releaseHandshake.release()
      await managementApi.close()
    }
  })

  it('does not send a pending business request after closing during rekey', async () => {
    const server = createServerFetch()
    const handshakeStarted = createGate()
    const releaseHandshake = createGate()
    let wall = 1_700_000_000_000
    const fetchFn: typeof fetch = async (input, init) => {
      const request = new Request(input, init)
      if (request.url.endsWith('/_hai/key-exchange') && server.keyExchanges === 1) {
        handshakeStarted.release()
        await releaseHandshake.promise
      }
      return server.fetchFn(request)
    }
    expect((await initializeManagementApi({ fetchFn, baseUrl: 'https://api.example.com/api/v1', transportRekeyMs: 60_000, now: () => wall })).success).toBe(true)
    try {
      expect((await managementApi.app.info()).success).toBe(true)
      wall += 61_000
      const pending = managementApi.app.echo({ message: 'closed' })
      await handshakeStarted.promise
      await managementApi.close()
      releaseHandshake.release()
      expect((await pending).success).toBe(false)
      expect(server.businessEchoCalls).toBe(0)
    }
    finally {
      releaseHandshake.release()
      await managementApi.close()
    }
  })

  it('proactively re-exchanges before sending requests after wall-clock or monotonic expiry', async () => {
    const server = createServerFetch()
    let wall = 1_700_000_000_000
    let mono = 1_000
    expect((await initializeManagementApi({
      fetchFn: server.fetchFn,
      baseUrl: 'https://api.example.com/api/v1',
      transportRekeyMs: 60_000,
      now: () => wall,
      monotonicNow: () => mono,
    })).success).toBe(true)
    try {
      expect((await managementApi.app.info()).success).toBe(true)
      expect(server.keyExchanges).toBe(1)

      // 模拟电脑休眠导致墙钟跳变（单调时钟未走完）
      wall += 61_000
      expect((await managementApi.app.info()).success).toBe(true)
      expect(server.keyExchanges).toBe(2)

      // 模拟系统墙钟回拨，仅单调时钟超过换钥窗口
      wall -= 120_000
      mono += 61_000
      expect((await managementApi.app.info()).success).toBe(true)
      expect(server.keyExchanges).toBe(3)
    }
    finally {
      await managementApi.close()
    }
  })
})
