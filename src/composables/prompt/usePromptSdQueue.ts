import { getCurrentScope, onScopeDispose, nextTick, ref, watch } from 'vue'
import { usePromptBuilderStore, type HistoryEntry } from '@/stores/promptBuilderStore'
import { SD_PENDING_QUEUE_KEY, SD_QUEUE_SNAPSHOT_KEY } from '@/utils/storageKeys'
import type { SDErrorReport } from '@/utils/sdError'
import type { useLegacySdTasks, LegacySdObserveOptions } from '@/composables/generation/useLegacySdTasks'
import { useSDQueue, type SDQueueJob } from '@/composables/generation/useSDQueue'
import type { AnimaResultContext } from '@/types/anima'
import type { GeneratedArtworkInput } from '@/application/artwork/artworkSaveInput'
import { hasRuntimeTasks } from '@/api/runtimeTaskAuthority'
import { runtimeFetch } from '@/platform/runtimeUrl'
import { profileDraftStorage, profileLocalStorage as localStorage, profileRuntimeActive, writeProfileDraft } from '@/platform/web/profileStorage'
import type { RuntimeSdAttempt } from '@/composables/generation/legacySdTaskSession'

type PromptBuilderStore = ReturnType<typeof usePromptBuilderStore>
type SdResultSnapshot = Omit<SDQueueJob, 'id'> & { context: AnimaResultContext; taskId?: string }
type Checkpoint = () => Promise<void>

export interface PromptSdQueueDeps {
  pb: PromptBuilderStore
  sd: ReturnType<typeof useLegacySdTasks>
  /**
   * 旧任务结果写入冻结上下文；使用保存记录，跨页交接不读当前表单。
   */
  setResultContext?: (ctx: AnimaResultContext | null) => void
  /** Ephemeral presentation signal, emitted only for a newly completed generation. */
  onGenerated?: (url: string) => void
}

function assertQueueAuthority() {
  if (!profileRuntimeActive()) throw new Error('工作区队列尚未连接，请重新连接后再操作')
}

function decodePendingSdQueue(raw: string | null): SDQueueJob[] {
  if (!raw) return []
  const value = JSON.parse(raw)
  if (value?.version !== 1 || !Array.isArray(value.jobs) || value.jobs.some((job: SDQueueJob) =>
    !job || typeof job.id !== 'string' || typeof job.prompt !== 'string'
    || (job.attempt && (typeof job.attempt.key !== 'string' || !job.attempt.key || typeof job.attempt.submitted !== 'boolean')))) {
    throw new Error('已保存的队列无法读取，请保留窗口并检查工作区')
  }
  return value.jobs
}

function createPendingSdQueueStorage() {
  let observed: string | null = null
  return {
    read() { assertQueueAuthority(); observed = profileDraftStorage.getItem(SD_PENDING_QUEUE_KEY); return decodePendingSdQueue(observed) },
    async persist(jobs: readonly SDQueueJob[]) {
      assertQueueAuthority()
      // A profile refresh may advance its shared revision independently of this
      // page. Do not borrow that revision to overwrite a changed queue body.
      if (profileDraftStorage.getItem(SD_PENDING_QUEUE_KEY) !== observed) throw new Error('待处理队列已更新，请刷新窗口后重试')
      const next = JSON.stringify({ version: 1, jobs })
      const receipt = writeProfileDraft(SD_PENDING_QUEUE_KEY, next)
      observed = next
      await receipt.confirm()
    },
  }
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
  if (job.removeRequested) throw new Error('这项任务正在移出队列，请重试移出')
  if (job.attempt?.cancelRequested) await cancelPendingSdAttempt(job, save)
  if (!job.attempt?.submitted) throw new Error('SD 新生成已退役；未提交的旧项可移出，已接收项只查询原编号。')
  const attempt = job.attempt
  const { getRuntimeTaskByKey } = await import('@/api/runtimeTasks')
  const task = await getRuntimeTaskByKey(attempt.key)
  if (!task) throw new Error('上次提交尚未确认，已暂停；请先查询或移出这项任务，不会重复生成')
  return { key: attempt.key, task, cancel: () => cancelPendingSdAttempt(job, save) }
}

