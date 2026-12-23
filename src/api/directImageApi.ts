import { isGenerationRequestRejection } from '../../types/runtime-http.generated'
import { apiClient, ApiClientError, type ApiClient } from './client'
import { tApiRuntime } from '../i18n/apiRuntime'
import { AcceptedTaskTerminalError } from '../application/artwork/taskResultIdentity'
import { resolveRuntimeUrl, runtimeFetch, runtimeResourceIdentity } from '@/platform/runtimeUrl'
import type { AnimaPublicJob } from '@/types/anima'
import { readImageResultBody } from './imageResultBody'
import { samplerPreview, supportsBinarySamplerPolling } from '@/utils/samplerPreview'
import { createPreviewReader } from '@/utils/sseFrames'

type DirectImageFamily = 'anima' | 'krea2' | 'qwen' | 'keyframe' | 'moss' | 'manga'
export function jobPath(family: DirectImageFamily, id?: string): string {
  const base = `/api/${family === 'krea2' ? 'creative' : family}/jobs`
  return id ? `${base}/${encodeURIComponent(id)}` : base
}
export function assertDirectImageRuntime(owner: string): void {
  if (owner !== runtimeResourceIdentity()) throw new ApiClientError(tApiRuntime('runtimeChangedCheck'), { kind: 'aborted', code: 'RUNTIME_EPOCH_CHANGED' })
}

export function imageJob(value: Record<string, unknown>, id: string): AnimaPublicJob {
  const job = value.job as AnimaPublicJob | undefined
  if (value.ok !== true || !job || job.id !== id
    || !['queued', 'submitting', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled'].includes(job.status)
    || typeof job.resultAvailable !== 'boolean' || !(job.resultUrl === null || typeof job.resultUrl === 'string')
    || job.upstreamSettled !== undefined && typeof job.upstreamSettled !== 'boolean'
    || job.unknown !== undefined && typeof job.unknown !== 'boolean') {
    throw new ApiClientError(tApiRuntime('imageJobMismatch'), { kind: 'invalid-response' })
  }
  return job
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); signal.removeEventListener('abort', stop); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
    signal.addEventListener('abort', stop, { once: true })
  })
}

function handleDirectImageJobState(
  job: AnimaPublicJob,
  id: string,
  update?: (job: AnimaPublicJob) => void,
): (AnimaPublicJob & { resultUrl: string }) | null {
  update?.(job)
  if (job.status === 'failed' || job.status === 'cancelled') {
    if (job.upstreamSettled !== true || job.unknown !== false)
      throw new ApiClientError(tApiRuntime('upstreamUnconfirmed'), { kind: 'network', code: 'IMAGE_JOB_OUTCOME_UNKNOWN' })
    throw new AcceptedTaskTerminalError(id, job.status, job.error || (job.status === 'failed' ? tApiRuntime('imageGenFailed') : tApiRuntime('taskCancelled')))
  }
  if (job.status === 'succeeded' && job.resultAvailable && job.resultUrl) return { ...job, resultUrl: job.resultUrl }
  return null
}

