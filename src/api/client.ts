import type { ApiClientErrorKind, ApiClientErrorOptions, ApiResponseObject } from '../types/api.ts'
import { apiErrorsText, localizeApiErrorMessage, preloadApiErrorsLocale } from '../i18n/apiErrors.ts'
import { isRecord as isResponseObject } from '../utils/dataRecords.ts'
import { startDiagnosticRequest } from '../utils/localDiagnostics.ts'

export class ApiClientError extends Error {
  readonly kind: ApiClientErrorKind
  readonly status: number
  readonly code: string | undefined
  readonly detail: string | undefined
  readonly retryAfterSeconds: number | undefined
  readonly responseBody: ApiResponseObject | null

  constructor(message: string, options: ApiClientErrorOptions) {
    super(message)
    this.name = 'ApiClientError'
    this.kind = options.kind
    this.status = options.status ?? 0
    this.code = options.code
    this.detail = options.detail
    this.retryAfterSeconds = options.retryAfterSeconds
    this.responseBody = options.responseBody ?? null
  }
}

function stringField(value: ApiResponseObject, key: string): string | undefined {
  const field = value[key]
  return typeof field === 'string' && field.trim() ? field.trim() : undefined
}

function retryAfter(value: ApiResponseObject, response: Response): number | undefined {
  const bodyValue = value.retryAfterSeconds
  if (typeof bodyValue === 'number' && Number.isFinite(bodyValue) && bodyValue >= 0) return bodyValue

  const header = response.headers.get('retry-after')?.trim()
  if (!header) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds
  const date = Date.parse(header)
  if (!Number.isFinite(date)) return undefined
  return Math.max(0, Math.ceil((date - Date.now()) / 1000))
}

function invalidResponse(
  status: number,
  detail: string,
  responseBody: ApiResponseObject | null = null,
): ApiClientError {
  return new ApiClientError(apiErrorsText('invalidResponseDetail', { detail }), {
    kind: 'invalid-response',
    status,
    detail,
    responseBody,
  })
}

function httpFailure(response: Response, body: ApiResponseObject | null = null): ApiClientError {
  const fields = body ?? {}
  const code = stringField(fields, 'code')
  const detail = stringField(fields, 'detail')
  const rawError = stringField(fields, 'error')
  const fallback = response.ok
    ? apiErrorsText('requestFailedStatus')
    : apiErrorsText('httpStatusFailed', { status: response.status })
  const primary = rawError ? localizeApiErrorMessage(rawError, code) : fallback
  const hasDistinctDetail = Boolean(detail && detail !== rawError && detail !== primary)
  return new ApiClientError(
    hasDistinctDetail ? apiErrorsText('withDetail', { primary, detail: detail! }) : primary,
    {
      // An unstructured 4xx does not establish whether a write was admitted.
      kind: body || response.status >= 500 ? 'http' : 'invalid-response',
      status: response.status,
      code,
      detail,
      retryAfterSeconds: retryAfter(fields, response),
      responseBody: body,
    },
  )
}

export async function readResponse(response: Response, signal: AbortSignal): Promise<ApiResponseObject> {
  const invalidBody = async (detail: string) => {
    if (response.ok) return invalidResponse(response.status, detail)
    await preloadApiErrorsLocale()
    return httpFailure(response)
  }
  let text: string
  try {
    text = await response.text()
  } catch {
    signal.throwIfAborted()
    throw await invalidBody(apiErrorsText('bodyReadFailed'))
  }
  signal.throwIfAborted()
  if (!text.trim()) throw await invalidBody(apiErrorsText('bodyEmpty'))

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw await invalidBody(apiErrorsText('bodyInvalidJson'))
  }
  if (!isResponseObject(parsed)) throw await invalidBody(apiErrorsText('bodyTopLevelObject'))
  if (!response.ok || parsed.ok === false) {
    await preloadApiErrorsLocale()
    throw httpFailure(response, parsed)
  }
  return parsed
}

export const isApiSuccess = (value: ApiResponseObject): boolean => value.ok === true

