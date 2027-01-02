import { computed, onScopeDispose, shallowRef, toRaw } from 'vue'
import { drawingPreviewUrl, nextDrawingProgress } from '@/utils/drawingFeedback'
import type { TaskRecord, TaskSummary } from '../../../types/tasks'
import type { AnimaPublicJob } from '@/types/anima'
import type { ArtworkRecord } from '@/types/artwork'
import {
  cancelRuntimeTaskKey, getRuntimeTask, getRuntimeTaskByKey, hasRuntimeTasks, submitRuntimeTask,
  waitForRuntimeTask, fetchImageTaskResult, imageTaskSettled, imageTaskMessage, type ImageTask,
} from '@/api/runtimeTasks'
import {
  acceptDirectImageRequest, cancelDirectImageRequest, waitForDirectImageJob, jobPath, imageJob,
  DirectRequestRejected,
} from '@/api/directImageApi'
import { apiClient } from '@/api/client'
import { mossArtworkMetadata, mossArtworkRecipe } from '@/application/artwork/mossArtworkMetadata'
import { taskArtworkId, TaskSubmissionRejected } from '@/application/artwork/taskResultIdentity'
import { blobArtworkResult, archiveTaskResult } from './taskArtwork'
import { useTrackedTask } from '@/composables/useTaskCenter'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { newTaskRequestDraft, readTaskRequestDraft, type TaskRequestDraft } from '@/storage/taskRequestDraft'
import { assertRequestOwner, clearRequestDraft, writeRequestDraft } from '@/storage/requestDraft'
import { tComposablesMedia } from '@/i18n/composablesMedia'

const taskSettled = (task: TaskRecord | null) => !!task && task.upstreamSettled && task.recoveryState === 'normal'
  && ['succeeded', 'failed', 'cancelled'].includes(task.status)

/** Only a settled canvas receipt can skip progress observation. An unavailable
 * result by itself is not proof that its owner removed it from the inbox. */
export function settledCanvasResult(task?: TaskSummary | null) {
  if (!task || (task.kind !== 'moss' && task.kind !== 'qwen') || task.status !== 'succeeded'
    || task.upstreamSettled !== true || task.recoveryState !== 'normal') return
  if (task.deliveryState === 'discarded') {
    return task.resultState === 'unavailable' && task.resultRefs.length === 0 ? 'discarded' : undefined
  }
  if (task.resultState === 'available' && task.resultRefs.some(ref => ref.index === 0 && ref.mime === 'image/png')) return 'available'
}

/** A rejected first draft cannot have reached the generation endpoint. Don't
 * keep a phantom request after a confirmed rollback. An uncertain write stays
 * in the optimistic store and must still be reconciled by its original key. */
async function persistBeforeSubmit(slot: string, owned: TaskRequestDraft,
  request: { value: TaskRequestDraft | null }, check: () => void) {
  try { await writeRequestDraft(slot, owned) }
  catch (error) {
    check()
    if (request.value?.key === owned.key && !readTaskRequestDraft(slot)) request.value = null
    throw error
  }
  check()
}

