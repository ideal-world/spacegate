import type { TokenStorage } from '@h-ai/api-client'
import type { TransportClient } from '@h-ai/crypto'
import type { AppInfoOutputData } from 'spacegate-admin-contract'
import { apiClient, HaiApiClientError } from '@h-ai/api-client'
import { err } from '@h-ai/core'
import { crypto, TRANSPORT_PROTOCOL } from '@h-ai/crypto'
import { spacegateAdminContract } from 'spacegate-admin-contract'

export type AppInfo = AppInfoOutputData
export const managementApi = apiClient.create(spacegateAdminContract)

const DEFAULT_API_ORIGIN = 'http://127.0.0.1:3000'
/** 主动换钥周期（45 分钟），早于旧服务端 3600 秒默认 TTL，降低命中过期窗口概率。 */
const DEFAULT_TRANSPORT_REKEY_MS = 45 * 60 * 1000

export interface ManagementApiOptions {
  fetchFn?: typeof fetch
  baseUrl?: string
  clientName?: string
  tokenStorage?: TokenStorage
  headers?: Record<string, string>
  requireApiBase?: boolean
  onSessionExpired?: () => void
  /** 可选主动换钥间隔（毫秒）；主要用于测试或覆盖默认 45 分钟周期。 */
  transportRekeyMs?: number
  /** 可选双时钟注入（测试用）。 */
  now?: () => number
  monotonicNow?: () => number
}

/** 将外部 AbortSignal 链接到本次尝试专属控制器，并返回清理函数避免监听器泄漏。 */
function linkAbortSignal(signal: AbortSignal | null | undefined): { controller: AbortController, cleanup: () => void } {
  const controller = new AbortController()
  if (!signal)
    return { controller, cleanup: () => {} }
  if (signal.aborted) {
    controller.abort(signal.reason)
    return { controller, cleanup: () => {} }
  }
  const onAbort = () => controller.abort(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  return {
    controller,
    cleanup: () => signal.removeEventListener('abort', onAbort),
  }
}

/** 中断当前等待者；共享握手继续服务其他请求，监听器在结束时移除。 */
async function waitForRekey(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  let onAbort: () => void = () => {}
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted)
          onAbort()
      }),
    ])
  }
  finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * 包装 `@h-ai/crypto` 的 `transport.createClient`：
 * 1. 使用墙钟 + 单调时钟在到期前主动重协商（防系统休眠与时钟回拨）；
 * 2. 遇到服务端传输层短路返回的明文 400（无 `X-Encrypted: true`）时，
 *    通过单飞锁自动重协商一次并安全重试原请求（请求未进入业务层）。
 */