function errorDetail(error: unknown): string | undefined {
  if (error instanceof Error && error.message) return error.message
  const detail = String(error ?? '').trim()
  return detail || undefined
}

/** 每个消费者在自己的传输结果上应用自己的响应契约（2026-09-10 复核 R2）。
 * 共享层只负责传输、解析与通用 HTTP 错误；首个消费者的专属校验不得代表其他消费者。 */
function applyResponseContract<T extends object>(
  value: ApiResponseObject,
  status: number,
  validate: ((value: ApiResponseObject) => boolean) | undefined,
): T {
  if (validate && !validate(value)) {
    throw invalidResponse(status, apiErrorsText('bodyContractMismatch'), value)
  }
  return value as T
}

export type { ApiResponseObject } from '../types/api.ts'

export type FetchImplementation = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface CatalogSliceResponse {
  text: string
  status?: number
}

export type CatalogSliceReader = (url: string, signal?: AbortSignal) => Promise<CatalogSliceResponse | null>

/** GET 内存策略独立于 HTTP cache。default 可复用，refresh 强制重读，bypass 跳过缓存。 */
type ApiCachePolicy = 'default' | 'refresh' | 'bypass'

interface ApiRequestOptions extends Omit<RequestInit, 'body' | 'signal'> {
  body?: unknown
  signal?: AbortSignal
  timeoutMs?: number
  validate?: (value: ApiResponseObject) => boolean
  /** 只有显式指定 TTL 的 GET 才缓存，写入成功即作废同 URL 缓存。 */
  cacheTtlMs?: number
  /** GET 只读消费。校验器和调用方共享深冻结的 JSON，需要修改时请保持默认值。 */
  readOnly?: boolean
  /** 内存缓存策略，见 ApiCachePolicy。非 GET 或带 body 的请求固定等价于 `bypass`。 */
  cachePolicy?: ApiCachePolicy
  /** Fetch Priority hint; progressive enhancement ignored by older browsers. */
  priority?: 'high' | 'low' | 'auto'
}

export interface ApiClient {
  request<T extends object>(url: string, options?: ApiRequestOptions): Promise<T>
}

const DEFAULT_TIMEOUT_MS = 30_000

/** Plain browser transport: preserve the supplied URL, CORS, streaming and abort
 * behavior, without adding gateway credentials. For application paths use
 * runtimeFetch (media) or apiClient (JSON) so the desktop authority can route them. */
export function browserFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return globalThis.fetch(input, init)
}

const GET_METHOD = 'GET'

// JSON.parse 的结果无环。首次只读消费时冻结，避免深层 JSON 递归溢出。
function sharedJson(root: ApiResponseObject): ApiResponseObject {
  if (Object.isFrozen(root)) return root
  const pending: object[] = [root]
  while (pending.length) {
    const node = pending.pop()!
    for (const child of Object.values(node)) {
      if (child !== null && typeof child === 'object') pending.push(child)
    }
    Object.freeze(node)
  }
  return root
}

/** 缓存和共享传输保留原始 JSON，各消费者独立校验。 */
interface TransportedResponse {
  /** 传输层解析结果：内存中唯一副本，只读共享或复制后交给消费者。 */
  value: ApiResponseObject
  status: number
}

interface CacheEntry extends TransportedResponse {
  expiresAt: number
}

function transportError(kind: 'aborted' | 'network', error?: unknown): ApiClientError {
  return new ApiClientError(kind === 'aborted' ? apiErrorsText('requestAborted') : apiErrorsText('networkFailed'), { kind, detail: errorDetail(error) })
}

function timeoutError(timeoutMs: number, error?: unknown): ApiClientError {
  return new ApiClientError(apiErrorsText('requestTimeoutSeconds', { seconds: Math.ceil(timeoutMs / 1000) }), { kind: 'timeout', detail: errorDetail(error) })
}

