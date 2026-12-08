import { BATCH_DRAW_PLAN_KEY } from '@/utils/storageKeys'
import { profileDraftStorage, writeProfileDraft } from '@/platform/web/profileStorage'
import { computed, readonly, ref } from 'vue'
import { TaskSubmissionRejected } from '@/application/artwork/taskResultIdentity'
import {
  ArtworkSaveSupersededError, type ArtworkCommitIdentity, isArtworkCommitIdentity,
} from '@/application/artwork/artworkSaveInput'
import { sameTempResultOwner, tempResultOwner, type TempResultOwner } from '@/utils/tempResult'
import { imageBatchRequest, type RuntimeImageBatch, type RuntimeImageBatchInput } from '@/api/runtimeTasks'

export interface BatchDrawPlan {
  version: 1
  createdAt: number
  engine: 'sd' | 'anima'
  runtimeOwned: boolean
  backendId?: string
  owner?: TempResultOwner
  targets: BatchTargetItem[]
  jobs: BatchDrawJob[]
}
interface BatchDrawPlanStorage {
  read(): BatchDrawPlan | BatchDrawReference | null
  write(plan: BatchDrawPlan | BatchDrawReference): Promise<void>
  clear(): Promise<void>
}
/** Written only after the authority acknowledged the complete original plan. */
interface BatchDrawReference {
  version: 2
  createdAt: number
  engine: 'anima'
  runtimeOwned: true
  backendId: string
  owner: TempResultOwner
}
const statuses = new Set(['pending', 'running', 'accepted', 'unknown', 'succeeded', 'failed', 'cancelled'])
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** Planning snapshots hold frozen input and request identities, never runtime task records or Blob URLs. */
function parseBatchDrawPlan(value: unknown): BatchDrawPlan | BatchDrawReference | null {
  if (record(value) && value.version === 2) {
    if (value.runtimeOwned !== true || value.engine !== 'anima' || !Number.isFinite(value.createdAt)
      || typeof value.backendId !== 'string' || !/^[0-9a-f-]{36}$/.test(value.backendId)
      || !record(value.owner) || value.owner.kind !== 'workspace'
      || typeof value.owner.workspaceId !== 'string' || typeof value.owner.principalId !== 'string') return null
    return { version: 2, createdAt: value.createdAt as number, engine: 'anima', runtimeOwned: true, backendId: value.backendId,
      owner: { kind: 'workspace', workspaceId: value.owner.workspaceId, principalId: value.owner.principalId } }
  }
  if (!record(value) || value.version !== 1 || !['sd', 'anima'].includes(String(value.engine))
    || typeof value.runtimeOwned !== 'boolean' || typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)
    || !Array.isArray(value.targets) || !Array.isArray(value.jobs) || !value.jobs.length) return null
  if (value.owner !== undefined && (!record(value.owner) || !(value.owner.kind === 'web' && typeof value.owner.origin === 'string'
    || value.owner.kind === 'workspace' && typeof value.owner.workspaceId === 'string' && typeof value.owner.principalId === 'string'))) return null
  const targets = value.targets.filter((target): target is unknown & BatchTargetItem => record(target)
    && typeof target.id === 'string' && typeof target.title === 'string'
    && (target.kind === 'scene' || target.kind === 'character'))
  if (targets.length !== value.targets.length || new Set(targets.map(target => target.id)).size !== targets.length) return null
  const targetIds = new Set(targets.map(target => target.id))
  const jobs = value.jobs.filter((job): job is unknown & BatchDrawJob => record(job) && typeof job.id === 'string'
    && typeof job.requestKey === 'string' && /^[\w-]{1,160}$/.test(job.requestKey)
    && typeof job.sceneId === 'string' && targetIds.has(job.sceneId) && typeof job.sceneTitle === 'string'
    && typeof job.seed === 'number' && Number.isFinite(job.seed) && Number.isInteger(job.variant) && Number(job.variant) >= 0
    && statuses.has(String(job.status)) && (job.taskId === undefined || typeof job.taskId === 'string')
    && (job.imageId === undefined || typeof job.imageId === 'string')
    && (job.historyId === undefined || typeof job.historyId === 'string' || typeof job.historyId === 'number' && Number.isFinite(job.historyId))
    && (job.snapshot === undefined || record(job.snapshot)) && (job.submitted === undefined || typeof job.submitted === 'boolean')
    && (job.pendingCommit === undefined || isArtworkCommitIdentity(job.pendingCommit)))
  if (jobs.length !== value.jobs.length || new Set(jobs.map(job => job.id)).size !== jobs.length
    || new Set(jobs.map(job => job.requestKey)).size !== jobs.length) return null
  return {
    version: 1, createdAt: value.createdAt, engine: value.engine as BatchDrawPlan['engine'], runtimeOwned: value.runtimeOwned,
    ...(typeof value.backendId === 'string' && /^[0-9a-f-]{36}$/.test(value.backendId) ? { backendId: value.backendId } : {}),
    owner: value.owner as TempResultOwner | undefined,
    targets: JSON.parse(JSON.stringify(targets)) as BatchTargetItem[],
    jobs: jobs.map(job => {
      const { resultUrl: _url, message: _message, pendingImage: _pending, ...saved } = job as BatchDrawJob & { resultUrl?: unknown }
      return { ...JSON.parse(JSON.stringify(saved)) as BatchDrawJob, status: ['running', 'accepted'].includes(job.status) ? job.submitted === false ? 'pending' : 'unknown' : job.status }
    }),
  }
}