function observeDirectImageJobSse(
  family: DirectImageFamily,
  id: string,
  owner: string,
  deadline: number,
  signal: AbortSignal,
  update?: (job: AnimaPublicJob) => void,
  idleTimeoutMs = 35_000,
): Promise<(AnimaPublicJob & { resultUrl: string }) | null> {
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      reject(new ApiClientError(tApiRuntime('waitResultTimeout'), { kind: 'timeout', code: 'IMAGE_JOB_OBSERVATION_TIMEOUT' }))
      return
    }
    let settled = false
    let es: EventSource | null = null
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    const armIdleWatchdog = () => {
      if (idleTimer !== null) clearTimeout(idleTimer)
      if (idleTimeoutMs <= 0) return
      const left = deadline - Date.now()
      if (left <= 0) return
      // Bounded liveness: if neither data nor server ping arrives, degrade to adaptive polling.
      idleTimer = setTimeout(() => finishResolve(null), Math.min(idleTimeoutMs, left))
    }
    const onPing = () => { if (!settled) armIdleWatchdog() }
    const preview = samplerPreview(jobPath(family, id), runtimeFetch)
    let sequence = 0
    const cleanup = () => {
      preview.close()
      clearTimeout(timer)
      if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null }
      signal.removeEventListener('abort', onAbort)
      if (es) {
        if (typeof es.removeEventListener === 'function') es.removeEventListener('ping', onPing)
        es.close()
        es = null
      }
    }
    const finishResolve = (value: (AnimaPublicJob & { resultUrl: string }) | null) => {
      if (settled) return
      settled = true; cleanup(); resolve(value)
    }
    const finishReject = (err: unknown) => {
      if (settled) return
      settled = true; cleanup(); reject(err)
    }
    const onAbort = () => finishReject(signal.reason)
    const timer = setTimeout(() => finishReject(new ApiClientError(tApiRuntime('waitResultTimeout'), { kind: 'timeout', code: 'IMAGE_JOB_OBSERVATION_TIMEOUT' })), remaining)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      es = new EventSource(resolveRuntimeUrl(`${jobPath(family, id)}/events?preview=delta&binary=1`))
    } catch {
      finishResolve(null)
      return
    }
    if (typeof es.addEventListener === 'function') es.addEventListener('ping', onPing)
    armIdleWatchdog()
    const readPreview = createPreviewReader()
    es.onmessage = async (event: MessageEvent<string>) => {
      armIdleWatchdog()
      try {
        signal.throwIfAborted()
        assertDirectImageRuntime(owner)
        const parsed = JSON.parse(event.data) as Record<string, unknown>
        const job = imageJob(parsed, id)
        try {
          readPreview(job, parsed.reusePreview)
        } catch {
          finishResolve(null)
          return
        }
        const ticket = ++sequence
        if (job.previewVersion) {
          await preview.read(job, signal)
          if (settled || ticket !== sequence) return
          assertDirectImageRuntime(owner)
        }
        const done = handleDirectImageJobState(job, id, update)
        if (done) finishResolve(done)
      } catch (err) {
        finishReject(err)
      }
    }
    // Any SSE disconnect/error gracefully falls back to the adaptive polling loop.
    es.onerror = () => finishResolve(null)
  })
}

/** Observe one accepted browser job. Submission, cancellation and result ownership stay with its caller. */
export async function waitForDirectImageJob(family: DirectImageFamily, id: string, signal: AbortSignal, options: {
  timeoutMs: number; client?: ApiClient; intervalMs?: number | (() => number); immediate?: boolean
  update?: (job: AnimaPublicJob) => void; reconnecting?: () => void; sseIdleTimeoutMs?: number
}): Promise<AnimaPublicJob & { resultUrl: string }> {
  const deadline = Date.now() + options.timeoutMs, owner = runtimeResourceIdentity()
  const client = options.client ?? apiClient
  if (!options.client && typeof EventSource === 'function') {
    const sseResult = await observeDirectImageJobSse(family, id, owner, deadline, signal, options.update, options.sseIdleTimeoutMs)
    if (sseResult) return sseResult
  }
  const path = jobPath(family, id)
  const preview = samplerPreview(path, runtimeFetch)
  try { return await poll() } finally { preview.close() }
  async function poll() {
    let immediate = options.immediate === true || (!options.client && typeof EventSource === 'function')
    for (;;) {
      signal.throwIfAborted()
      if (!immediate) {
        const delay = typeof options.intervalMs === 'function' ? options.intervalMs() : (options.intervalMs ?? 1000)
        await pause(delay, signal)
      }
      immediate = false
      assertDirectImageRuntime(owner)
      if (Date.now() >= deadline) throw new ApiClientError(tApiRuntime('waitResultTimeout'), { kind: 'timeout', code: 'IMAGE_JOB_OBSERVATION_TIMEOUT' })
      let data: Record<string, unknown>
      const binary = !options.client && supportsBinarySamplerPolling()
      try { data = await client.request(binary ? path + '?binary=1' : path, { cache: 'no-store', signal, timeoutMs: 15_000 }) }
      catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof ApiClientError) || !(error.kind === 'network' || error.kind === 'timeout' || error.kind === 'http' && error.status >= 500)) throw error
        options.reconnecting?.(); continue
      }
      signal.throwIfAborted()
      assertDirectImageRuntime(owner)
      const job = imageJob(data, id)
      if (job.previewVersion) {
        await preview.read(job, signal)
        signal.throwIfAborted()
        assertDirectImageRuntime(owner)
      }
      const done = handleDirectImageJobState(job, id, options.update)
      if (done) return done
    }
  }
}

