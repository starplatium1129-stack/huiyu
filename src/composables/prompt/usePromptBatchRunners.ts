import { runtimeFetch } from '../../platform/runtimeUrl.ts'
import { ApiClientError } from '@/api/client'
import { AcceptedTaskTerminalError, TaskSubmissionRejected } from '@/api/acceptedTaskOutcome'
import { DirectRequestRejected } from '@/api/directGenerationRequests'
import { fetchResultImage, waitForDirectImageJob } from '@/api/directImageJobs'
import { acceptDirectImageRequest } from '@/api/directImageRequests'
import { hasRuntimeTasks } from '../../api/runtimeTaskAuthority'
import { fetchRuntimeResult, getRuntimeTaskByKey, recoverRuntimeTaskRequest, runtimeResultPath, taskMessage, waitForRuntimeTask } from '@/api/runtimeTasks'
import { ArtworkSaveSupersededError, type GeneratedArtworkInput } from '@/application/artwork/artworkSaveInput'
import { getDesktopRuntime } from '@/platform/desktop/runtime'
import { registerMigrationArtworkSource } from '@/platform/web/migrationBarrier'
import { artworkRepository, type ArtworkRepository } from '@/storage/artworkRepository'
import { usePromptHistoryStore } from '@/stores/promptHistoryStore'
import type { usePromptBuilderStore } from '../../stores/promptBuilderStore.ts'
import type { AnimaJobMetadata } from '@/types/anima'
import type { HistoryEntry } from '@/types/promptHistory'
import type { PromptPlan } from '@/types/prompt'
import type { Scene } from '@/types/scene'
import type { SceneBlueprint, PopularCharacter } from '../../utils/popularContent.ts'
import { resolveModelProfile } from '@/utils/promptPolicy'
import { sameTempResultOwner, tempResultOwner, type TempResultOwner } from '@/utils/tempResult'
import { metadataFromJob } from '../generation/animaJobMetadata'
import { animaRequestPayload, type AnimaRequest } from '../generation/animaSessionContract'
import { createBatchDrawPlanStorage } from '../generation/batchDrawPlan'
import { nativeAnimaRequestBlocker } from '../generation/nativeAnimaCapabilities'
import type { useAnimaSession } from '../generation/useAnimaSession.ts'
import { useBatchDraw, type BatchDrawRunnerInput, type BatchDrawRunnerResult } from '../generation/useBatchDraw.ts'
import type { useLegacySdTasks, LegacySdObserveOptions } from '../generation/useLegacySdTasks.ts'
import type { SDQueueJob } from '../generation/useSDQueue.ts'
import { useTrackedTask } from '../useTaskCenter.ts'
import { batchHistoryFromMetadata, createPromptBatchRecipe, readPreparedBatch, runtimeBatchInput } from './promptBatchRecipe'
import type { usePromptAssembly } from './usePromptAssembly.ts'
import { ref } from 'vue'

type PromptBuilderStore = ReturnType<typeof usePromptBuilderStore>
type AnimaSession = ReturnType<typeof useAnimaSession>
type PromptAssembly = ReturnType<typeof usePromptAssembly>

interface BatchAnimaOptions {
  requestKey: string
  onAccepted?: (id: string) => void | Promise<void>
  onSubmitting?: () => void
  signal: AbortSignal
  resumeId?: string
  reconnect?: boolean
  family: 'anima' | 'krea2'
}

type BatchArtworkSource = { kind: 'task'; taskId: string } | { kind: 'image'; entry: GeneratedArtworkInput }
type PendingBatchSave = {
  source: BatchArtworkSource
  repository: ArtworkRepository
  authority: string
  owner?: TempResultOwner
  runtimeOwned: boolean
  preview?: Blob
  saved?: HistoryEntry
  admission?: BatchDrawRunnerInput['commitPrepared']
  flight?: Promise<HistoryEntry | null>
}

// Route disposal stops observation. Unarchived results keep their original
// request identity until this application session can finish saving them.
const pendingBatchSaves = new Map<string, PendingBatchSave>()
let releaseArtworkSource: (() => void) | undefined
const hasUndurableBatchSource = () => [...pendingBatchSaves.values()].some(pending => !pending.saved
  && pending.source.kind === 'image' && !(pending.runtimeOwned && pending.source.entry.taskId))