function createApiClient(fetchImplementation: FetchImplementation = browserFetch): ApiClient {
  const responseCache = new Map<string, CacheEntry>()
  interface InflightEntry {
    response: Promise<TransportedResponse>
    controller: AbortController
    generation: number
    consumers: number
    settled: boolean
    cancelled: boolean
  }
  const inflight = new Map<string, InflightEntry>()
  /** 仅在同 URL 的缓存读取仍有消费者时保留写入代际，最后消费者退出即清理。
   * 写前发起的 GET 属于旧代，不得回填缓存；写后发起的 GET 属于新代，不得搭乘旧代 inflight。 */
  const generations = new Map<string, number>()
  // Explicit refreshes supersede older reads even without a successful write.
  const readVersions = new Map<string, { version: number; pending: number }>()
  const generationOf = (url: string): number => generations.get(url) ?? 0

  function releaseRead(url: string, state: { version: number; pending: number } | undefined) {
    if (state && --state.pending === 0 && readVersions.get(url) === state) {
      readVersions.delete(url)
      generations.delete(url)
    }
  }

  function trackSharedConsumer(key: string, entry: InflightEntry, callerSignal?: AbortSignal): () => void {
    let released = false
    const release = () => {
      if (released) return
      released = true
      if (entry.consumers > 0) entry.consumers -= 1
      if (entry.consumers !== 0 || entry.settled) return
      entry.cancelled = true
      // A refresh may have replaced this entry while its old transport was pending.
      if (inflight.get(key) === entry) inflight.delete(key)
      entry.controller.abort()
    }
    callerSignal?.addEventListener('abort', release, { once: true })
    return () => {
      callerSignal?.removeEventListener('abort', release)
      release()
    }
  }

  /** 搭车等待：共享响应与调用方自己的 abort/timeout 竞速。
   * 只返回传输结果与取消语义，对象隔离与响应契约由各消费者独立执行。 */
  async function awaitShared(
    shared: Promise<TransportedResponse>,
    callerSignal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<TransportedResponse> {
    let abortListener: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const guard = new Promise<never>((_, reject) => {
      if (callerSignal?.aborted) {
        reject(transportError('aborted'))
        return
      }
      if (callerSignal) {
        abortListener = () => reject(transportError('aborted'))
        callerSignal.addEventListener('abort', abortListener, { once: true })
      }
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => reject(timeoutError(timeoutMs)), timeoutMs)
      }
    })
    try {
      return await Promise.race([shared, guard])
    } catch (error) {
      if (error instanceof ApiClientError) throw error
      throw transportError((error as Error)?.name === 'AbortError' ? 'aborted' : 'network', error)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (callerSignal && abortListener) callerSignal.removeEventListener('abort', abortListener)
    }
  }

  const client: ApiClient = {
    async request<T extends object>(url: string, options: ApiRequestOptions = {}): Promise<T> {
      const {
        body, signal: callerSignal, timeoutMs: requestedTimeout, cacheTtlMs: _cacheTtlMs,
        cachePolicy: requestedCachePolicy, validate, readOnly,
        ...requestInit
      } = options
      if (callerSignal?.aborted) throw transportError('aborted')
      const timeoutMs = requestedTimeout ?? DEFAULT_TIMEOUT_MS
      const headers = new Headers(requestInit.headers)
      const hasBody = body !== undefined
      const method = (requestInit.method ?? GET_METHOD).toUpperCase()
      const isCacheableGet = method === GET_METHOD && !hasBody
      function consume(result: TransportedResponse, isolate = true): T {
        const value = readOnly && isCacheableGet ? sharedJson(result.value)
          : isolate ? structuredClone(result.value) : result.value
        return applyResponseContract<T>(value, result.status, validate)
      }

      // 只有 GET 才参与内存缓存；写请求与带 body 的 GET 固定按 bypass 处理。
      const cachePolicy: ApiCachePolicy = isCacheableGet ? requestedCachePolicy ?? 'default' : 'bypass'
      const usesMemoryCache = isCacheableGet && cachePolicy !== 'bypass'
      const joinsInflight = isCacheableGet && cachePolicy === 'default'
      const generation = generationOf(url)
      const key = `${method} ${url}`

      if (joinsInflight) {
        const cached = responseCache.get(url)
        if (cached && cached.expiresAt > Date.now()) {
          // 缓存命中同样要过本调用的校验
          return consume(cached)
        }
        if (cached) responseCache.delete(url)

        // 写后读取不得搭乘写前 inflight：仅同代请求共享传输
        const pending = inflight.get(key)
        if (pending && !pending.controller.signal.aborted && pending.generation === generation) {
          const readState = readVersions.get(url)
          if (readState) readState.pending++
          pending.consumers += 1
          const release = trackSharedConsumer(key, pending, callerSignal)
          try {
            return consume(await awaitShared(pending.response, callerSignal, timeoutMs))
          } finally {
            releaseRead(url, readState)
            release()
          }
        }
      }

      let serializedBody: string | Blob | undefined
      if (hasBody) {
        try {
          serializedBody = body instanceof Blob ? body : JSON.stringify(body)
        } catch (error) {
          throw new ApiClientError(apiErrorsText('bodySerializeFailed'), {
            kind: 'network',
            detail: errorDetail(error),
          })
        }
        if (!(serializedBody instanceof Blob) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
      }

      const controller = new AbortController()
      let abortSource: 'caller' | 'timeout' | null = null
      let timeoutId: ReturnType<typeof setTimeout> | undefined
      let abortFromCaller: (() => void) | undefined

      // Each shared reader owns its timeout. The last departing reader cancels the transport.
      if (!usesMemoryCache) {
        abortFromCaller = () => {
          if (abortSource !== null) return
          abortSource = 'caller'
          controller.abort()
        }
        callerSignal?.addEventListener('abort', abortFromCaller, { once: true })

        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          timeoutId = setTimeout(() => {
            if (abortSource !== null) return
            abortSource = 'timeout'
            controller.abort()
          }, timeoutMs)
        }
      }

      // Register the read before fetching so concurrent GETs can share this generation.
      let readState = usesMemoryCache ? readVersions.get(url) : undefined
      if (usesMemoryCache && !readState) {
        readState = { version: 0, pending: 0 }
        readVersions.set(url, readState)
      }
      const readVersion = readState ? ++readState.version : 0
      if (readState) readState.pending++
      const entry: InflightEntry = {
        response: Promise.resolve({ value: {}, status: 0 }),
        controller,
        generation,
        consumers: usesMemoryCache ? 1 : 0,
        settled: false,
        cancelled: false,
      }
      const shared: Promise<TransportedResponse> = (async () => {
        try {
          if (isCacheableGet && catalogSliceReader && url.startsWith('/data/')) {
            const slice = await catalogSliceReader(url, controller.signal).catch(() => null)
            controller.signal.throwIfAborted()
            if (slice && slice.text.trim()) {
              try {
                const parsed: unknown = JSON.parse(slice.text)
                if (isResponseObject(parsed) && parsed.ok !== false) {
                  return { value: parsed, status: slice.status ?? 200 }
                }
              } catch {
                // Fall back to HTTP if the shared-memory slice is malformed.
              }
            }
          }
          const response = await fetchImplementation(url, {
            ...requestInit,
            headers,
            body: serializedBody,
            signal: controller.signal,
          })

          const value = await readResponse(response, controller.signal)
          return { value, status: response.status }
        } finally {
          entry.settled = true
          // A cancelled request may finish after its replacement has started.
          if (inflight.get(key) === entry) inflight.delete(key)
        }
      })()
      entry.response = shared
      if (usesMemoryCache) inflight.set(key, entry)
      const release = usesMemoryCache ? trackSharedConsumer(key, entry, callerSignal) : undefined

      try {
        const transported = await (usesMemoryCache
          ? awaitShared(shared, callerSignal, timeoutMs)
          : shared)
        if (usesMemoryCache) {
          const ttl = options.cacheTtlMs
          // 写入期间该 URL 已被作废的旧代读取不回填（R1）；同代并发时只允许最新一次读取
          // 动缓存，避免晚到的旧刷新覆盖或作废新结果。
          const superseded = entry.cancelled
            || generation !== generationOf(url)
            || readVersion !== readState?.version
          if (!superseded && typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0) {
            responseCache.set(url, { ...transported, expiresAt: Date.now() + ttl })
          } else if (!superseded && cachePolicy === 'refresh') {
            // 显式刷新成功后不得再让旧缓存服务后续读取：本次未声明 TTL 时也要作废旧条目
            responseCache.delete(url)
          }
        } else if (!isCacheableGet) {
          // 写请求成功即推进代际并失效同 URL 缓存，防止 saveHostConfig 之后再读到旧配置
          if (readVersions.has(url)) generations.set(url, generationOf(url) + 1)
          responseCache.delete(url)
        }
        return consume(transported, usesMemoryCache)
      } catch (error) {
        if (error instanceof ApiClientError) throw error
        if (abortSource === 'timeout') throw timeoutError(timeoutMs, error)
        throw transportError(abortSource === 'caller' ? 'aborted' : 'network', error)
      } finally {
        releaseRead(url, readState)
        if (timeoutId !== undefined) clearTimeout(timeoutId)
        if (callerSignal && abortFromCaller) callerSignal.removeEventListener('abort', abortFromCaller)
        release?.()
      }
    },
  }
  return {
    async request<T extends object>(url: string, options: ApiRequestOptions = {}): Promise<T> {
      const finish = startDiagnosticRequest(url, options.method)
      try {
        const result = await client.request<T>(url, options)
        finish('succeeded')
        return result
      } catch (error) {
        const kind = error instanceof ApiClientError ? error.kind : 'network'
        finish(kind === 'aborted' ? 'cancelled' : kind === 'timeout' ? 'timeout' : 'failed', error instanceof ApiClientError ? error.status : undefined)
        throw error
      }
    },
  }
}