/** One durable acceptance key per visit. Unknown admission is queried or cancelled, never resubmitted. */
function useAcceptedTaskSession(options: {
  slot: string; kinds: TaskRequestDraft['kind'][]; signal: AbortSignal; readSignal?: () => AbortSignal; check: () => void
  validate: (task: TaskRecord) => void; onAccepted?: () => void
}) {
  const request = shallowRef<TaskRequestDraft | null>(null), task = shallowRef<TaskRecord | null>(null)
  const settled = computed(() => taskSettled(task.value) && (!request.value || task.value?.requestKey === request.value.key))
  const unresolved = computed(() => !!(request.value || task.value) && !settled.value)
  function check() {
    options.signal.throwIfAborted(); options.check()
    if (request.value) assertRequestOwner(request.value, hasRuntimeTasks())
  }
  function accept(value: TaskRecord) {
    check()
    const owned = request.value
    if (!options.kinds.includes(value.kind as TaskRequestDraft['kind']) || owned && (value.kind !== owned.kind
      || value.requestKey !== owned.key || owned.taskId && value.taskId !== owned.taskId))
      throw new Error(tComposablesMedia('taskReceiptMismatch'))
    options.validate(value)
    const previous = task.value?.taskId === value.taskId && task.value.runtimeEpoch === value.runtimeEpoch ? task.value : null
    if (previous && value.revision < previous.revision) return false
    const before = previous?.liveProgress
    const next = value.status === 'running' && value.recoveryState === 'normal' && !value.upstreamSettled ? value.liveProgress : null
    const active = value.status === 'running' && value.recoveryState === 'normal' && !value.upstreamSettled
    const backwards = next?.value != null && before?.value != null && next.value < before.value && next.currentNode === before.currentNode
    const liveProgress = next && !backwards ? {
      ...next,
      value: nextDrawingProgress(before?.value ?? null, next.value),
      elapsedSeconds: Math.max(before?.elapsedSeconds ?? 0, next.elapsedSeconds),
      previewDataUrl: drawingPreviewUrl(next.previewDataUrl) ?? before?.previewDataUrl,
    } : active ? before : null
    if (previous && value.revision === previous.revision) {
      // Step messages share a revision with the last durable task record.
      if (previous.status === 'running' && liveProgress) task.value = { ...previous, liveProgress }
      return false
    }
    task.value = { ...structuredClone(value), liveProgress }; options.onAccepted?.()
    return true
  }
  function restore() {
    const saved = readTaskRequestDraft(options.slot)
    if (saved && (saved.transport !== 'runtime' || !options.kinds.includes(saved.kind)))
      throw new Error(tComposablesMedia('taskSavedKindInvalid'))
    request.value = saved
    return saved
  }
  async function remember(owned: TaskRequestDraft, value: TaskRecord) {
    check()
    if (request.value?.key !== owned.key) throw new Error(tComposablesMedia('taskTakenOver'))
    accept(value)
    // The current draft already links the original key to this exact ID.
    // The validated backend receipt is enough to read the result; don't rewrite it.
    if (request.value?.key === owned.key && request.value.taskId === value.taskId) return
    const updated = { ...owned, taskId: value.taskId }
    await writeRequestDraft(options.slot, updated); check()
    if (request.value?.key !== owned.key) throw new Error(tComposablesMedia('taskTakenOver'))
    request.value = updated
  }
  async function resolve() {
    check()
    const owned = request.value
    if (!owned) return task.value
    const value = await getRuntimeTaskByKey(owned.key, options.readSignal?.() ?? options.signal); check()
    if (value) await remember(owned, value)
    return value
  }
  async function observe() {
    const value = await resolve()
    if (!value) throw new Error(tComposablesMedia('taskAcceptancePending'))
    if (value.kind === 'anima' && taskSettled(value) && (value.status !== 'succeeded' || value.resultState === 'available')) return value
    // resolve() may have received a finished image since the page first opened.
    // Use the accepted revision, not a late response that accept() ignored.
    const current = task.value
    if (current?.taskId === value.taskId && settled.value && settledCanvasResult(current)) return current
    const completed = await waitForRuntimeTask(value.taskId, options.readSignal?.() ?? options.signal, check,
      { timeoutMs: 11 * 60_000, onDetail: value => { accept(value) } })
    check(); accept(completed)
    // A task can report succeeded + result available while recoveryState is still settling from reconciling.
    if (!settled.value && completed.status === 'succeeded' && completed.upstreamSettled && completed.recoveryState === 'reconciling') {
      const readSignal = options.readSignal?.() ?? options.signal
      for (let attempt = 0; attempt < 6 && !settled.value; attempt++) {
        await new Promise<void>((resolve, reject) => {
          const stop = () => { clearTimeout(timer); readSignal.removeEventListener('abort', stop); reject(readSignal.reason) }
          const timer = setTimeout(() => { readSignal.removeEventListener('abort', stop); resolve() }, 250)
          readSignal.addEventListener('abort', stop, { once: true })
        })
        check()
        const refreshed = await getRuntimeTask(value.taskId, readSignal)
        check(); accept(refreshed)
      }
    }
    return task.value ?? completed
  }
  async function release() {
    check()
    const owned = request.value
    if (!owned) return
    if (!settled.value) throw new Error(tComposablesMedia('taskConfirmEndedOrCancel'))
    await clearRequestDraft(options.slot, owned); check()
    if (request.value?.key === owned.key) request.value = null
  }
  async function submit(kind: TaskRequestDraft['kind'], input: Record<string, unknown>, context?: Record<string, unknown>,
    details?: Record<string, unknown>, cancelled: () => boolean = () => false) {
    check()
    if (!options.kinds.includes(kind) || request.value || unresolved.value) throw new Error(tComposablesMedia('taskConfirmEnded'))
    const owned = newTaskRequestDraft(kind, input, true, context, details)
    owned.submitted = true; request.value = owned; task.value = null
    await persistBeforeSubmit(options.slot, owned, request, check)
    if (cancelled()) return
    let value: TaskRecord
    try {
      value = await submitRuntimeTask(kind, owned.input, owned.key, owned.context, { signal: options.readSignal?.() ?? options.signal, onSubmitting: check })
    } catch (error) {
      if (error instanceof TaskSubmissionRejected && request.value?.key === owned.key) {
        await clearRequestDraft(options.slot, owned).catch(() => {})
        if (request.value?.key === owned.key) request.value = null
      }
      throw error
    }
    await remember(owned, value)
  }
  async function cancel() {
    check()
    const owned = request.value, key = owned?.key || task.value?.requestKey
    if (!key || settled.value) return task.value
    const value = await cancelRuntimeTaskKey(key, options.signal); check()
    if (value) { if (owned) await remember(owned, value); else accept(value) }
    else if (owned) {
      await clearRequestDraft(options.slot, owned); check()
      if (request.value?.key === owned.key) { request.value = null; task.value = null }
    }
    return value
  }
  return { task, request, settled, unresolved, accept, restore, resolve, observe, release, submit, cancel }
}

