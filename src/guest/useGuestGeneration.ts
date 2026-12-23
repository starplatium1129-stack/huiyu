import { computed, onScopeDispose, ref } from 'vue'
import { AcceptedTaskTerminalError } from '@/application/artwork/taskResultIdentity'
import { tGuestStudio, type GuestStudioMessageKey } from '@/i18n/guestStudio'
import { apiClient, ApiClientError } from '@/api/client'
import {
  jobPath, fetchResultImage, waitForDirectImageJob, acceptDirectImageRequest,
  cancelDirectImageRequest, DirectRequestRejected,
} from '@/api/directImageApi'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'

interface GuestSubmission {
  prompt: string
  characterId?: string
  scene?: { id: string; kind: 'blueprint' | 'scene' }
}

export interface GuestResultPayload {
  blob: Blob
  seed?: number
  elapsedMs: number
}

type GuestGenerationPhase = 'idle' | 'submitting' | 'queued' | 'running' | 'reading' | 'cancelling'

const requestStorage = 'huiyu.guest.request.v1'

function savedAttempt() {
  try {
    const raw = sessionStorage.getItem(requestStorage) || ''
    if (/^[a-f0-9-]{32,36}$/i.test(raw)) return raw
    if (raw) {
      const value = JSON.parse(raw)
      if (value?.family === 'anima' && typeof value.key === 'string') return value.key
    }
  } catch { /* A blocked browser store leaves the current tab usable. */ }
  return ''
}

function ended(error: unknown) {
  return error instanceof ApiClientError
    && ['JOB_LOST', 'JOB_NOT_FOUND', 'IMAGE_REQUEST_INTERRUPTED'].includes(error.code || '')
}

function entryRejection(error: unknown) {
  return error instanceof ApiClientError && [
    'RATE_LIMITED', 'INVALID_REQUEST', 'SHARE_LOCAL_GPU_REQUIRED', 'SCENE_RECIPE_CHANGED',
    'SCENE_RECIPE_NOT_FOUND', 'SCENE_RECIPES_UNAVAILABLE', 'GUEST_CHARACTER_RECIPE_MISSING',
  ].includes(error.code || '')
}

type GuestMessageState = { key: GuestStudioMessageKey } | { text: string } | null

function errorStateFor(error: unknown): Exclude<GuestMessageState, null> {
  if (error instanceof AcceptedTaskTerminalError || error instanceof DirectRequestRejected) return { text: error.message }
  if (error instanceof ApiClientError && error.status === 401) return { key: 'errSessionExpired' }
  if (error instanceof ApiClientError && error.status === 429) return { key: 'errRateLimited' }
  if (ended(error)) return { key: 'errTaskExpired' }
  if (entryRejection(error) && error instanceof Error) return { text: error.message }
  return { key: 'errCannotReadTask' }
}

function resolveMessage(state: GuestMessageState): string {
  if (!state) return ''
  return 'key' in state ? tGuestStudio(state.key) : state.text
}

async function readResult(path: string, signal: AbortSignal, reconnecting: () => void) {
  for (let retries = 0; ; retries++) {
    try { return await fetchResultImage(path, signal) }
    catch (cause) {
      signal.throwIfAborted()
      if (retries >= 2) throw cause
      reconnecting()
      await new Promise(resolve => setTimeout(resolve, (retries + 1) * 1200))
    }
  }
}