function updateArtworkSource() {
  if (hasUndurableBatchSource()) releaseArtworkSource ??= registerMigrationArtworkSource(hasUndurableBatchSource)
  else { releaseArtworkSource?.(); releaseArtworkSource = undefined }
}

function batchSaveAuthority() {
  const workspace = getDesktopRuntime().bootstrap?.runtime?.workspace
  return JSON.stringify([workspace?.workspaceId, workspace?.principalId])
}

const ownsPendingSave = (pending: Pick<PendingBatchSave, 'repository' | 'authority' | 'owner'>) => pending.repository === artworkRepository
  && pending.authority === batchSaveAuthority() && Boolean(pending.owner && sameTempResultOwner(pending.owner))

function pendingBatchImage(requestKey: string): Blob | null {
  const pending = pendingBatchSaves.get(requestKey)
  return pending && ownsPendingSave(pending) ? pending.source.kind === 'image' ? pending.source.entry.blob : pending.preview ?? null : null
}

async function persistBatchArtwork(input: BatchDrawRunnerInput, pending: PendingBatchSave,
  commit: (entry: GeneratedArtworkInput, repository: ArtworkRepository) => Promise<HistoryEntry | null>): Promise<BatchDrawRunnerResult> {
  const key = input.requestKey
  pendingBatchSaves.set(key, pending)
  updateArtworkSource()
  const changed = () => ({ ok: false, unresolved: true, pendingImage: true,
    error: '作品库身份已变化，原图和请求编号已保留；请回到原工作区继续入册' })
  if (!ownsPendingSave(pending)) return changed()
  // A remount waits for the old flight; it cannot authorize that worker with a new callback.
  if (pending.flight) await pending.flight
  if (!ownsPendingSave(pending)) return changed()
  if (!pending.saved) {
    pending.admission = input.commitPrepared
    const save = async () => {
      try {
        if (pending.source.kind === 'task') {
          const { persistTaskArtwork } = await import('./usePromptArtworkHistory')
          return await persistTaskArtwork(pending.source.taskId, 0, usePromptHistoryStore(), pending.repository, pending.authority)
        }
        pending.source.entry.pendingCommit ??= input.pendingCommit
        pending.source.entry.beforeAppend ??= async identity => {
          const admission = pending.admission
          if (!admission) throw new ArtworkSaveSupersededError(false)
          await admission(identity)
        }
        return await commit(pending.source.entry, pending.repository)
      } catch { return null } // Keep original bytes and identity for save-only recovery.
    }
    pending.flight = save().then(saved => {
      if (saved) { pending.saved = saved; updateArtworkSource() }
      return saved
    }).finally(() => { pending.flight = undefined; pending.admission = undefined })
    await pending.flight
  }
  const saved = pending.saved
  if (!ownsPendingSave(pending)) return changed()
  if (!saved) {
    // The task owns the original. Download only for an unsaved result's preview;
    // cancellation or a failed read must never discard its stable task identity.
    if (pending.source.kind === 'task' && !pending.preview) {
      try {
        const blob = await fetchRuntimeResult(runtimeResultPath(pending.source), input.signal)
        if (ownsPendingSave(pending)) pending.preview = blob
      } catch { /* The durable task remains recoverable without preview bytes. */ }
    }
    if (!ownsPendingSave(pending)) return changed()
    return { ok: false, unresolved: true, pendingImage: true, error: '图片已生成，入册失败；继续会重新保存，不重复出图' }
  }
  pendingBatchSaves.delete(key)
  updateArtworkSource()
  return { ok: true, historyId: saved.id, imageId: saved.image_id }
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const stop = () => { clearTimeout(timer); signal.removeEventListener('abort', stop); reject(new DOMException('停止查看', 'AbortError')) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
    signal.addEventListener('abort', stop, { once: true })
  })
}