function createAutoRekeyCrypto(options: ManagementApiOptions): typeof crypto {
  const defaultRekeyMs = options.transportRekeyMs ?? DEFAULT_TRANSPORT_REKEY_MS
  const wallNow = options.now ?? (() => Date.now())
  const monoNow = options.monotonicNow ?? (() => performance.now())

  return new Proxy(crypto, {
    get(target, prop, receiver) {
      if (prop !== 'transport')
        return Reflect.get(target, prop, receiver)
      const transport = target.transport
      return {
        ...transport,
        createClient(clientOptions: Parameters<typeof transport.createClient>[0]): TransportClient {
          const baseFetch = clientOptions.fetch ?? globalThis.fetch.bind(globalThis)
          const keyExchangeUrl = clientOptions.keyExchangeUrl
          const expiredSignals = new WeakSet<AbortSignal>()
          let generation = 0
          let destroyed = false
          let exchangedWallAt = 0
          let exchangedMonoAt = 0
          let effectiveRekeyMs = defaultRekeyMs
          let rekeyPromise: Promise<void> | null = null
          const lifecycle = new AbortController()

          const probeFetch: typeof fetch = async (input, init) => {
            const response = await baseFetch(input, init)
            const targetUrl = typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url
            if (targetUrl === keyExchangeUrl && response.ok) {
              exchangedWallAt = wallNow()
              exchangedMonoAt = monoNow()
              try {
                const body = await response.clone().json() as { clientKeyTtlSeconds?: unknown }
                if (typeof body.clientKeyTtlSeconds === 'number' && Number.isSafeInteger(body.clientKeyTtlSeconds) && body.clientKeyTtlSeconds > 0) {
                  const ttlMs = body.clientKeyTtlSeconds * 1000
                  const serverUsableMs = Math.max(1_000, ttlMs - Math.min(ttlMs / 10, 30_000))
                  effectiveRekeyMs = Math.min(defaultRekeyMs, serverUsableMs)
                }
              }
              catch {
                // 保持默认主动换钥间隔；握手响应本身仍由底层 client 校验。
              }
            }
            else if (
              targetUrl !== keyExchangeUrl
              && response.status === 400
              && response.headers.get(TRANSPORT_PROTOCOL.ENCRYPTED_HEADER) !== TRANSPORT_PROTOCOL.ENCRYPTED_HEADER_VALUE
            ) {
              const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
              if (signal)
                expiredSignals.add(signal)
            }
            return response
          }

          let inner = transport.createClient({ ...clientOptions, fetch: probeFetch })
          const clients = new Map<TransportClient, number>([[inner, 0]])

          function retire(client: TransportClient): void {
            if (client !== inner && clients.get(client) === 0) {
              client.destroy()
              clients.delete(client)
            }
          }

          /** 每次尝试固定使用同一代密钥，直到响应完成解密后才允许回收。 */
          async function fetchWithClient(request: Request, signal: AbortSignal): Promise<Response> {
            signal.throwIfAborted()
            const client = inner
            clients.set(client, (clients.get(client) ?? 0) + 1)
            try {
              return await client.encryptedFetch(request, { signal })
            }
            finally {
              if (clients.has(client)) {
                clients.set(client, (clients.get(client) ?? 1) - 1)
                retire(client)
              }
            }
          }

          function isStale(): boolean {
            if (exchangedWallAt <= 0)
              return false
            return wallNow() - exchangedWallAt >= effectiveRekeyMs
              || monoNow() - exchangedMonoAt >= effectiveRekeyMs
          }

          async function rekey(staleGeneration: number): Promise<void> {
            if (destroyed)
              throw new Error('Transport client has been destroyed')
            if (generation !== staleGeneration && inner.ready() && !isStale())
              return
            if (!rekeyPromise) {
              const targetGeneration = generation + 1
              rekeyPromise = (async () => {
                const previous = inner
                exchangedWallAt = 0
                exchangedMonoAt = 0
                effectiveRekeyMs = defaultRekeyMs
                generation = targetGeneration
                const next = transport.createClient({ ...clientOptions, fetch: probeFetch })
                inner = next
                clients.set(next, 0)
                retire(previous)
                const result = await next.init()
                if (destroyed) {
                  next.destroy()
                  throw new Error('Transport client has been destroyed')
                }
                if (!result.success)
                  throw new Error(result.error.message)
              })().finally(() => {
                rekeyPromise = null
              })
            }
            await rekeyPromise
          }

          const encryptedFetch: typeof fetch = async (input, init) => {
            if (destroyed)
              throw new Error('Transport client has been destroyed')
            const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
            const signal = callerSignal ? AbortSignal.any([callerSignal, lifecycle.signal]) : lifecycle.signal
            signal.throwIfAborted()

            if (rekeyPromise || isStale())
              await waitForRekey(rekeyPromise ?? rekey(generation), signal)
            signal.throwIfAborted()

            // 提前构造并 clone Request，确保首次尝试消费 body 后仍可无损重试一次。
            const baseRequest = new Request(input, init)
            const retryRequest = baseRequest.clone()
            const attemptGeneration = generation

            const firstAttempt = linkAbortSignal(signal)
            const firstRequest = new Request(baseRequest, { signal: firstAttempt.controller.signal })
            try {
              return await fetchWithClient(firstRequest, firstAttempt.controller.signal)
            }
            catch (error) {
              if (
                destroyed
                || signal.aborted
                || (!expiredSignals.has(firstAttempt.controller.signal) && !expiredSignals.has(firstRequest.signal))
              ) {
                throw error
              }
              await waitForRekey(rekey(attemptGeneration), signal)
              signal.throwIfAborted()
              const secondAttempt = linkAbortSignal(signal)
              try {
                return await fetchWithClient(
                  new Request(retryRequest, { signal: secondAttempt.controller.signal }),
                  secondAttempt.controller.signal,
                )
              }
              finally {
                secondAttempt.cleanup()
              }
            }
            finally {
              firstAttempt.cleanup()
            }
          }

          return {
            init: () => inner.init(),
            encryptedFetch,
            ready: () => !destroyed && inner.ready() && !isStale(),
            destroy() {
              destroyed = true
              lifecycle.abort(new Error('Transport client has been destroyed'))
              generation++
              exchangedWallAt = 0
              exchangedMonoAt = 0
              for (const client of clients.keys())
                client.destroy()
              clients.clear()
            },
          }
        },
      }
    },
  })
}