export const imageTaskArtworkId = (task: ImageTask, index = 0) => task.runtimeTask ? taskArtworkId(task.taskId, index) : `image-job-${task.taskId}-${index}`

export function createImageTaskArchiver(check: () => void, signal: AbortSignal) {
  const results = new Map<string, ReturnType<typeof blobArtworkResult>>()
  return async (task: ImageTask, blob: Blob | null, index = 0, parent?: ArtworkRecord) => {
    check()
    if (task.runtimeTask) return archiveTaskResult(task.taskId, index)
    const id = imageTaskArtworkId(task, index)
    let result = results.get(id)
    if (!result) {
      const image = blob || await fetchImageTaskResult(task, signal, index); check()
      const bitmap = await createImageBitmap(image)
      const width = bitmap.width, height = bitmap.height; bitmap.close(); check()
      const input = JSON.parse(JSON.stringify({ ...toRaw(task.input), ...toRaw(task.metadata) })) as Record<string, unknown>, manga = task.kind === 'manga' || task.kind === 'lineart'
      const line = task.kind === 'lineart' || index === 1
      const context = input.context as Record<string, unknown> | undefined
      const source = parent ?? context?.mangaSource as Partial<ArtworkRecord> | undefined
      const record: ArtworkRecord = { id, timestamp: task.createdAt, image_url: '', favorite: false, version: 1,
        engine: manga ? 'manga-screen' : task.kind === 'moss' ? 'moss-image' : 'qwen-image', provider: 'native',
        artifactKind: manga ? line ? 'lineart' : 'manga' : undefined,
        sceneTitle: manga ? tComposablesMedia('taskMangaTitle', { title: source?.sceneTitle || tComposablesMedia('mangaImageFallback'), kind: line ? tComposablesMedia('taskKindLineart') : tComposablesMedia('taskKindComic') }) : String(context?.sceneTitle || (task.kind === 'moss' ? tComposablesMedia('taskMossCreation') : tComposablesMedia('taskQwenCreation'))),
        parent_id: source?.id ?? (typeof context?.parentId === 'string' || typeof context?.parentId === 'number' ? context.parentId : null),
        character: source?.character || String(context?.character || ''), characterId: source?.characterId, subject: source?.subject,
        outfitId: source?.outfitId, blueprintId: source?.blueprintId, project: source?.project || '',
        // i18n-ignore: persisted artwork tag identifiers
        width, height, size: `${width} × ${height}`, manual_tags: manga ? [line ? '线稿' : '漫画'] : [],
        postprocess: { ...input, directJobId: task.taskId }, checkpoint: typeof input.modelId === 'string' ? input.modelId : undefined }
      for (const key of ['prompt', 'negative', 'sampler', 'scheduler']) if (typeof input[key] === 'string') record[key] = input[key]
      for (const key of ['seed', 'steps', 'cfg']) if (typeof input[key] === 'number') record[key] = input[key]
      if (!manga) for (const key of ['character', 'characterId', 'outfitId', 'blueprintId', 'story', 'visualDescription']) {
        if (typeof context?.[key] === 'string') record[key] = context[key]
      }
      if (task.kind === 'moss') Object.assign(record, mossArtworkRecipe(context), mossArtworkMetadata(input, record.sceneTitle!))
      result = blobArtworkResult(image, record, check); results.set(id, result)
    }
    const saved = await result.save()
    results.delete(id)
    return saved
  }
}