/** Transport observes accepted tasks; page disposal only aborts its own reads. */
function createBatchAnimaTransport() {
  let observer: AbortController | null = null, disposed = false
  async function run(request: AnimaRequest, context: Record<string, unknown>, cancelled: () => boolean,
    report: ((message: string) => void) | undefined, options: BatchAnimaOptions): Promise<{ taskId: string } | { blob: Blob; seed?: number; metadata: AnimaJobMetadata }> {
    if (disposed) throw new DOMException('工作台已关闭', 'AbortError')
    observer = new AbortController()
    const signal = AbortSignal.any([observer.signal, options.signal])
    const payload = animaRequestPayload(request), selected = options.family
    try {
      signal.throwIfAborted()
      if (hasRuntimeTasks()) {
        const kind = selected === 'krea2' ? 'creative' : 'anima'
        const { submitRuntimeTask } = await import('../../api/runtimeTasks')
        signal.throwIfAborted()
        if (options.reconnect) throw new Error('原任务必须沿批次按键恢复入口查询，不能重新提交。')
        const task = await submitRuntimeTask(kind, payload, options.requestKey, context, { signal, onSubmitting: options.onSubmitting })
        await options.onAccepted?.(task.taskId)
        signal.throwIfAborted()
        const done = await waitForRuntimeTask(task.taskId, signal, value => report?.(taskMessage(value)))
        signal.throwIfAborted()
        return { taskId: done.taskId }
      }
      const family = selected === 'krea2' ? 'krea2' : 'anima'
      let submitted = Boolean(options.reconnect), jobId = options.resumeId
      const admissionDeadline = Date.now() + 120_000
      while (!jobId && Date.now() < admissionDeadline) {
        if (cancelled()) throw new DOMException('批量已停止', 'AbortError')
        try {
          jobId = (await acceptDirectImageRequest(family, payload, options.requestKey, {
            signal, resume: submitted,
            onSubmitting: () => { options.onSubmitting?.(); submitted = true },
          })).id
        } catch (error) {
          if (!(error instanceof DirectRequestRejected) || error.status !== 429) throw error
          submitted = false
          report?.('队列暂满，等待空位…可点停止结束等待')
          await pause(5000, signal)
        }
      }
      if (!jobId) throw new ApiClientError('队列持续繁忙，请稍后重试本项', { kind: 'http', status: 429 })
      await options.onAccepted?.(jobId)
      const job = await waitForDirectImageJob(family, jobId, signal, {
        timeoutMs: 10 * 60 * 1000,
        update: job => report?.(job.status === 'queued' ? '已接收，等待生成…' : '正在生成…'),
        reconnecting: () => report?.('连接暂时中断，正在重连同一任务…'),
      })
      const blob = await fetchResultImage(job.resultUrl, signal)
      const metadata = metadataFromJob(job, request, selected === 'krea2' ? 'krea2' : 'anima')
      return { blob, seed: metadata.seed, metadata }
    } finally { observer = null }
  }
  return { run, dispose() { disposed = true; observer?.abort() } }
}

/** Resume observes the original task, or fences an absent request before settling it. */
async function recoverBatchTask(input: BatchDrawRunnerInput): Promise<{ taskId: string }> {
  const task = await recoverRuntimeTaskRequest(input.requestKey, input.signal)
  await input.accepted(task.taskId)
  const done = await waitForRuntimeTask(task.taskId, input.signal, value => input.report?.(taskMessage(value)))
  input.signal.throwIfAborted()
  return { taskId: done.taskId }
}

/** Only a definite rejection or runtime-settled failure permits a later new attempt. */
async function batchFailure(input: BatchDrawRunnerInput, error: unknown, runtimeOwned: boolean): Promise<BatchDrawRunnerResult> {
  const message = error instanceof Error ? error.message : '生成状态暂时无法核对'
  if (error instanceof TaskSubmissionRejected && error.requestKey === input.requestKey) return { ok: false, cancelled: error.code === 'TASK_REQUEST_CANCELLED', error: message }
  if (error instanceof DirectRequestRejected) return { ok: false, cancelled: error.code === 'IMAGE_REQUEST_CANCELLED', error: message }
  if (!runtimeOwned) {
    if (error instanceof AcceptedTaskTerminalError && error.taskId === input.taskId) {
      return { ok: false, cancelled: error.status === 'cancelled', error: error.status === 'failed' ? message : undefined }
    }
    return { ok: false, unresolved: true, error: message }
  }
  try {
    const task = await getRuntimeTaskByKey(input.requestKey, input.signal)
    if (task) {
      await input.accepted(task.taskId)
      if (task.upstreamSettled && task.recoveryState !== 'unknown' && task.recoveryState !== 'interrupted') {
        if (task.status === 'cancelled') return { ok: false, cancelled: true }
        if (task.status === 'failed') return { ok: false, error: taskMessage(task) || message }
      }
    }
  } catch { /* Keep the stable request identity while the authority cannot be read. */ }
  return { ok: false, unresolved: true, error: message }
}

