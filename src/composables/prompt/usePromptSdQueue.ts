import { getCurrentScope, onScopeDispose, nextTick, ref, watch } from 'vue'
import { usePromptBuilderStore, type HistoryEntry } from '@/stores/promptBuilderStore'
import { createPendingSdQueueStorage, readWebQueue, saveWebQueue } from '@/storage/sdQueue'
import type { SDErrorReport, AnimaResultContext } from '@/types/anima'
import type { useLegacySdTasks, LegacySdObserveOptions, RuntimeSdAttempt } from '@/composables/generation/useLegacySdTasks'
import { useSDQueue, type SDQueueJob } from '@/composables/generation/useSDQueue'
import type { GeneratedArtworkInput } from '@/application/artwork/artworkSaveInput'
import { hasRuntimeTasks } from '@/platform/desktop/runtime'
import { runtimeFetch } from '@/platform/runtimeUrl'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

type PromptBuilderStore = ReturnType<typeof usePromptBuilderStore>
type SdResultSnapshot = Omit<SDQueueJob, 'id'> & { context: AnimaResultContext; taskId?: string }
type Checkpoint = () => Promise<void>

interface PromptSdQueueDeps {
  pb: PromptBuilderStore
  sd: ReturnType<typeof useLegacySdTasks>
  /**
   * 旧任务结果写入冻结上下文；使用保存记录，跨页交接不读当前表单。
   */
  setResultContext?: (ctx: AnimaResultContext | null) => void
  /** Ephemeral presentation signal, emitted only for a newly completed generation. */
  onGenerated?: (url: string) => void
}

async function cancelPendingSdAttempt(job: SDQueueJob, save: Checkpoint): Promise<void> {
  const attempt = job.attempt
  if (!attempt) return
  attempt.cancelRequested = true
  await save()
  const { cancelRuntimeTaskKey } = await import('@/api/runtimeTasks')
  const task = await cancelRuntimeTaskKey(attempt.key)
  // Another recovery may already have updated the saved row. A late receipt
  // cannot erase that row's current attempt.
  if (job.attempt?.key !== attempt.key) return
  // A null receipt acknowledges the original pre-acceptance cancellation fence.
  // A cleared legacy attempt cannot create a replacement identity.
  if (!task || (task.upstreamSettled && ['failed', 'cancelled'].includes(task.status))) delete job.attempt
  else attempt.cancelRequested = false
  await save()
}

async function removePendingSdJob(job: SDQueueJob, save: Checkpoint): Promise<void> {
  job.removeRequested = true
  await save()
  if (job.attempt?.submitted || job.attempt?.cancelRequested) {
    const { cancelRuntimeTaskKey } = await import('@/api/runtimeTasks')
    await cancelRuntimeTaskKey(job.attempt.key)
  }
  // The caller removes the row only after the cancellation intent is accepted.
  // A lost receipt leaves this marker available to replay the same DELETE.
}

async function preparePendingSdAttempt(job: SDQueueJob, save: Checkpoint): Promise<RuntimeSdAttempt> {
  if (job.removeRequested) throw new Error(tComposablesPrompt('psqRemovingRetry'))
  if (job.attempt?.cancelRequested) await cancelPendingSdAttempt(job, save)
  if (!job.attempt?.submitted) throw new Error(tComposablesPrompt('psqSdRetiredRemove'))
  const attempt = job.attempt
  const { getRuntimeTaskByKey } = await import('@/api/runtimeTasks')
  const task = await getRuntimeTaskByKey(attempt.key)
  if (!task) throw new Error(tComposablesPrompt('psqPrevUnconfirmedPaused'))
  return { key: attempt.key, task, cancel: () => cancelPendingSdAttempt(job, save) }
}

/** The owner captures the submitted job and result seed before archiving. */
async function archiveSdResult(job: SdResultSnapshot, url: string,
  commit: (entry: GeneratedArtworkInput) => Promise<HistoryEntry | null>): Promise<HistoryEntry | null> {
  const response = await runtimeFetch(url)
  const contentType = response.headers.get('content-type') || ''
  if (!response.ok || !contentType.startsWith('image/')) throw new Error(tComposablesPrompt('pbrunNotImageResponse'))
  const blob = await response.blob()
  if (!blob.size) throw new Error(tComposablesPrompt('psqOutputDataExpired'))
  const history = JSON.parse(JSON.stringify(job.context.history || {})) as Partial<HistoryEntry>
  return commit({
    taskId: job.taskId,
    context: job.context, blob, seed: job.seed,
    size: job.size, negative: job.negative, prompt: job.prompt,
    story: job.story, scene: job.sceneId ?? null, sceneTitle: job.sceneTitle || undefined,
    hiresFix: job.hiresFix, hiresScale: job.hiresScale, hiresUpscaler: job.hiresUpscaler,
    hiresSteps: job.hiresSteps, hiresDenoise: job.denoisingStrength, faceDetailer: job.faceDetailer,
    ...history,
  })
}