function assertImageResult(response: Response): void {
  if (!response.ok) throw new Error(tApiRuntime('imageReadHttpFailed', { status: response.status }))
  if (!response.headers.get('content-type')?.startsWith('image/')) throw new Error(tApiRuntime('gatewayNotImage'))
}

/** Read original bytes; a browser Blob read failure does not resubmit the job. */
export async function fetchResultImage(url: string, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted()
  const request = new AbortController()
  const cancel = () => request.abort(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  const deadline = setTimeout(() => request.abort(), 30_000)
  const owner = runtimeResourceIdentity()
  let response: Response | undefined
  try {
    const read = () => runtimeFetch(url, { cache: 'no-store', signal: request.signal })
    response = await read()
    assertImageResult(response)
    const blob = await readImageResultBody(response, request.signal, async previous => {
      assertDirectImageRuntime(owner)
      response = await read()
      assertImageResult(response)
      const current = response.headers
      if (['etag', 'x-result-sha256'].some(name => previous.has(name) && previous.get(name) !== current.get(name))) {
        throw new Error(tApiRuntime('resultTokenMismatch'))
      }
      return response
    })
    signal.throwIfAborted()
    assertDirectImageRuntime(owner)
    if (!blob.size) throw new Error(tApiRuntime('resultEmpty'))
    return blob
  } catch (error) {
    signal.throwIfAborted()
    if (request.signal.aborted) throw new Error(tApiRuntime('imageReadTimeout'))
    throw error
  } finally {
    clearTimeout(deadline)
    signal.removeEventListener('abort', cancel)
    if (response && !response.bodyUsed) await response.body?.cancel().catch(() => {})
  }
}

/** Only a saved rejection proves that this request never reached execution. */
export class DirectRequestRejected extends Error {
  constructor(message: string, readonly code: string, readonly status: number) { super(message) }
}
interface DirectRequestOptions {
  signal: AbortSignal
  resume?: boolean
  client?: ApiClient
  onSubmitting?: () => void
  /** Briefly poll a confirmed, pending receipt faster for interactive previews. */
  interactive?: boolean
}
interface DirectRequest<T extends object> {
  key: string
  submitPath: string
  receiptPath: string
  body: Record<string, unknown>
  field: 'job' | 'batch'
  decode: (value: Record<string, unknown>) => T
}
function readReceipt<T extends object>(request: DirectRequest<T>, value: Record<string, unknown>): T | null {
  if (value.ok !== true || value.requestKey !== request.key)
    throw new ApiClientError(tApiRuntime('receiptMismatch'), { kind: 'invalid-response' })
  if (value.rejected && typeof value.rejected === 'object') {
    const rejected = value.rejected
    if (!isGenerationRequestRejection(rejected) || rejected.status < 400 || rejected.status > 599)
      throw new ApiClientError(tApiRuntime('rejectionInvalid'), { kind: 'invalid-response' })
    throw new DirectRequestRejected(rejected.message, rejected.code, rejected.status)
  }
  if (value[request.field]) return request.decode(value)
  if (value[request.field] !== null) throw new ApiClientError(tApiRuntime('receiptRecordInvalid'), { kind: 'invalid-response' })
  return null
}
/** Exactly one POST; a lost response or an existing attempt permits only GET.
 * The caller retains the key before sending, including across its own restores. */
export async function acceptDirectGenerationRequest<T extends object>(request: DirectRequest<T>, options: DirectRequestOptions): Promise<T> {
  const { signal } = options, client = options.client ?? apiClient, owner = runtimeResourceIdentity()
  const deadline = Date.now() + 150_000
  const confirmedDelays = options.interactive ? [40, 60, 80, 120, 200] : [40, 60, 100, 150, 250, 400]
  let confirmedChecks = 0
  let data: Record<string, unknown> | undefined
  signal.throwIfAborted()
  if (!options.resume) {
    assertDirectImageRuntime(owner)
    options.onSubmitting?.()
    try { data = await client.request<Record<string, unknown>>(request.submitPath, { method: 'POST', body: { ...request.body, requestKey: request.key }, signal, timeoutMs: 30_000 }) }
    catch (error) {
      signal.throwIfAborted(); assertDirectImageRuntime(owner)
      // Even an ingress 429 can follow an earlier accepted attempt. A bare
      // HTTP error cannot prove that the saved key has no consumer.
      if (error instanceof ApiClientError && error.kind === 'http' && error.status < 500) throw error
      // Transport failure says nothing about acceptance. Never repeat the POST.
    }
  }
  for (;;) {
    signal.throwIfAborted(); assertDirectImageRuntime(owner)
    if (data) {
      const accepted = readReceipt(request, data)
      if (accepted) return accepted
    }
    if (Date.now() >= deadline) throw new ApiClientError(tApiRuntime('acceptUnconfirmed'), { kind: 'network', code: 'GENERATION_ACCEPTANCE_UNKNOWN' })
    if (data !== undefined || !options.resume) {
      // Missing POST replies and network failures keep the normal 1500ms backoff.
      // Confirmed pending receipts poll progressively fast so admission finishes in <50ms.
      const delay = data !== undefined
        ? (confirmedDelays[confirmedChecks++] ?? 1000)
        : 1500
      await pause(delay, signal)
    }
    try { data = await client.request<Record<string, unknown>>(request.receiptPath, { signal, cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 15_000 }) }
    catch (error) {
      signal.throwIfAborted(); assertDirectImageRuntime(owner)
      if (!(error instanceof ApiClientError) || !(error.kind === 'network' || error.kind === 'timeout' || error.kind === 'http' && error.status >= 500)) throw error
      data = undefined
      await pause(1500, signal)
    }
  }
}
/** DELETE records cancellation even when a disconnected submit has no task ID yet. */
export async function cancelDirectGenerationRequest<T extends object>(request: DirectRequest<T>, options: { signal?: AbortSignal; client?: ApiClient } = {}): Promise<T | null> {
  const owner = runtimeResourceIdentity()
  options.signal?.throwIfAborted(); assertDirectImageRuntime(owner)
  const value = await (options.client ?? apiClient).request<Record<string, unknown>>(request.receiptPath, { method: 'DELETE', signal: options.signal, timeoutMs: 15_000 })
  options.signal?.throwIfAborted(); assertDirectImageRuntime(owner)
  if (value.ok !== true || value.requestKey !== request.key || value.cancelRequested !== true)
    throw new ApiClientError(tApiRuntime('cancelUnconfirmed'), { kind: 'invalid-response' })
  return value[request.field] === null ? null : request.decode(value)
}

type Family = DirectImageFamily
const imageRequestPath = (family: Family, key: string) => jobPath(family).replace(/\/jobs$/, '/requests/') + encodeURIComponent(key)
function imageRequest(family: Family, key: string, input: Record<string, unknown> = {}) {
  return { key, submitPath: jobPath(family), receiptPath: imageRequestPath(family, key), body: input, field: 'job' as const,
    decode: (value: Record<string, unknown>) => {
      const id = (value.job as Record<string, unknown> | undefined)?.id
      if (typeof id !== 'string' || !id) throw new ApiClientError(tApiRuntime('imageTaskIdInvalid'), { kind: 'invalid-response' })
      return imageJob(value, id)
    } }
}
export function acceptDirectImageRequest(family: Family, input: Record<string, unknown>, key: string, options: DirectRequestOptions) {
  return acceptDirectGenerationRequest(imageRequest(family, key, input), options)
}
export async function cancelDirectImageRequest(family: Family, key: string, owner: string, client?: ApiClient, signal?: AbortSignal) {
  assertDirectImageRuntime(owner)
  const result = await cancelDirectGenerationRequest(imageRequest(family, key), { client, signal })
  assertDirectImageRuntime(owner)
  return result
}