export interface PromptBatchRunnersDeps {
  pb: PromptBuilderStore
  sd: ReturnType<typeof useLegacySdTasks>
  negativePrompt: PromptAssembly['negativePrompt']
  animaState: AnimaSession['state']
  /** 历史 SD 批次仅通过原任务查询与收集结果。 */
  runJob: (job: Omit<SDQueueJob, 'id'>, opts?: LegacySdObserveOptions & { disableLora?: boolean }) => Promise<string | null>
  sceneBlueprints: () => SceneBlueprint[]
  scenes?: () => Scene[]
  currentPlan?: () => PromptPlan | null
  popularCharacters?: () => PopularCharacter[]
  currentBasePrompt?: () => string
  /** 绘图台当前完整编译出的实时提示词（含所有标签、镜头、光影、画面指令） */
  currentLivePrompt?: () => string
}

/**
 * 绘图页批量出图 runner 编排（支持「多场景蓝图」与「同词条多角色漫游」）。
 *
 * 调度与进度归 useBatchDraw，配方快照归 promptBatchRecipe；
 * 这里持有任务运输、恢复与历史记录入册。
 */
export function usePromptBatchRunners(deps: PromptBatchRunnersDeps) {
  const { pb, sd, runJob } = deps
  const animaTransport = createBatchAnimaTransport()
  const startError = ref('')
  const rejectStart = (message: string) => { startError.value = message; return false }
  let recipe: ReturnType<typeof createPromptBatchRecipe> | undefined
  const clone = <T,>(value: T): T => value == null ? value : JSON.parse(JSON.stringify(value)) as T
  function captureBatch() {
    recipe = createPromptBatchRecipe({
      source: {
        subject: pb.subject, char: pb.char, selections: pb.selections, manualTags: [...pb.manualTags],
        directorSources: pb.directorSources, loraMeta: pb.loraMeta,
        outfitOverride: pb.outfitOverride, activeScene: pb.activeScene, sceneBlueprints: pb.sceneBlueprints,
        emotionPrompt: pb.emotionPrompt, tags: pb.tags, artistStyleIds: pb.directorMode === 'pro' ? pb.artistStyleIds : [],
        colorMood: pb.colorMood, visualDescription: pb.visualDescription, projectId: pb.projectId,
        negativeCustom: pb.sdParams.negativeCustom,
      },
      characters: deps.popularCharacters?.() || pb.popularCharacters,
      blueprints: deps.sceneBlueprints(), scenes: deps.scenes?.(), sourcePlan: deps.currentPlan?.(), state: deps.animaState.value,
      profile: resolveModelProfile(pb.modelProfiles, deps.animaState.value.modelId, deps.animaState.value.family),
      negativePrompt: deps.negativePrompt.value,
    })
    return recipe
  }

  const pendingSaves = pendingBatchSaves
  let planOwner: { repository: typeof artworkRepository; authority: string; owner?: TempResultOwner } = { repository: artworkRepository, authority: batchSaveAuthority() }
  const checkPlanOwner = () => {
    planOwner.owner ??= tempResultOwner()
    if (!ownsPendingSave(planOwner)) throw new Error('批次所属作品库已变化，请回到原工作区继续；原计划未写入其他资料库')
  }
  const batchStorage = createBatchDrawPlanStorage()
  const batchDraw = useBatchDraw({
    runtimePlan: runtimeBatchInput,
    storage: {
      async write(plan) { checkPlanOwner(); await batchStorage.write(plan) },
      async clear() { checkPlanOwner(); await batchStorage.clear() },
      read() {
        if (planOwner.repository !== artworkRepository || planOwner.authority !== batchSaveAuthority()) throw new Error('批次资料来源已更换，请回到原工作区读取计划')
        const plan = batchStorage.read()
        planOwner.owner = plan?.owner
        if (plan?.version === 1) plan.jobs.forEach(job => { if (pendingSaves.has(job.requestKey)) { job.pendingImage = true; job.status = 'unknown' } })
        return plan
      },
    },
    prepare: input => {
      if (!recipe) throw new Error('批次参数快照尚未准备')
      return clone(recipe.prepare(input)) as unknown as Record<string, unknown>
    },
    onFlash: (message) => pb.flash(message),
    run: async (input) => {
      try { checkPlanOwner() }
      catch (error) { return { ok: false, unresolved: true, error: error instanceof Error ? error.message : String(error) } }
      const plan = readPreparedBatch(input.snapshot)
      if (!plan) return { ok: false, unresolved: input.reconnect, error: '原批次参数快照不可用；请核对任务中心中的原任务。' }
      if (hasRuntimeTasks() !== batchDraw.runtimeOwned()) return { ok: false, unresolved: true, error: '原批次生成环境已改变，请恢复原工作区后核对任务。' }
      const saved = pendingSaves.get(input.requestKey)
      if (saved) return persistBatchArtwork(input, saved, pb.commitHistoryEntry)
      const owner = { ...planOwner, runtimeOwned: batchDraw.runtimeOwned() }
      const save = (source: BatchArtworkSource) => persistBatchArtwork(input, { ...owner, source }, pb.commitHistoryEntry)
      try {
        if (input.pendingCommit) {
          const blob = await owner.repository.getImage(input.pendingCommit.entry.image_id!, input.signal)
          checkPlanOwner()
          if (!blob?.size) return { ok: false, unresolved: true, error: '原入册图片暂不可读，原记录与媒体身份已保留；不会重新生成' }
          return save({ kind: 'image', entry: { ...input.pendingCommit.entry, blob, pendingCommit: input.pendingCommit } })
        }
        if (input.reconnect && batchDraw.runtimeOwned()) {
          const result = await recoverBatchTask(input)
          return save({ kind: 'task', taskId: result.taskId })
        }
        if (plan.engine === 'sd') {
          if (!input.reconnect) return { ok: false, error: 'SD 新生成已退役；仅核对原批次中已接收的任务。' }
          if (input.reconnect && !input.taskId) return { ok: false, unresolved: true, error: '当前生成环境未提供可恢复的 SD 接收编号；请核对原任务，本批不会重新提交。' }
          let generationError: unknown
          const url = await runJob(plan.job, {
            disableLora: plan.disableLora, requestKey: input.requestKey, signal: input.signal,
            onAcceptedId: input.accepted, resumeId: input.taskId,
            onError: error => { generationError = error },
            onAccepted: task => input.accepted(task.taskId),
          })
          if (!url) return batchFailure(input, generationError || new Error(sd.errorMsg.value || 'SD 生成失败'), batchDraw.runtimeOwned())
          input.signal.throwIfAborted()
          const response = await runtimeFetch(url, { cache: 'no-store', signal: input.signal })
          if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw new Error('成片响应不是图片')
          const blob = await response.blob()
          return save({
            kind: 'image', entry: {
              ...plan.history, blob, seed: input.seed >= 0 ? input.seed : sd.resultSeed.value ?? undefined,
              ...(input.taskId && batchDraw.runtimeOwned() ? { taskId: input.taskId } : sd.resultTaskId?.value ? { taskId: sd.resultTaskId.value } : {}),
            },
          })
        }
        const nativeBlocker = !input.reconnect && deps.animaState.value.provider === 'native' && nativeAnimaRequestBlocker(deps.animaState.value.models, plan.request)
        if (nativeBlocker) return { ok: false, error: nativeBlocker }
        if (!input.reconnect) await input.admit()
        checkPlanOwner()
        const result = await animaTransport.run(plan.request, plan.context, () => batchDraw.cancelRequested.value, input.report, {
          requestKey: input.requestKey, onAccepted: input.accepted, signal: input.signal, resumeId: input.reconnect ? input.taskId : undefined,
          onSubmitting: input.submitting,
          reconnect: input.reconnect, family: plan.engine,
        })
        if ('taskId' in result) return save({ kind: 'task', taskId: result.taskId })
        return save({ kind: 'image', entry: { ...batchHistoryFromMetadata(plan, result.metadata), blob: result.blob, seed: result.seed } })
      } catch (error) {
        if (!input.taskId && !input.reconnect && batchDraw.cancelRequested.value && error instanceof Error && error.name === 'AbortError') return { ok: false, cancelled: true }
        return batchFailure(input, error, batchDraw.runtimeOwned())
      }
    },
  })

  const disposeBatch = batchDraw.dispose
  batchDraw.dispose = () => { animaTransport.dispose(); disposeBatch() }
  const resetBatch = batchDraw.reset
  batchDraw.reset = async () => {
    const keys = batchDraw.jobs.value.map(job => job.requestKey)
    await resetBatch()
    if (!batchDraw.jobs.value.length) { keys.forEach(key => pendingSaves.delete(key)); updateArtworkSource() }
  }

  /** 按场景蓝图启动批量出图 */
  async function onBatchStart(payload: { sceneIds: string[]; count: number }) {
    startError.value = ''
    if (batchDraw.running.value || batchDraw.resetting.value) return
    if (batchDraw.progress.value.unresolved) return rejectStart('请先核对本批已接收任务，再开启新计划。')
    const captured = captureBatch()
    try {
      const scenes = captured.sceneTargets(payload.sceneIds)
      if (!scenes.length) return rejectStart('所选场景没有可用的描述')
      const baseSeed = captured.selectedSeed()
      planOwner = { repository: artworkRepository, authority: batchSaveAuthority(), owner: tempResultOwner() }
      // The persisted transport lane is Anima; each prepared recipe retains its Anima/Krea family.
      const previousJobs = batchDraw.jobs.value
      await batchDraw.start(scenes, payload.count, baseSeed, '个场景', { engine: 'anima', runtimeOwned: hasRuntimeTasks() })
      return batchDraw.jobs.value !== previousJobs
    } finally {
      // Resume/retry use prepared job snapshots, not the captured catalog/editor graph.
      if (recipe === captured) recipe = undefined
    }
  }

  /** 按多角色启动批量漫游出图（相同词条，不同角色） */
  async function onBatchStartCharacters(payload: { characterIds: string[]; count: number; basePrompt?: string }) {
    startError.value = ''
    if (batchDraw.running.value || batchDraw.resetting.value) return
    if (batchDraw.progress.value.unresolved) return rejectStart('请先核对本批已接收任务，再开启新计划。')
    const captured = captureBatch()
    try {
      let targets: ReturnType<typeof captured.characterTargets>
      try { targets = captured.characterTargets(payload.characterIds, payload.basePrompt) }
      catch (error) { return rejectStart(error instanceof Error ? error.message : String(error)) }
      if (!targets.length) return rejectStart('所选角色无效')
      const baseSeed = captured.selectedSeed()
      planOwner = { repository: artworkRepository, authority: batchSaveAuthority(), owner: tempResultOwner() }
      const previousJobs = batchDraw.jobs.value
      await batchDraw.start(targets, payload.count, baseSeed, '位角色', { engine: 'anima', runtimeOwned: hasRuntimeTasks() })
      return batchDraw.jobs.value !== previousJobs
    } finally {
      if (recipe === captured) recipe = undefined
    }
  }

  /** 只重跑失败/已取消的张：自适应从场景蓝图或角色表恢复 */
  async function onRetryFailed() {
    if (batchDraw.running.value || batchDraw.resetting.value) return
    const failedJobs = batchDraw.jobs.value
      .filter(job => job.status === 'failed' || job.status === 'cancelled')
    if (!failedJobs.length) return

    await batchDraw.retryFailed()
  }

  useTrackedTask(() => ({ kind: 'batch', title: `批量出图 · ${batchDraw.progress.value.total} 张`, route: '/prompt-builder?taskCenter=batch', resultRoute: batchDraw.progress.value.succeeded ? '/gallery?batch=' + encodeURIComponent(String(batchDraw.jobs.value.filter(job => job.historyId != null).at(-1)?.historyId || '')) : undefined, status: batchDraw.running.value ? 'running' : !batchDraw.jobs.value.length ? 'idle' : batchDraw.progress.value.unresolved || batchDraw.progress.value.remaining ? 'interrupted' : batchDraw.progress.value.failed ? 'failed' : batchDraw.progress.value.cancelled ? 'cancelled' : 'succeeded', progress: batchDraw.progress.value.total ? batchDraw.progress.value.done / batchDraw.progress.value.total * 100 : null, message: `${batchDraw.jobs.value.find(job => job.status === 'running' || job.status === 'accepted')?.message || ''} ${batchDraw.progress.value.succeeded} 张成功 · ${batchDraw.progress.value.failed} 张失败 · ${batchDraw.progress.value.remaining} 张未执行 · ${batchDraw.progress.value.unresolved} 张待核对` }), { cancel: batchDraw.cancel, retry: () => batchDraw.progress.value.unresolved || batchDraw.progress.value.remaining ? batchDraw.resume() : onRetryFailed() })
  return { batchDraw, startError, onBatchStart, onBatchStartCharacters, onRetryFailed, pendingImage: pendingBatchImage }
}