export function createBatchDrawPlanStorage(): BatchDrawPlanStorage {
  return {
    read() {
      const raw = profileDraftStorage.getItem(BATCH_DRAW_PLAN_KEY)
      if (!raw) return null
      const plan = parseBatchDrawPlan(JSON.parse(raw))
      if (!plan) throw new Error('上次批次计划格式无效，未恢复或重新提交任务。')
      return plan
    },
    async write(plan) {
      if (plan.owner && !sameTempResultOwner(plan.owner)) throw new Error('批次所属资料来源已变化，原计划已保留')
      const saved = plan.version === 2 ? plan : { ...plan, jobs: plan.jobs.map(({ pendingImage: _pending, message: _message, ...job }) => job) }
      // The stable identity must be durable before admitting a model request.
      await writeProfileDraft(BATCH_DRAW_PLAN_KEY, JSON.stringify(saved)).confirm()
    },
    async clear() { await writeProfileDraft(BATCH_DRAW_PLAN_KEY, null).confirm() },
  }
}

export interface BatchTargetItem {
  id: string
  title: string
  prose?: string
  subtitle?: string
  avatarUrl?: string
  kind?: 'scene' | 'character'
  characterId?: string
}
type BatchEngine = 'sd' | 'anima'
export interface BatchDrawJob {
  id: string
  requestKey: string
  taskId?: string
  sceneId: string
  sceneTitle: string
  subtitle?: string
  avatarUrl?: string
  kind?: 'scene' | 'character'
  seed: number
  variant: number
  status: 'pending' | 'running' | 'accepted' | 'unknown' | 'succeeded' | 'failed' | 'cancelled'
  error?: string
  message?: string
  historyId?: string | number
  imageId?: string
  pendingImage?: boolean
  snapshot?: Record<string, unknown>
  submitted?: boolean
  pendingCommit?: ArtworkCommitIdentity
}
export interface BatchDrawRunnerInput {
  scene: BatchTargetItem
  seed: number
  variant: number
  requestKey: string
  taskId?: string
  reconnect: boolean
  snapshot?: Record<string, unknown>
  signal: AbortSignal
  report?: (message: string) => void
  submitting: () => void
  accepted: (taskId: string) => Promise<void>
  admit: () => Promise<void>
  pendingCommit?: ArtworkCommitIdentity
  commitPrepared: (pending: ArtworkCommitIdentity) => Promise<void>
}
export interface BatchDrawRunnerResult {
  ok: boolean
  cancelled?: boolean
  unresolved?: boolean
  error?: string
  historyId?: string | number
  imageId?: string
  pendingImage?: boolean
}
interface BatchDrawRunOptions {
  run: (input: BatchDrawRunnerInput) => Promise<BatchDrawRunnerResult>
  prepare?: (input: BatchDrawRunnerInput) => Record<string, unknown>
  runtimePlan: (plan: BatchDrawPlan) => RuntimeImageBatchInput
  storage?: BatchDrawPlanStorage
  onFlash?: (message: string) => void
}