/** 所有业务请求由 api-client 统一完成 Token 注入、刷新和双向加密。 */
export async function initializeManagementApi(options: ManagementApiOptions = {}) {
  if (options.requireApiBase && !options.baseUrl && !resolveRuntimeApiOrigin() && !import.meta.env.PUBLIC_API_BASE)
    return err(HaiApiClientError.CONFIG_ERROR, 'Native applications require a configured API origin')
  if (managementApi.isInitialized)
    await managementApi.close()
  if (!crypto.isInitialized) {
    const result = await crypto.init()
    if (!result.success)
      return result
  }

  return managementApi.init({
    baseUrl: normalizeApiBaseUrl(options.baseUrl ?? resolveDefaultApiOrigin()),
    clientName: options.clientName ?? 'spacegate-admin-shared',
    fetch: createCredentialedFetch(options.fetchFn),
    headers: options.headers,
    auth: { storage: options.tokenStorage, onRefreshFailed: options.onSessionExpired },
    transport: { crypto: createAutoRekeyCrypto(options) },
  })
}

/** 头像仅允许服务端约定资源路径，并统一指向当前可信 API origin。 */
export function resolveAvatarUrl(value: string | undefined): string | undefined {
  if (!value)
    return undefined
  try {
    const origin = managementApi.config?.baseUrl ?? normalizeApiBaseUrl(resolveDefaultApiOrigin())
    const parsed = new URL(value, origin)
    const prefix = `${new URL(origin).pathname.replace(/\/+$/, '')}/assets/avatars/`
    if (!parsed.pathname.startsWith(prefix) || !/^[\w-]+\/[\w-]+\.(?:png|jpg|webp)$/.test(parsed.pathname.slice(prefix.length)))
      return undefined
    return new URL(parsed.pathname, origin).toString()
  }
  catch {
    return undefined
  }
}

function resolveDefaultApiOrigin(): string {
  return resolveRuntimeApiOrigin()
    || import.meta.env.PUBLIC_API_BASE
    || (typeof globalThis.location === 'undefined' ? DEFAULT_API_ORIGIN : globalThis.location.origin)
}

/** 跨端浏览器请求携带服务端管理的 httpOnly refresh Cookie。 */
function createCredentialedFetch(fetchFn: typeof fetch = globalThis.fetch.bind(globalThis)): typeof fetch {
  return (input, init) => {
    const request = new Request(input, init)
    return fetchFn(new Request(request, { credentials: 'include' }))
  }
}

function resolveRuntimeApiOrigin(): string | undefined {
  const runtimeConfig = (globalThis as typeof globalThis & {
    __HAI_PUBLIC_CONFIG__?: { apiBase?: string }
  }).__HAI_PUBLIC_CONFIG__
  return runtimeConfig?.apiBase
}

function normalizeApiBaseUrl(value: string): string {
  const url = new URL(value.trim())
  if (url.pathname === '/')
    url.pathname = '/api/v1'
  return url.toString().replace(/\/+$/, '')
}

/** 标准 IAM 表单动作，平台安全 TokenStorage 由原有初始化配置决定。 */
export const managementAuthActions = apiClient.createAuthActions(managementApi)