/** Called only after generation; these settings are a convenience, not the result record. */
async function rememberSdResult(job: Omit<SDQueueJob, 'id'>) {
  const { writeQuickCreate } = await import('@/utils/quickCreate')
  writeQuickCreate({
    checkpoint: job.checkpoint, sampler: job.sampler, scheduler: job.scheduler,
    cfg: job.cfg, steps: job.steps, size: job.size, hiresFix: job.hiresFix,
    hiresUpscaler: job.hiresUpscaler, hiresScale: job.hiresScale,
  })
}

/** The owner captures the submitted job and result seed before archiving. */
async function archiveSdResult(job: SdResultSnapshot, url: string,
  commit: (entry: GeneratedArtworkInput) => Promise<HistoryEntry | null>): Promise<HistoryEntry | null> {
  const response = await runtimeFetch(url)
  const contentType = response.headers.get('content-type') || ''
  if (!response.ok || !contentType.startsWith('image/')) throw new Error('成片响应不是图片')
  const blob = await response.blob()
  if (!blob.size) throw new Error('成片数据已失效')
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

  /**
   * 队列快照持久化（2026-08-30 UX 审计 P0-5）。
   *
   * 队列此前只活在 PromptBuilderView 作用域：离开页面（onUnmounted→dispose→
   * cancel）或刷新，pending 队列整组蒸发且无任何解释。现在 pending 任务实时
   * 落 localStorage，回到绘图页时恢复（置暂停，不自动开跑）；在途任务不保
   * 留——Web 在途请求由页面取消。桌面使用 workspace draft 保存任务意图与
   * 稳定请求身份；已接受任务仍由 runtime 持有，恢复只查询，不自动重发。
   */
  function readQueueSnapshot(): SDQueueJob[] {
    if (durable) {
      try { return queueStorage!.read() }
      catch (error) { queueReadError = error; pb.flash(error instanceof Error ? error.message : '队列暂时无法读取'); return [] }
    }
    try {
      const raw = localStorage.getItem(SD_QUEUE_SNAPSHOT_KEY)
      if (!raw) return []
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      return parsed.filter((job): job is SDQueueJob =>
        Boolean(job) && typeof job === 'object' && typeof (job as SDQueueJob).id === 'string')
    } catch { return [] }
  }

  function persistQueueSnapshot(jobs: readonly SDQueueJob[]) {
    if (durable) return
    try {
      if (!jobs.length) { localStorage.removeItem(SD_QUEUE_SNAPSHOT_KEY); return }
      localStorage.setItem(SD_QUEUE_SNAPSHOT_KEY, JSON.stringify(jobs))
    } catch { /* 快照写失败不阻断出图主链路 */ }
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
      void rememberSdResult(completedJob).catch(() => {})
    }
    return url
  }

  /**
   * 成片入册（直出 / 队列共用同一实现，2026-08-30 UX 审计 P0-8）。
   *
   * 此前只有队列与批量路径自动入册，直出成片要手点「保存快照」，忘点后
   * 切页即丢。抽出来后直出路径同样自动写历史，三条路径行为一致。
   */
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
            return { status: 'success-with-warning' as const, error: '生成完成，但成片未能入册；请从当前结果保存或重试。' }
          }
        } catch {
          return { status: 'success-with-warning' as const, error: '生成完成，但成片入册失败；请从当前结果保存或重试。' }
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
  })().catch(error => { sdQueue.pause(); pb.flash(error instanceof Error ? error.message : '取消尚未确认，请重试') })
  if (restoredCount > 0) {
    pb.flash(`已恢复 ${restoredCount} 个排队任务（已暂停，点「继续」逐张生成）`)
  }

  return {
    sdErrorReport,
    runJob,
    sdQueue,
    restoredCount,
  }
}