/** Restores and observes legacy SD identities; archives frozen results without new admission. */
export function usePromptSdQueue(deps: PromptSdQueueDeps) {
  const { pb, sd } = deps

  const sdErrorReport = ref<SDErrorReport | null>(null)
  const durable = hasRuntimeTasks()
  const queueStorage = durable ? createPendingSdQueueStorage() : null
  let disposed = false, queueReadError: unknown = null
  let diagnosticRevision = 0
  if (getCurrentScope()) onScopeDispose(() => { disposed = true })

  /** Desktop checkpoints preserve the original task identity; restoration never resubmits. */
  function readQueueSnapshot(): SDQueueJob[] {
    if (durable) {
      try { return queueStorage!.read() }
      catch (error) { queueReadError = error; pb.flash(error instanceof Error ? error.message : tComposablesPrompt('psqQueueReadFailed')); return [] }
    }
    return readWebQueue()
  }

  function persistQueueSnapshot(jobs: readonly SDQueueJob[]) {
    if (durable) return
    saveWebQueue(jobs)
  }
  // Preserve result facts independently of the current form and later results.
  const completedJobs = new WeakMap<Omit<SDQueueJob, 'id'>, SdResultSnapshot>()
  function jobResultContext(job: Omit<SDQueueJob, 'id'>): AnimaResultContext {
    return {
      ...job.context, characterId: '', outfitId: null, blueprintId: null,
      sceneId: job.sceneId ?? null, story: job.story, char: job.char,
      history: {
        ...job.context?.history, sceneTitle: job.sceneTitle || null,
        engine: 'sd', model: job.checkpoint, cfg: job.cfg, steps: job.steps,
        sampler: job.sampler, scheduler: job.scheduler, size: job.size,
        lora: job.lora || null,
        negative: job.negative, hiresFix: job.hiresFix, hiresScale: job.hiresScale,
        hiresUpscaler: job.hiresUpscaler, hiresSteps: job.hiresSteps,
        hiresDenoise: job.denoisingStrength, faceDetailer: job.faceDetailer,
      },
    }
  }

  /** Observe an existing task and freeze its original result facts for archival. */
  async function runJob(job: Omit<SDQueueJob, 'id'>, opts: LegacySdObserveOptions & { disableLora?: boolean } = {}) {
    // Recovery edits and later form/queue mutations must not rewrite result facts.
    const submitted = JSON.parse(JSON.stringify(job)) as Omit<SDQueueJob, 'id'>
    if (opts.disableLora) {
      submitted.prompt = submitted.prompt.replace(/<lora:[^>]+>\s*,?\s*/gi, '').trim().replace(/,\s*$/, '')
      submitted.lora = undefined
    }
    let context = jobResultContext(submitted)
    const url = await sd.observe({
      prompt: submitted.prompt, lora: submitted.lora, steps: submitted.steps,
      hr_fix: submitted.hiresFix, hr_second_pass_steps: submitted.hiresSteps,
    }, opts)

    if (url) {
      if (sd.resultTaskId?.value && sd.resultContext?.value) context = JSON.parse(JSON.stringify(sd.resultContext.value)) as AnimaResultContext
      // Zero is a valid seed; failed attempts must not reuse an old display seed.
      if (sd.resultSeed.value !== null) pb.sdParams.seed = sd.resultSeed.value
      const loras = sd.lastLoras.value.map(lora => ({ ...lora }))
      context.history = {
        ...context.history, seed: sd.resultSeed.value ?? undefined,
        loras, loraId: loras[0]?.id ?? null, loraStrength: loras[0]?.strength ?? null,
      }
      const completedJob: SdResultSnapshot = { ...submitted, context, seed: sd.resultSeed.value ?? -1, taskId: sd.resultTaskId?.value || undefined }
      // The view receives its own context; its edits cannot mutate archive input.
      completedJobs.set(job, JSON.parse(JSON.stringify(completedJob)) as SdResultSnapshot)
      deps.setResultContext?.(context)
      deps.onGenerated?.(url)
      // Best-effort recent settings must not turn a successful image into a failure.
    }
    return url
  }

  /** Direct and queued results both archive the frozen job context. */
  async function commitJobResult(job: Omit<SDQueueJob, 'id'>, url: string): Promise<HistoryEntry | null> {
    const completed = completedJobs.get(job)
    const context = completed?.context ?? jobResultContext(job)
    const seed = completed ? completed.seed : context.history?.seed ?? sd.resultSeed.value ?? -1
    const snapshot: SdResultSnapshot = { ...(completed ?? job), context, seed }
    return archiveSdResult(snapshot, url, pb.commitHistoryEntry)
  }

  const sdQueue: ReturnType<typeof useSDQueue> = useSDQueue({
    isBusy: () => sd.generating.value,
    onFlash: (m) => { if (!disposed) pb.flash(m) },
    ...(durable ? {
      persist: async (jobs: readonly SDQueueJob[]) => {
        if (queueReadError) throw queueReadError
        await queueStorage!.persist(jobs)
      },
      beforeRemove: async (job: SDQueueJob) => {
        if (!disposed) await removePendingSdJob(job, sdQueue.checkpoint)
      },
    } : {}),
    run: async (job) => {
      const diagnostic = ++diagnosticRevision
      let attempt: RuntimeSdAttempt | undefined
      if (durable) {
        if (disposed) return { status: 'cancelled' as const }
        attempt = await preparePendingSdAttempt(job, sdQueue.checkpoint)
      }
      if (disposed) return { status: 'cancelled' as const }
      const url = await runJob(job, { attempt })
      if (url) {
        sdErrorReport.value = null
        // 队列产出自动入册，避免跑完一批还要手点保存
        try {
          const saved = await commitJobResult(job, url)
          if (!saved) {
            return { status: 'success-with-warning' as const, error: tComposablesPrompt('psqCompletedArchiveMissing') }
          }
        } catch {
          return { status: 'success-with-warning' as const, error: tComposablesPrompt('psqCompletedArchiveFailed') }
        }
        return { status: 'success' as const }
      }
      const err = sd.errorMsg.value
      if (!err) return { status: 'cancelled' as const }
      // Classification must not delay failure delivery while its chunk loads.
      void import('@/utils/sdError').then(({ classifySDError }) => {
        if (!disposed && diagnostic === diagnosticRevision && sd.errorMsg.value === err)
          sdErrorReport.value = classifySDError({ message: err })
      }).catch(() => { /* Keep the original failure when optional feedback is unavailable. */ })
      return { status: 'failure' as const, error: err }
    },
  })

  // Direct generation shares the SD runner with queued jobs. Enqueue may have
  // yielded while it was busy; resume only after its result context is captured.
  // Watch cleanup also prevents a deferred wake after the page scope is disposed.
  watch(sd.generating, async (busy, _previous, onCleanup) => {
    if (busy) return
    let cancelled = false
    onCleanup(() => { cancelled = true })
    await nextTick()
    if (!cancelled) void sdQueue.process()
  })

  // ── 队列快照接线（声明顺序见上方 readQueueSnapshot 处的说明）──────────
  // 队列变化实时落盘；挂载时把上次离开/刷新残留的 pending 任务灌回队列并置
  // 暂停，让用户确认面板状态后再手动「继续」。
  if (!durable) watch(() => sdQueue.queue.value, jobs => persistQueueSnapshot(jobs), { deep: true })

  /**
   * 本次挂载从快照恢复的任务数（P0-5）。对外暴露是为了让队列面板能解释
   * 「为什么一进来就是暂停」——否则用户看到一个暂停着的队列，既不知道这批
   * 任务是哪来的，也不知道该不该直接点继续。
   */
  const restoredJobs = readQueueSnapshot()
  const restoredCount = sdQueue.restore(restoredJobs)
  if (queueReadError) sdQueue.pause()
  if (durable) void (async () => {
    // These are already-recorded user cancellations, never an unload policy.
    for (const job of restoredJobs) {
      if (disposed) return
      if (job.removeRequested) await sdQueue.remove(job.id)
      else if (job.attempt?.cancelRequested) {
        await cancelPendingSdAttempt(job, sdQueue.checkpoint)
      }
    }
  })().catch(error => { sdQueue.pause(); pb.flash(error instanceof Error ? error.message : tComposablesPrompt('psqCancelUnconfirmed')) })
  if (restoredCount > 0) {
    pb.flash(tComposablesPrompt('psqRestoredPaused', { count: restoredCount }))
  }

  return {
    sdErrorReport,
    runJob,
    sdQueue,
    restoredCount,
  }
}