export function useGuestGeneration(onResult: (payload: GuestResultPayload) => void) {
  let invite = /^#[a-f0-9]{32}$/.test(location.hash) ? location.hash.slice(1) : ''
  const attempt = ref(savedAttempt())
  const busy = ref(false)
  const cancelling = ref(false)
  const checking = ref(false)
  const connected = ref(false)
  const ready = ref(false)
  const phase = ref<GuestGenerationPhase>('idle')
  const noticeState = ref<GuestMessageState>(null)
  const errorState = ref<GuestMessageState>(null)
  const notice = computed(() => resolveMessage(noticeState.value))
  const error = computed(() => resolveMessage(errorState.value))
  const progress = ref<number>()
  const elapsedSeconds = ref(0)
  const life = new AbortController()
  let run: AbortController | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  function startTimer() {
    stopTimer()
    const startedAt = Date.now()
    elapsedSeconds.value = 0
    timer = setInterval(() => {
      elapsedSeconds.value = Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
    }, 1000)
  }

  function stopTimer() {
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  onScopeDispose(() => {
    stopTimer()
    life.abort()
    run?.abort()
  })

  function keep(key = '') {
    attempt.value = key
    try {
      if (key) sessionStorage.setItem(requestStorage, key)
      else sessionStorage.removeItem(requestStorage)
    } catch { /* The active tab still owns its in-memory request. */ }
  }

  async function connect() {
    if (checking.value) return false
    checking.value = true
    errorState.value = null
    try {
      if (invite) {
        await apiClient.request('/api/guest/session', {
          method: 'POST', body: { invite }, timeoutMs: 12_000, signal: life.signal,
        })
        invite = ''
        history.replaceState(null, '', location.pathname)
      }
      const status = await apiClient.request<{ ready: boolean }>('/api/anima/status', {
        cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 15_000, signal: life.signal,
      })
      connected.value = true
      ready.value = status.ready === true
      return true
    } catch (cause) {
      connected.value = ready.value = false
      if (!life.signal.aborted) {
        errorState.value = cause instanceof ApiClientError && cause.status === 401
          ? { key: 'errReopenInvite' }
          : { key: 'errHostOffline' }
      }
      return false
    } finally { checking.value = false }
  }

  async function draw(submission?: GuestSubmission) {
    if (busy.value || cancelling.value || (submission ? !!attempt.value : !attempt.value)) return
    const current = new AbortController()
    run = current
    const { signal } = current
    const startedAt = Date.now()
    busy.value = true
    phase.value = 'submitting'
    progress.value = undefined
    errorState.value = null
    startTimer()
    const key = submission ? crypto.randomUUID() : attempt.value
    noticeState.value = submission ? { key: 'noticeSubmitting' } : { key: 'noticeFindingTask' }
    try {
      const accepted = await acceptDirectImageRequest('anima', { ...submission }, key, {
        signal, resume: !submission, onSubmitting: () => keep(key),
      })
      const job = await waitForDirectImageJob('anima', accepted.id, signal, {
        immediate: true, timeoutMs: 20 * 60_000, intervalMs: 1500,
        reconnecting: () => { noticeState.value = { key: 'noticeReconnectingTask' } },
        update: job => {
          if (job.status === 'queued') {
            phase.value = 'queued'
            noticeState.value = { key: 'noticeQueued' }
          } else if (job.status === 'cancelling') {
            phase.value = 'cancelling'
            noticeState.value = { key: 'noticeCancelling' }
          } else {
            phase.value = 'running'
            noticeState.value = { key: 'noticeRunning' }
          }
          progress.value = typeof job.progress === 'number' ? Math.max(0, Math.min(1, job.progress)) : undefined
        },
      })
      const path = jobPath('anima', job.id) + '/result'
      if (job.resultUrl !== path) throw new Error(tGuestStudio('errResultUrlMismatch'))
      phase.value = 'reading'
      noticeState.value = { key: 'noticeReading' }
      const blob = await readResult(path, signal, () => { noticeState.value = { key: 'noticeRetryingImage' } })
      signal.throwIfAborted()
      const seed = typeof job.seed === 'number' && Number.isFinite(job.seed) ? job.seed : undefined
      onResult({ blob, seed, elapsedMs: Date.now() - startedAt })
      keep()
      noticeState.value = { key: 'noticeComplete' }
    } catch (cause) {
      if (signal.aborted) return
      if (cause instanceof AcceptedTaskTerminalError || cause instanceof DirectRequestRejected || ended(cause)
        || (submission && entryRejection(cause))) keep()
      noticeState.value = null
      errorState.value = errorStateFor(cause)
    } finally {
      if (run === current) {
        run = undefined
        busy.value = false
        phase.value = 'idle'
        progress.value = undefined
        stopTimer()
      }
    }
  }

  async function cancel() {
    if (cancelling.value) return
    run?.abort()
    const key = attempt.value
    if (!key) { noticeState.value = null; return }
    cancelling.value = true
    phase.value = 'cancelling'
    noticeState.value = { key: 'noticeCancelling' }
    errorState.value = null
    try {
      const job = await cancelDirectImageRequest('anima', key, runtimeResourceIdentity())
      if (life.signal.aborted) return
      if (!job || (job.upstreamSettled === true && job.unknown === false && ['failed', 'cancelled'].includes(job.status))) {
        keep()
        noticeState.value = { key: 'noticeStopped' }
      } else {
        noticeState.value = job.status === 'succeeded' ? { key: 'noticeAlreadyDone' } : { key: 'noticeCancelSent' }
      }
    } catch (cause) {
      if (life.signal.aborted) return
      if (ended(cause)) keep()
      noticeState.value = null
      errorState.value = errorStateFor(cause)
    } finally {
      cancelling.value = false
      if (!busy.value) phase.value = 'idle'
    }
  }

  return {
    attempt,
    busy,
    cancelling,
    checking,
    connected,
    ready,
    phase,
    notice,
    error,
    progress,
    elapsedSeconds,
    connect,
    draw,
    cancel,
  }
}