function runtimeView(task: TaskRecord): ImageTask {
  return { ...task, kind: task.kind as ImageTask['kind'], runtimeTask: task, resultAvailable: task.resultState === 'available', outputs: task.resultRefs.filter(v => v.mime === 'image/png').map(v => v.index) }
}

/** Same two transports as ordinary drawing; a direct receipt never impersonates a workspace task. */
export function useImageTaskSession(options: { slot: string; kinds: TaskRequestDraft['kind'][]; family: 'anima' | 'qwen' | 'moss' | 'manga'; recoverDirect?: TaskRequestDraft; signal: AbortSignal; readSignal?: () => AbortSignal; check: () => void; validate: (task: ImageTask) => void; onCancel?: () => Promise<void>; onAccepted?: () => void }) {
  if (hasRuntimeTasks() && !options.recoverDirect) {
    const runtime = useAcceptedTaskSession({ ...options, validate: task => options.validate(runtimeView(task)) })
    const task = computed({ get: () => runtime.task.value ? runtimeView(runtime.task.value) : null,
      set: (value: ImageTask | null) => { runtime.task.value = value?.runtimeTask || null } })
    return { ...runtime, task, accept: (value: ImageTask | TaskRecord) => runtime.accept('outputs' in value ? value.runtimeTask! : value),
      observe: async () => runtimeView(await runtime.observe()), load: async (id: string) => runtimeView(await getRuntimeTask(id, options.signal)) }
  }
  const request = shallowRef<TaskRequestDraft | null>(null), task = shallowRef<ImageTask | null>(null)
  const settled = computed(() => imageTaskSettled(task.value)), unresolved = computed(() => !!(request.value || task.value) && !settled.value)
  function check() { options.signal.throwIfAborted(); options.check(); if (request.value) assertRequestOwner(request.value, false) }
  function decode(job: AnimaPublicJob, owned = request.value): ImageTask {
    const previous = task.value?.taskId === job.id ? task.value : null
    const metadata: Record<string, unknown> = { ...job.metadata, progress: job.progress, progressText: job.progressText, error: job.error, context: owned?.context ?? previous?.metadata.context }
    const input: Record<string, unknown> = { ...previous?.input, ...owned?.input, ...job.metadata }
    // A preview is transient, never part of the saved artwork recipe or receipt.
    const directPreviewUrl = options.family === 'moss' && job.status === 'running' && job.unknown === false && job.upstreamSettled !== true
      ? drawingPreviewUrl(job.previewDataUrl) ?? previous?.directPreviewUrl : undefined
    const value: ImageTask = { taskId: job.id, kind: owned?.kind || (input.operation === 'lineart' ? 'lineart' : options.family), provider: job.provider || '',
      input, metadata, directPreviewUrl, status: job.status, upstreamSettled: job.upstreamSettled === true, recoveryState: job.unknown === false ? 'normal' : 'unknown',
      resultAvailable: job.resultAvailable, outputs: job.resultAvailable ? [0, ...(input.lineartResult && input.operation !== 'lineart' ? [1] : [])] : [],
      requestKey: owned?.key || previous?.requestKey || '', createdAt: previous?.createdAt ?? (typeof input.createdAt === 'number' ? input.createdAt : Date.now()) }
    options.validate(value)
    return value
  }
  function accept(value: ImageTask | TaskRecord) {
    check()
    if (!('outputs' in value) || value.runtimeTask || !options.kinds.includes(value.kind)) throw new Error(tComposablesMedia('taskNotInConnection'))
    options.validate(value)
    const previous = task.value
    if (previous?.taskId === value.taskId && previous.status === value.status
      && previous.upstreamSettled === value.upstreamSettled && previous.recoveryState === value.recoveryState
      && previous.resultAvailable === value.resultAvailable && previous.directPreviewUrl === value.directPreviewUrl
      && Object.is(previous.metadata.progress, value.metadata.progress)
      && previous.metadata.progressText === value.metadata.progressText && previous.metadata.error === value.metadata.error
      && previous.outputs.length === value.outputs.length) return false
    task.value = value; options.onAccepted?.(); return true
  }
  function guard(owned: TaskRequestDraft) {
    check()
    if (request.value?.key !== owned.key) throw new Error(tComposablesMedia('taskTakenOver'))
  }
  async function remember(owned: TaskRequestDraft, job: AnimaPublicJob) {
    guard(owned)
    const current = request.value!
    if (current.taskId && current.taskId !== job.id) throw new Error(tComposablesMedia('taskIdMismatch'))
    accept(decode(job, current))
    guard(owned)
    // An imported direct job is read-only: never rebind or rewrite its source receipt.
    if (current.taskId === job.id || options.recoverDirect) return task.value!
    const updated = { ...current, taskId: job.id }
    await writeRequestDraft(options.slot, updated)
    guard(owned)
    request.value = updated
    return task.value!
  }
  async function resolve() {
    check()
    if (!request.value) return task.value
    if (task.value && task.value.taskId === request.value.taskId) return task.value
    return accepted(true)
  }
  async function accepted(resume: boolean): Promise<ImageTask> {
    const owned = request.value!
    try { return await remember(owned, await acceptDirectImageRequest(options.family, owned.input, owned.key, { signal: options.readSignal?.() ?? options.signal, resume })) }
    catch (error) {
      if (error instanceof DirectRequestRejected) {
        guard(owned); await clearRequestDraft(options.slot, owned); guard(owned)
        request.value = null; task.value = null
      }
      throw error
    }
  }
  async function release() {
    check(); if (!request.value) return
    if (!settled.value) throw new Error(tComposablesMedia('taskConfirmEnded'))
    await clearRequestDraft(options.slot, request.value); check(); request.value = null
  }
  async function cancel() {
    check()
    const owned = request.value
    if (!owned) return task.value
    const result = await cancelDirectImageRequest(options.family, owned.key, runtimeResourceIdentity(), undefined, options.signal)
    guard(owned)
    if (result) return remember(owned, result)
    await clearRequestDraft(options.slot, owned); guard(owned)
    request.value = null; task.value = null; return null
  }
  const mediaSession = imageMediaSession()
  function taskRoute() {
    if (options.family === 'anima') return '/video-studio?mode=reference'
    if (options.family === 'manga') return '/gallery'
    const query = options.family === 'moss' ? 'engine=moss' : 'editor=qwen'
    const id = task.value?.taskId || request.value?.taskId
    return `/prompt-builder?${query}${id ? `&job=${encodeURIComponent(id)}` : ''}`
  }
  const tracked = useTrackedTask(() => ({ kind: 'image', title: options.family === 'anima' ? tComposablesMedia('taskTitleAnimaRef') : options.family === 'manga' ? tComposablesMedia('taskTitleManga') : options.family === 'moss' ? tComposablesMedia('taskMossCreation') : tComposablesMedia('taskQwenCreation'),
    status: !settled.value ? 'running' : task.value?.status === 'succeeded' ? 'succeeded' : task.value?.status === 'cancelled' ? 'cancelled' : 'failed',
    message: task.value ? imageTaskMessage(task.value) : tComposablesMedia('taskAcceptancePendingShort'),
    progress: typeof task.value?.metadata.progress === 'number' ? task.value.metadata.progress : null,
    route: taskRoute(),
    // Only a validated receipt can reattach an abandoned view, never a saved request alone.
    directImageReceipt: (options.family === 'moss' || options.family === 'anima') && task.value ? JSON.stringify([mediaSession, options.family, task.value.taskId]) : undefined,
  }), { cancel: options.onCancel ?? cancel }, () => !!request.value || !!task.value)
  // A kept-alive canvas disposes its engine scope before the route unmounts.
  if (tracked) onScopeDispose(tracked.detachBinding)
  return { task, request, settled, unresolved, accept, release, resolve,
    restore() {
      check()
      const saved = readTaskRequestDraft(options.slot)
      if (options.recoverDirect && options.recoverDirect.key !== saved?.key) throw new Error(tComposablesMedia('taskRequestIdentityChanged'))
      if (saved && (!options.kinds.includes(saved.kind) || saved.transport !== 'direct')) throw new Error(tComposablesMedia('taskWrongConnection'))
      request.value = options.recoverDirect ?? saved
      check()
      return request.value
    },
    async submit(kind: TaskRequestDraft['kind'], input: Record<string, unknown>, context?: Record<string, unknown>, details?: Record<string, unknown>, cancelled = () => false) {
      check(); if (options.recoverDirect || request.value || unresolved.value || !options.kinds.includes(kind)) throw new Error(tComposablesMedia('taskConfirmEnded'))
      const owned = newTaskRequestDraft(kind, input, false, context, details); owned.submitted = true; request.value = owned; task.value = null
      await persistBeforeSubmit(options.slot, owned, request, check); if (cancelled()) return
      await accepted(false)
    },
    async observe() {
      const value = await resolve(); if (!value) throw new Error(tComposablesMedia('taskOrigNotFound'))
      if (value.kind === 'anima' && imageTaskSettled(value) && (value.status !== 'succeeded' || value.resultAvailable)) return value
      const signal = options.readSignal?.() ?? options.signal
      await waitForDirectImageJob(options.family, value.taskId, signal, { timeoutMs: 11 * 60_000, immediate: true,
        update: job => { check(); accept(decode(job)) } })
      // A result can be readable before the final receipt confirms settlement.
      // Recheck only the accepted job for every direct family. Never resubmit or infer success from the image.
      if (!settled.value && request.value?.taskId === value.taskId) {
        const owned = request.value
        for (let attempt = 0; attempt < 6 && !settled.value; attempt++) {
          if (attempt > 0) {
            await new Promise<void>((resolve, reject) => {
              const stop = () => { clearTimeout(timer); signal.removeEventListener('abort', stop); reject(signal.reason) }
              const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, 250)
              signal.addEventListener('abort', stop, { once: true })
            })
          }
          const receipt = await apiClient.request<Record<string, unknown>>(jobPath(options.family, value.taskId),
            { signal, cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 15_000 })
          signal.throwIfAborted()
          guard(owned)
          const next = decode(imageJob(receipt, value.taskId), owned)
          accept(next)
          if (next.status !== 'succeeded' || !next.resultAvailable) break
        }
      }
      return task.value!
    },
    cancel,
    async load(id: string) {
      check()
      const job = imageJob(await apiClient.request(jobPath(options.family, id), { signal: options.signal, cachePolicy: 'bypass' }), id)
      check()
      // A previous canvas must not inherit the newer request's recipe or context.
      return decode(job, request.value?.taskId === id ? request.value : null)
    },
  }
}