/** Serial plan controller. Page disposal stops observation, never cancels accepted runtime tasks. */
export function useBatchDraw({ run, prepare, runtimePlan, storage, onFlash = () => {} }: BatchDrawRunOptions) {
  const jobs = ref<BatchDrawJob[]>([]), running = ref(false), cancelRequested = ref(false)
  const restored = ref(false), storageError = ref(''), engine = ref<BatchEngine>('anima')
  const resetting = ref(false)
  let targets = new Map<string, BatchTargetItem>(), createdAt = 0, runtimeOwned = false
  let owner: TempResultOwner | undefined, unreadable = false
  let disposed = false, observer: AbortController | null = null
  let activeJobId = '', submissionStarted = false
  let persistenceTail = Promise.resolve()
  let backendId: string | undefined, remoteTimer: ReturnType<typeof setTimeout> | undefined
  let remoteRead: AbortController | null = null
  let remoteCommand: AbortController | null = null
  const pendingRemotePause = ref(false)
  const remoteUnverified = ref(false)
  const REMOTE_DISCONNECT_THRESHOLD = 3
  let remoteConsecutiveFailures = 0
  let remoteRevision = 0
  let backendAccepted = false, referenceSaved = false
  function applyRemote(plan: RuntimeImageBatch) {
    if (disposed || plan.id !== backendId) return
    if (remoteUnverified.value ? plan.revision < remoteRevision : plan.revision <= remoteRevision) return
    remoteRevision = plan.revision
    remoteConsecutiveFailures = 0
    remoteUnverified.value = false
    backendAccepted = true
    jobs.value = structuredClone(plan.jobs)
    running.value = plan.state === 'running' || plan.jobs.some(job => ['running','accepted'].includes(job.status))
    cancelRequested.value = plan.state === 'paused'
    storageError.value = plan.error || ''
    if (!referenceSaved) void persist().then(saved => { if (saved && plan.revision === remoteRevision && !disposed) storageError.value = plan.error || '' })
  }
  async function observeRemote() {
    if (!backendId || disposed || remoteRead) return
    const controller = new AbortController(); remoteRead = controller
    try {
      checkOwner()
      const plan = await imageBatchRequest(backendId, undefined, undefined, controller.signal)
      remoteConsecutiveFailures = 0
      if (plan) applyRemote(plan)
      else { remoteUnverified.value = false; running.value = false; storageError.value = '批次尚未接收，可点“继续剩余”重新交接原计划'; }
    } catch (error) {
      if (!disposed && !controller.signal.aborted) {
        remoteConsecutiveFailures += 1
        storageError.value = error instanceof Error ? error.message : '后台批次暂不可读取，原计划已保留'
        if (remoteConsecutiveFailures >= REMOTE_DISCONNECT_THRESHOLD) {
          remoteUnverified.value = true
          running.value = false
          jobs.value.forEach(job => {
            if (job.status === 'running' || job.status === 'accepted') job.status = 'unknown'
          })
        }
      }
    }
    finally { remoteRead = null; if (!disposed && backendId) remoteTimer = setTimeout(() => { void observeRemote() }, running.value ? 2000 : 8000) }
  }
  async function controlRemote(action: 'pause' | 'resume' | 'retry') {
    const id = backendId
    if (!id || disposed || remoteCommand) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
    const current = () => !disposed && backendId === id && remoteCommand === controller
    remoteCommand = controller
    pendingRemotePause.value = action === 'pause'
    try {
      checkOwner()
      const existing = await imageBatchRequest(id, undefined, undefined, signal)
      if (!current()) return
      if (!existing && backendAccepted) throw new Error('后台已确认的批次暂不可读取，请恢复原工作区或备份后重试')
      if (!existing && action === 'pause') { storageError.value = '批次尚未接收，请先核对原计划'; return }
      if (existing && action === 'resume' && remoteUnverified.value
        && (existing.state === 'running' || existing.jobs.some(job => ['running', 'accepted'].includes(job.status)))) {
        applyRemote(existing)
        return
      }
      const plan = await imageBatchRequest(id, existing ? action : 'create', existing ? undefined : runtimePlan(snapshot()), signal)
      if (current() && plan) applyRemote(plan)
    } catch (error) {
      if (current()) storageError.value = error instanceof Error ? error.message : '批次操作尚未确认，请重新读取原批次'
    } finally {
      if (remoteCommand === controller) { remoteCommand = null; pendingRemotePause.value = false }
    }
  }
  const checkOwner = () => { if (owner && !sameTempResultOwner(owner)) throw new Error('原批次所属资料来源已变化，请恢复原连接') }
  const progress = computed(() => {
    const count = (status: BatchDrawJob['status']) => jobs.value.filter(job => job.status === status).length
    const succeeded = count('succeeded'), failed = count('failed'), cancelled = count('cancelled')
    const baseUnresolved = count('unknown') + count('accepted')
    const unresolved = remoteUnverified.value && baseUnresolved === 0
      ? Math.max(1, jobs.value.length - (succeeded + failed + cancelled))
      : baseUnresolved
    const remaining = count('pending') + jobs.value.filter(job => job.status === 'cancelled' && !job.taskId && job.submitted === false).length
    return { total: jobs.value.length, done: succeeded + failed + cancelled, succeeded, failed, cancelled, unresolved, remaining }
  })

  function snapshot(): BatchDrawPlan {
    return JSON.parse(JSON.stringify({ version: 1, createdAt, engine: engine.value, runtimeOwned, backendId, owner, targets: [...targets.values()], jobs: jobs.value })) as BatchDrawPlan
  }
  async function persist(): Promise<boolean> {
    if (!storage) return true
    const plan: BatchDrawPlan | BatchDrawReference = backendAccepted && backendId && owner
      ? { version: 2, createdAt, engine: 'anima', runtimeOwned: true, backendId, owner: { ...owner } }
      : snapshot()
    const write = persistenceTail.then(() => storage.write(plan))
    persistenceTail = write.then(() => {}, () => {})
    try { await write; if (plan.version === 2 && backendId === plan.backendId) referenceSaved = true; storageError.value = ''; return true }
    catch (error) { storageError.value = error instanceof Error ? error.message : '批次计划尚未保存'; onFlash(storageError.value); return false }
  }
  function restorePlan() {
    try {
      const plan = storage?.read()
      if (plan) {
        if (plan.version === 1) { jobs.value = plan.jobs; targets = new Map(plan.targets.map(target => [target.id, target])) }
        else { backendAccepted = true; referenceSaved = true }
        engine.value = plan.engine; createdAt = plan.createdAt; runtimeOwned = plan.runtimeOwned; backendId = plan.backendId; owner = plan.owner; restored.value = true
      }
      unreadable = false; storageError.value = ''
    } catch (error) { unreadable = true; storageError.value = error instanceof Error ? error.message : '上次批次计划暂时无法读取' }
  }
  restorePlan()
  if (backendId) { running.value = true; void observeRemote() }

  function runnerInput(job: BatchDrawJob, reconnect: boolean): BatchDrawRunnerInput {
    const input: BatchDrawRunnerInput = {
      scene: { ...targets.get(job.sceneId)! }, seed: job.seed, variant: job.variant,
      requestKey: job.requestKey, taskId: job.taskId, snapshot: job.snapshot, reconnect,
      signal: observer!.signal,
      submitting: () => { input.signal.throwIfAborted(); checkOwner(); submissionStarted = true },
      admit: async () => {
        input.signal.throwIfAborted()
        job.submitted = true
        if (!await persist()) throw new Error('请求身份尚未写稳，尚未提交；请恢复连接后查询原请求')
        input.signal.throwIfAborted()
        checkOwner()
      },
      pendingCommit: job.pendingCommit,
      commitPrepared: async pending => {
        if (disposed) throw new ArtworkSaveSupersededError(false)
        checkOwner()
        job.pendingCommit = JSON.parse(JSON.stringify(pending)) as ArtworkCommitIdentity
        input.pendingCommit = job.pendingCommit
        if (!await persist()) throw new Error('原入册身份尚未写稳，图片和请求已保留')
        if (disposed) throw new ArtworkSaveSupersededError(false)
        checkOwner()
      },
      report: message => { if (!disposed) job.message = message },
      accepted: async taskId => {
        if (disposed) return
        input.taskId = taskId
        submissionStarted = true
        job.taskId = taskId; job.status = 'accepted'
        if (!await persist()) throw new Error('任务已接收，计划更新尚未保存；请先恢复资料连接。')
      },
    }
    return input
  }

  async function execute(list: BatchDrawJob[], message: string): Promise<void> {
    if (running.value || resetting.value || disposed || !list.length) return
    running.value = true; cancelRequested.value = false; observer = new AbortController()
    onFlash(message)
    try {
      for (const job of list) {
        if (disposed || cancelRequested.value) break
        activeJobId = job.id; submissionStarted = false
        const reconnect = job.submitted !== false && (job.status === 'unknown' || job.status === 'accepted')
        if (engine.value === 'sd' && !reconnect) {
          job.status = 'failed'; job.error = 'SD 新生成已退役；未提交项已保留，不能创建替代任务。'
          if (!await persist()) break
          continue
        }
        job.status = reconnect ? 'unknown' : 'running'; job.error = undefined
        if (storage && !await persist()) { if (!reconnect) job.status = 'pending'; break }
        if (disposed) break
        // Stop may arrive while the request identity is being saved, before any admission.
        if (cancelRequested.value && !reconnect) { job.status = 'cancelled'; break }
        let result: BatchDrawRunnerResult
        try { result = await run(runnerInput(job, reconnect)) }
        catch (error) {
          const rejected = error instanceof TaskSubmissionRejected && error.requestKey === job.requestKey
          result = { ok: false, cancelled: rejected && error.code === 'TASK_REQUEST_CANCELLED', unresolved: runtimeOwned && !rejected, error: error instanceof Error ? error.message : String(error) }
        }
        if (disposed && result.historyId == null) break
        if (result.historyId != null) job.historyId = result.historyId
        if (result.imageId) job.imageId = result.imageId
        job.pendingImage = result.pendingImage === true
        job.status = result.unresolved ? 'unknown' : result.cancelled ? 'cancelled' : result.ok ? 'succeeded' : 'failed'
        job.error = result.ok || result.cancelled ? undefined : result.error || '生成失败'
        if (!await persist() || result.unresolved || disposed) break
      }
      if (cancelRequested.value && !disposed) {
        jobs.value.filter(job => job.status === 'pending').forEach(job => { job.status = 'cancelled' })
        await persist()
      }
    } finally { running.value = false; observer = null; activeJobId = ''; submissionStarted = false }
    if (disposed) return
    const { total, succeeded, failed, cancelled, remaining, unresolved } = progress.value
    onFlash(unresolved ? '批次已暂停：先核对已接收任务，再继续剩余项。' : remaining
      ? `批次已暂停：${succeeded} 张成功，${remaining} 张未执行`
      : failed || cancelled ? `批量结束：${succeeded}/${total} 张成功，${failed} 张失败，${cancelled} 张已取消` : `批量完成：${succeeded}/${total} 张全部入册`)
  }

  async function start(items: BatchTargetItem[], count: number, baseSeed: number, unitLabel = '个项目',
    planOptions: { engine?: Exclude<BatchEngine, 'sd'>; runtimeOwned?: boolean } = {}): Promise<void> {
    if (running.value || resetting.value || disposed || remoteCommand || !items.length) return
    if (unreadable) { restorePlan(); if (unreadable) { onFlash(storageError.value); return } }
    if (planOptions.engine && planOptions.engine !== 'anima') { onFlash('SD 新生成已退役，请使用当前 Anima/Krea 2 配方'); return }
    if (progress.value.unresolved) { onFlash('请先核对本批已接收任务，再开启新计划。'); return }
    backendId = undefined; backendAccepted = false; referenceSaved = false; remoteRevision = 0; remoteConsecutiveFailures = 0; remoteUnverified.value = false; remoteRead?.abort()
    if (remoteTimer) clearTimeout(remoteTimer)
    targets = new Map(items.map(item => [item.id, { ...item }]))
    try { owner = tempResultOwner() } catch (error) { onFlash(error instanceof Error ? error.message : String(error)); return }
    createdAt = Date.now(); engine.value = planOptions.engine || 'anima'; runtimeOwned = planOptions.runtimeOwned === true; restored.value = false
    const amount = Number.isFinite(count) ? Math.max(1, Math.min(3, Math.floor(count))) : 1
    jobs.value = [...targets.values()].flatMap(item => Array.from({ length: amount }, (_, variant) => ({
      id: crypto.randomUUID(), requestKey: crypto.randomUUID(), sceneId: item.id, sceneTitle: item.title,
      subtitle: item.subtitle, avatarUrl: item.avatarUrl, kind: item.kind, variant,
      seed: Number.isFinite(baseSeed) && baseSeed >= 0 ? baseSeed + variant * 1000 : -1, status: 'pending' as const, submitted: false,
    })))
    observer = new AbortController()
    for (const job of jobs.value) {
      try { job.snapshot = prepare?.(runnerInput(job, false)) }
      catch (error) { job.status = 'failed'; job.error = error instanceof Error ? error.message : String(error) }
    }
    observer = null
    if (runtimeOwned) {
      if (jobs.value.some(job => job.status === 'failed')) { await persist(); onFlash('部分配方无法准备，请调整后重新开始，尚未提交生成'); return }
      backendId = crypto.randomUUID()
      remoteRevision = 0; running.value = true
      if (!await persist()) { running.value = false; return }
      try {
        const plan = await imageBatchRequest(backendId, 'create', runtimePlan(snapshot()))
        if (plan) applyRemote(plan)
      } catch (error) { storageError.value = error instanceof Error ? error.message : '批次接收尚未确认，请核对原批次' }
      if (remoteTimer) clearTimeout(remoteTimer)
      void observeRemote()
      return
    }
    await execute(jobs.value.filter(job => job.status === 'pending'), `批量出图开始：${jobs.value.length} 张（${items.length} ${unitLabel}）`)
    if (!jobs.value.some(job => job.status !== 'failed')) await persist()
  }
  async function resume(): Promise<void> {
    if (backendId) { await controlRemote('resume'); return }
    if (running.value || resetting.value || disposed) return
    if (unreadable) { restorePlan(); if (unreadable) { onFlash(storageError.value); return } }
    const unresolved = jobs.value.filter(job => job.status === 'unknown' || job.status === 'accepted')
    const remaining = jobs.value.filter(job => job.status === 'pending' || job.status === 'cancelled' && !job.taskId && job.submitted === false)
    await execute([...unresolved, ...remaining], '正在核对原任务，继续本批剩余项…')
  }
  async function retryFailed(): Promise<void> {
    if (backendId) { await controlRemote('retry'); return }
    if (running.value || resetting.value || disposed) return
    if (engine.value === 'sd') { onFlash('旧 SD 批次只核对已接收任务，不能重新生成失败项'); return }
    if (progress.value.unresolved) { onFlash('请先核对本批已接收任务，再重试失败项。'); return }
    const list = jobs.value.filter(job => job.status === 'failed' || job.status === 'cancelled')
    list.forEach(job => {
      if (job.pendingImage || job.pendingCommit) { job.status = 'unknown'; job.error = undefined; return }
      job.requestKey = crypto.randomUUID(); job.taskId = undefined
      job.status = 'pending'; job.error = undefined; job.submitted = false
    })
    await execute(list, `重跑 ${list.length} 张失败 / 未执行任务`)
  }
  function cancel() {
    if (backendId) { void controlRemote('pause'); return }
    if (!running.value) return
    cancelRequested.value = true
    onFlash('正在停止批量…（当前张完成后停止）')
  }
  async function reset() {
    if (running.value || resetting.value || disposed || remoteCommand || progress.value.unresolved || unreadable) return
    resetting.value = true
    try {
      if (storage) { await persistenceTail; await storage.clear() }
      if (disposed) return
      storageError.value = ''
      backendId = undefined; backendAccepted = false; referenceSaved = false; remoteRevision = 0; remoteConsecutiveFailures = 0; remoteUnverified.value = false; remoteRead?.abort(); if (remoteTimer) clearTimeout(remoteTimer)
      targets.clear(); jobs.value = []; restored.value = false; cancelRequested.value = false
    }
    catch (error) { storageError.value = error instanceof Error ? error.message : '旧批次计划暂时无法清除'; return }
    finally { resetting.value = false }
  }
  function dispose() {
    if (disposed) return
    if (backendId) { disposed = true; remoteRead?.abort(); remoteCommand?.abort(); if (remoteTimer) clearTimeout(remoteTimer); return }
    jobs.value.filter(job => job.status === 'running' || job.status === 'accepted').forEach(job => {
      job.status = job.status === 'running' && job.id === activeJobId && !submissionStarted && job.submitted === false ? 'pending' : 'unknown'
    })
    disposed = true; observer?.abort()
    if (jobs.value.length && !resetting.value) void persist()
  }
  return { jobs: readonly(jobs), running: readonly(running), progress, engine: readonly(engine), runtimeOwned: () => runtimeOwned,
    restored: readonly(restored), storageError: readonly(storageError), resetting: readonly(resetting), background: () => Boolean(backendId), start, resume, retryFailed, cancel, reset, dispose,
    cancelRequested: computed(() => pendingRemotePause.value || cancelRequested.value), pendingRemotePause: readonly(pendingRemotePause), remoteUnverified: readonly(remoteUnverified) }
}