type CatalogJsonParser = <T>(text: string, signal?: AbortSignal) => Promise<T>
const CATALOG_SLICE_WORKER_THRESHOLD = 256_000

let runtimeClient = createApiClient()
let runtimeGeneration = 0
let catalogSliceReader: CatalogSliceReader | null = null
let catalogJsonParser: CatalogJsonParser | null = null

/** Optional zero-copy reader for read-only `/data/*.json` catalog projections (desktop WebView2 SHM). */
export function configureCatalogSliceReader(reader: CatalogSliceReader | null): void {
  catalogSliceReader = reader
}

/** Optional off-main-thread JSON parser for large SHM catalog slices. */
export function configureCatalogJsonParser(parser: CatalogJsonParser | null): void {
  catalogJsonParser = parser
}

/** Attempts zero-copy catalog JSON decode; returns `null` when unavailable or unsupported. */
export async function readOptionalCatalogJson<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  const reader = catalogSliceReader
  if (!reader || signal?.aborted) return null
  const generation = runtimeGeneration
  let slice: CatalogSliceResponse | null = null
  try {
    slice = await reader(url, signal)
  } catch {
    return null
  }
  if (!slice || !slice.text.trim() || signal?.aborted || generation !== runtimeGeneration) return null
  try {
    if (catalogJsonParser && slice.text.length >= CATALOG_SLICE_WORKER_THRESHOLD) {
      const parsed = await catalogJsonParser<T>(slice.text, signal)
      if (signal?.aborted || generation !== runtimeGeneration) return null
      return parsed
    }
    return JSON.parse(slice.text) as T
  } catch {
    return null
  }
}

/** Rebuild the existing cache/consumer-cancellation client when host identity
 * changes. An old response cannot reach either the new cache or its caller. */
export function configureApiTransport(fetchImplementation?: FetchImplementation): void {
  runtimeGeneration += 1
  runtimeClient = createApiClient(fetchImplementation)
}
export const apiClient: ApiClient = {
  async request<T extends object>(url: string, options?: ApiRequestOptions): Promise<T> {
    const generation = runtimeGeneration
    const result = await runtimeClient.request<T>(url, options)
    if (generation !== runtimeGeneration) throw new ApiClientError(apiErrorsText('runtimeConnectionUpdated'), { kind: 'aborted', code: 'RUNTIME_EPOCH_CHANGED' })
    return result
  },
}
