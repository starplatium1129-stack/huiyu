import type { BatchDrawPlan, BatchDrawJob, BatchTargetItem } from '@/types/batchDraw'
export type { BatchDrawPlan, BatchDrawJob, BatchTargetItem } from '@/types/batchDraw'
import type { BatchDrawPlanStorage, BatchDrawReference } from '@/storage/batchDrawPlan'
export { createBatchDrawPlanStorage } from '@/storage/batchDrawPlan'
import { computed, readonly, ref, shallowRef } from 'vue'
import { TaskSubmissionRejected } from '@/application/artwork/taskResultIdentity'
import {
  ArtworkSaveSupersededError, type ArtworkCommitIdentity,
} from '@/application/artwork/artworkSaveInput'
import { sameTempResultOwner, tempResultOwner, type TempResultOwner } from '@/utils/tempResult'
import { imageBatchRequest, type RuntimeImageBatch, type RuntimeImageBatchInput } from '@/api/runtimeTasks'
import { dispatchTransition } from '../../utils/stateMachine.ts'
import { initialStudioQueueState, ownsQueueCommand, ownsQueueView, transitionStudioQueue, type QueueCommand, type QueueStatus, type QueueTicket, type StudioQueueEvent } from '../../utils/studioQueueState.ts'
import { tComposablesGeneration } from '../../i18n/composablesGeneration.ts'

type BatchEngine = 'sd' | 'anima'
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
  const jobs = ref<BatchDrawJob[]>([])
  const operations = shallowRef(initialStudioQueueState)
  const running = computed(() => operations.value.status === 'running'
    || operations.value.status === 'paused' && Boolean(backendId) && jobs.value.some(job => ['running', 'accepted'].includes(job.status)))
  const resetting = computed(() => operations.value.type === 'clearing')
  const pendingRemotePause = computed(() => operations.value.type === 'cancelling' && Boolean(backendId))
  const cancelRequested = computed(() => operations.value.type === 'cancelling' || operations.value.status === 'paused')
  const remoteUnverified = computed(() => operations.value.status === 'unverified')
  const restored = ref(false), storageError = ref(''), engine = ref<BatchEngine>('anima')
  const readError = ref(''), pauseReason = ref('')
  function clearRemoteNotice() {
    readError.value = ''
    pauseReason.value = ''
  }
  function dispatch(event: StudioQueueEvent) {
    return dispatchTransition('drawing-queue', transitionStudioQueue(operations.value, event), next => { operations.value = next }, { dev: import.meta.env?.DEV })
  }
  function begin(command: QueueCommand): QueueTicket | undefined {
    const before = operations.value
    if (before.type !== 'ready' || !dispatch({ type: 'begin', command })) return
    const after = operations.value
    return 'ticket' in after ? after.ticket : undefined
  }
  function observe(status: QueueStatus, ticket?: QueueTicket) { dispatch({ type: 'observe', status, ticket }) }
  const isDisposed = () => operations.value.type === 'disposed'
  let targets = new Map<string, BatchTargetItem>(), createdAt = 0, runtimeOwned = false
  let owner: TempResultOwner | undefined, unreadable = false
  let observer: AbortController | null = null
  let activeJobId = '', submissionStarted = false
  let persistenceTail = Promise.resolve()
  let backendId: string | undefined, remoteTimer: ReturnType<typeof setTimeout> | undefined
  let remoteRead: AbortController | null = null
  let remoteCommand: AbortController | null = null
  const REMOTE_DISCONNECT_THRESHOLD = 3
  let remoteConsecutiveFailures = 0
  let remoteRevision = 0
  let backendAccepted = false, referenceSaved = false
  function applyRemote(plan: RuntimeImageBatch) {
    if (isDisposed() || plan.id !== backendId || plan.revision < remoteRevision) return
    // A successful poll clears a transport error even when no job changed.
    // It says nothing about local writes or why the runtime paused the plan.
    readError.value = ''
    if (plan.revision === remoteRevision && !remoteUnverified.value) return
    remoteRevision = plan.revision
    remoteConsecutiveFailures = 0
    backendAccepted = true
    jobs.value = structuredClone(plan.jobs)
    observe(plan.state === 'paused' ? 'paused'
      : plan.state === 'running' || plan.jobs.some(job => ['running','accepted'].includes(job.status)) ? 'running'
      : plan.jobs.some(job => job.status === 'pending' || job.status === 'unknown') ? 'queued'
      : plan.state)
    pauseReason.value = plan.error || ''
    storageError.value = ''
    if (!referenceSaved) void persist()
  }
  function missingRemote() {
    if (backendAccepted) {
      // A saved reference has no second copy of the recipe. Keep its ID.
      observe('unverified')
      readError.value = ''
      pauseReason.value = tComposablesGeneration('ubdRemoteLost')
    } else {
      observe('queued')
      readError.value = tComposablesGeneration('ubdNotAcceptedYet')
    }
  }
  async function observeRemote() {
    if (!backendId || isDisposed() || remoteRead) return
    const id = backendId, controller = new AbortController(); remoteRead = controller
    const current = () => !isDisposed() && backendId === id && remoteRead === controller && !controller.signal.aborted
    try {
      checkOwner()
      const plan = await imageBatchRequest(id, undefined, undefined, controller.signal)
      if (!current()) return
      checkOwner()
      remoteConsecutiveFailures = 0
      if (plan) applyRemote(plan)
      else missingRemote()
    } catch (error) {
      if (current()) {
        remoteConsecutiveFailures += 1
        readError.value = error instanceof Error ? error.message : tComposablesGeneration('ubdRemoteUnread')
        if (remoteConsecutiveFailures >= REMOTE_DISCONNECT_THRESHOLD) {
          observe('unverified')
          jobs.value.forEach(job => {
            if (job.status === 'running' || job.status === 'accepted') job.status = 'unknown'
          })
        }
      }
    }
    finally {
      if (remoteRead === controller) {
        remoteRead = null
        if (!isDisposed() && backendId) remoteTimer = setTimeout(() => { void observeRemote() }, running.value ? 2000 : 8000)
      }
    }
  }
  async function controlRemote(action: 'pause' | 'resume' | 'retry') {
    const id = backendId
    if (!id || isDisposed() || remoteCommand) return
    // A concurrent poll may restore the view while this GET is in flight.
    // The user's check must not turn into a resume or a new submission.
    const verifyOnly = action !== 'pause' && remoteUnverified.value
    // Retry only what was visible at the click, not another window's later failures.
    const retryRevision = action === 'retry' ? remoteRevision : undefined
    let sentRetry = false
    const ticket = begin(action === 'pause' ? 'cancelling' : action === 'retry' ? 'retrying' : 'recovering')
    if (!ticket) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
    const current = () => ownsQueueView(operations.value, ticket) && backendId === id
    remoteCommand = controller
    try {
      checkOwner()
      const existing = await imageBatchRequest(id, undefined, undefined, signal)
      if (!current()) return
      if (!existing && (backendAccepted || verifyOnly || action === 'retry')) { missingRemote(); return }
      if (!existing && action === 'pause') { storageError.value = tComposablesGeneration('ubdNotAcceptedCheck'); return }
      if (existing && verifyOnly) {
        applyRemote(existing)
        return
      }
      if (existing && action === 'retry' && existing.revision !== retryRevision) {
        applyRemote(existing)
        onFlash(tComposablesGeneration('ubdUpdatedNoRetry'))
        return
      }
      sentRetry = action === 'retry'
      const plan = await imageBatchRequest(id, existing ? action : 'create', existing ? undefined : runtimePlan(snapshot()), signal, retryRevision)
      if (!current()) return
      if (plan) applyRemote(plan)
      else if (sentRetry) missingRemote()
    } catch (error) {
      if (!current()) return
      if (sentRetry) {
        observe('unverified')
        pauseReason.value = error instanceof Error && 'code' in error && error.code === 'BATCH_RETRY_STALE'
          ? tComposablesGeneration('ubdRetryStale')
          : tComposablesGeneration('ubdRetryUnconfirmed')
        onFlash(pauseReason.value)
      } else storageError.value = error instanceof Error ? error.message : tComposablesGeneration('ubdOpUnconfirmed')
    } finally {
      if (remoteCommand === controller) { remoteCommand = null; dispatch({ type: 'settle', ticket }) }
    }
  }
  const checkOwner = () => { if (owner && !sameTempResultOwner(owner)) throw new Error(tComposablesGeneration('ubdOwnerChanged')) }
  // A local stop parks untouched items for Resume, not a fresh retry key.
  const isParked = (job: BatchDrawJob) => job.status === 'cancelled' && !job.taskId && job.submitted === false
  const progress = computed(() => {
    const count = (status: BatchDrawJob['status']) => jobs.value.filter(job => job.status === status).length
    const succeeded = count('succeeded'), failed = count('failed')
    const parked = jobs.value.filter(isParked).length
    const cancelled = count('cancelled') - parked
    const baseUnresolved = count('unknown') + count('accepted')
    const unresolved = remoteUnverified.value && baseUnresolved === 0
      ? Math.max(1, jobs.value.length - (succeeded + failed + cancelled))
      : baseUnresolved
    const remaining = count('pending') + parked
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
    catch (error) { storageError.value = error instanceof Error ? error.message : tComposablesGeneration('ubdPlanUnsaved'); onFlash(storageError.value); return false }
  }
  function restorePlan() {
    const ticket = begin('recovering')
    if (!ticket) return
    try {
      const plan = storage?.read()
      if (plan) {
        if (plan.version === 1) { jobs.value = plan.jobs; targets = new Map(plan.targets.map(target => [target.id, target])) }
        else { backendAccepted = true; referenceSaved = true }
        engine.value = plan.engine; createdAt = plan.createdAt; runtimeOwned = plan.runtimeOwned; backendId = plan.backendId; owner = plan.owner; restored.value = true
      }
      unreadable = false; storageError.value = ''
      if (plan) observe(backendId ? 'running' : jobs.value.length ? 'queued' : 'idle', ticket)
    } catch (error) { unreadable = true; storageError.value = error instanceof Error ? error.message : tComposablesGeneration('ubdPlanUnread') }
    finally { dispatch({ type: 'settle', ticket }) }
  }
  restorePlan()
  if (backendId) void observeRemote()

  function runnerInput(job: BatchDrawJob, reconnect: boolean, ticket?: QueueTicket): BatchDrawRunnerInput {
    const owns = () => !isDisposed() && (!ticket || ownsQueueView(operations.value, ticket))
    const check = () => {
      input.signal.throwIfAborted()
      if (!owns()) throw new ArtworkSaveSupersededError(false)
      checkOwner()
    }
    const input: BatchDrawRunnerInput = {
      scene: { ...targets.get(job.sceneId)! }, seed: job.seed, variant: job.variant,
      requestKey: job.requestKey, taskId: job.taskId, snapshot: job.snapshot, reconnect,
      signal: observer!.signal,
      submitting: () => { check(); submissionStarted = true },
      admit: async () => {
        check()
        job.submitted = true
        if (!await persist()) throw new Error(tComposablesGeneration('ubdIdNotPersisted'))
        check()
      },
      pendingCommit: job.pendingCommit,
      commitPrepared: async pending => {
        check()
        job.pendingCommit = JSON.parse(JSON.stringify(pending)) as ArtworkCommitIdentity
        input.pendingCommit = job.pendingCommit
        if (!await persist()) throw new Error(tComposablesGeneration('ubdCommitNotPersisted'))
        check()
      },
      report: message => { if (owns()) job.message = message },
      accepted: async taskId => {
        if (!owns()) return
        check()
        input.taskId = taskId
        submissionStarted = true
        job.taskId = taskId; job.status = 'accepted'
        if (!await persist()) throw new Error(tComposablesGeneration('ubdTaskAcceptedUnsaved'))
      },
    }
    return input
  }

  async function execute(list: BatchDrawJob[], message: string, command: QueueCommand, reserved?: QueueTicket): Promise<void> {
    if (running.value || !list.length) return
    const ticket = reserved ?? begin(command)
    if (!ticket || !ownsQueueView(operations.value, ticket)) return
    observe('running', ticket); observer = new AbortController()
    onFlash(message)
    try {
      for (const job of list) {
        if (isDisposed() || cancelRequested.value) break
        activeJobId = job.id; submissionStarted = false
        const reconnect = job.submitted !== false && (job.status === 'unknown' || job.status === 'accepted')
        if (engine.value === 'sd' && !reconnect) {
          job.status = 'failed'; job.error = tComposablesGeneration('ubdSdRetiredSkip')
          if (!await persist()) break
          continue
        }
        job.status = reconnect ? 'unknown' : 'running'; job.error = undefined
        if (storage && !await persist()) { if (!reconnect) job.status = 'pending'; break }
        if (isDisposed()) break
        // Stop may arrive while the request identity is being saved, before any admission.
        if (cancelRequested.value && !reconnect) { job.status = 'cancelled'; break }
        let result: BatchDrawRunnerResult
        try { result = await run(runnerInput(job, reconnect, ticket)) }
        catch (error) {
          const rejected = error instanceof TaskSubmissionRejected && error.requestKey === job.requestKey
          result = { ok: false, cancelled: rejected && error.code === 'TASK_REQUEST_CANCELLED', unresolved: runtimeOwned && !rejected, error: error instanceof Error ? error.message : String(error) }
        }
        if (isDisposed() && result.historyId == null) break
        if (result.historyId != null) job.historyId = result.historyId
        if (result.imageId) job.imageId = result.imageId
        job.pendingImage = result.pendingImage === true
        job.status = result.unresolved ? 'unknown' : result.cancelled ? 'cancelled' : result.ok ? 'succeeded' : 'failed'
        job.error = result.ok || result.cancelled ? undefined : result.error || tComposablesGeneration('uatFailed')
        if (!await persist() || result.unresolved || isDisposed()) break
      }
      if (cancelRequested.value && !isDisposed()) {
        jobs.value.filter(job => job.status === 'pending').forEach(job => { job.status = 'cancelled' })
        await persist()
      }
    } finally {
      const status = cancelRequested.value ? 'paused' : jobs.value.some(job => ['pending', 'unknown', 'accepted'].includes(job.status))
        ? 'queued' : jobs.value.some(job => job.status === 'failed') ? 'failed'
        : jobs.value.some(job => job.status === 'cancelled') ? 'cancelled' : 'succeeded'
      dispatch({ type: 'settle', ticket, status })
      observer = null; activeJobId = ''; submissionStarted = false
    }
    if (isDisposed()) return
    const { total, succeeded, failed, cancelled, remaining, unresolved } = progress.value
    onFlash(unresolved ? tComposablesGeneration('ubdPausedUnresolved') : remaining
      ? tComposablesGeneration('ubdPausedRemaining', { succeeded, remaining })
      : failed || cancelled ? tComposablesGeneration('ubdFinishedMixed', { succeeded, total, failed, cancelled }) : tComposablesGeneration('ubdFinishedAll', { succeeded, total }))
  }

  async function start(items: BatchTargetItem[], count: number, baseSeed: number, unitLabel = tComposablesGeneration('ubdDefaultUnit'),
    planOptions: { engine?: Exclude<BatchEngine, 'sd'>; runtimeOwned?: boolean } = {}): Promise<void> {
    if (running.value || resetting.value || isDisposed() || remoteCommand || !items.length) return
    if (unreadable) {
      restorePlan()
      if (unreadable) { onFlash(storageError.value); return }
      if (backendId) { void observeRemote(); return }
    }
    if (planOptions.engine && planOptions.engine !== 'anima') { onFlash(tComposablesGeneration('ubdSdRetiredUseNew')); return }
    if (progress.value.unresolved) { onFlash(tComposablesGeneration('ubdCheckAcceptedFirst')); return }
    const ticket = begin('submitting')
    if (!ticket) return
    try {
      await prepareAndExecute(ticket)
    } finally {
      if (ownsQueueCommand(operations.value, ticket)) dispatch({ type: 'settle', ticket })
    }

    async function prepareAndExecute(ticket: QueueTicket) {
      clearRemoteNotice()
      backendId = undefined; backendAccepted = false; referenceSaved = false; remoteRevision = 0; remoteConsecutiveFailures = 0; observe('idle', ticket); remoteRead?.abort(); remoteRead = null
      if (remoteTimer) clearTimeout(remoteTimer)
      targets = new Map(items.map(item => [item.id, { ...item }]))
      try { owner = tempResultOwner() } catch (error) { onFlash(error instanceof Error ? error.message : String(error)); return }
      createdAt = Date.now(); engine.value = planOptions.engine || 'anima'; runtimeOwned = planOptions.runtimeOwned === true; restored.value = false
      const amount = Number.isFinite(count) ? Math.max(1, Math.min(3, Math.floor(count))) : 1
      jobs.value = [...targets.values()].flatMap(item => Array.from({ length: amount }, (_, variant) => ({
        id: crypto.randomUUID(), requestKey: crypto.randomUUID(), sceneId: item.id, sceneTitle: item.title,
        subtitle: item.subtitle, avatarUrl: item.avatarUrl, kind: item.kind, variant,
        seed: Number.isFinite(baseSeed) && baseSeed >= 0
          ? (Math.floor(baseSeed) % 2_147_483_648 + variant * 1000) % 2_147_483_648
          : -1, status: 'pending' as const, submitted: false,
      })))
      observer = new AbortController()
      for (const job of jobs.value) {
        try { job.snapshot = prepare?.(runnerInput(job, false)) }
        catch (error) { job.status = 'failed'; job.error = error instanceof Error ? error.message : String(error) }
      }
      observer = null
      if (runtimeOwned) {
        if (jobs.value.some(job => job.status === 'failed')) { await persist(); onFlash(tComposablesGeneration('ubdRecipePrepFailed')); return }
        backendId = crypto.randomUUID()
        remoteRevision = 0; observe('running', ticket)
        let createAttempted = false
        try {
          if (!await persist()) { observe('queued', ticket); return }
          if (!ownsQueueView(operations.value, ticket)) return
          if (pendingRemotePause.value) {
            observe('queued', ticket)
            onFlash(tComposablesGeneration('ubdStartCancelled'))
            return
          }
          createAttempted = true
          const plan = await imageBatchRequest(backendId, 'create', runtimePlan(snapshot()))
          if (ownsQueueView(operations.value, ticket) && plan) applyRemote(plan)
        } catch (error) {
          if (ownsQueueView(operations.value, ticket)) storageError.value = error instanceof Error ? error.message : tComposablesGeneration('ubdAcceptUnconfirmed')
        } finally {
          const deferredPause = createAttempted && pendingRemotePause.value && ownsQueueView(operations.value, ticket)
          dispatch({ type: 'settle', ticket })
          if (deferredPause) void controlRemote('pause')
        }
        if (remoteTimer) clearTimeout(remoteTimer)
        void observeRemote()
        return
      }
      await execute(jobs.value.filter(job => job.status === 'pending'), tComposablesGeneration('ubdStartBanner', { count: jobs.value.length, items: items.length, unit: unitLabel }), 'submitting', ticket)
      if (!jobs.value.some(job => job.status !== 'failed')) await persist()
    }
  }
  async function resume(): Promise<void> {
    if (backendId) { await controlRemote('resume'); return }
    if (running.value || resetting.value || isDisposed()) return
    if (unreadable) {
      restorePlan()
      if (unreadable) { onFlash(storageError.value); return }
      if (backendId) { await controlRemote('resume'); void observeRemote(); return }
    }
    const unresolved = jobs.value.filter(job => job.status === 'unknown' || job.status === 'accepted')
    const remaining = jobs.value.filter(job => job.status === 'pending' || isParked(job))
    await execute([...unresolved, ...remaining], tComposablesGeneration('ubdResumingBanner'), 'recovering')
  }
  async function retryFailed(): Promise<void> {
    if (backendId) { await controlRemote('retry'); return }
    if (running.value || resetting.value || isDisposed()) return
    if (engine.value === 'sd') { onFlash(tComposablesGeneration('ubdSdBatchVerifyOnly')); return }
    if (progress.value.unresolved) { onFlash(tComposablesGeneration('ubdCheckAcceptedRetry')); return }
    const list = jobs.value.filter(job => job.status === 'failed' || (job.status === 'cancelled' && !isParked(job)))
    if (!list.length) return
    const ticket = begin('retrying')
    if (!ticket) return
    try {
      list.forEach(job => {
        if (job.pendingImage || job.pendingCommit) { job.status = 'unknown'; job.error = undefined; return }
        job.requestKey = crypto.randomUUID(); job.taskId = undefined
        job.status = 'pending'; job.error = undefined; job.submitted = false
      })
      await execute(list, tComposablesGeneration('ubdRetryBanner', { count: list.length }), 'retrying', ticket)
    } finally {
      if (ownsQueueCommand(operations.value, ticket)) dispatch({ type: 'settle', ticket })
    }
  }
  function cancel() {
    const state = operations.value
    if (backendId) {
      if (state.type === 'submitting') dispatch({ type: 'requestCancel', ticket: state.ticket })
      else void controlRemote('pause')
      return
    }
    if (!running.value || !('ticket' in state) || state.type === 'cancelling') return
    if (!dispatch({ type: 'requestCancel', ticket: state.ticket })) return
    onFlash(tComposablesGeneration('ubdStoppingBanner'))
  }
  async function reset() {
    if (running.value || resetting.value || isDisposed() || remoteCommand || progress.value.unresolved || unreadable) return
    const ticket = begin('clearing')
    if (!ticket) return
    try {
      if (storage) { await persistenceTail; await storage.clear() }
      if (isDisposed()) return
      storageError.value = ''
      clearRemoteNotice()
      backendId = undefined; backendAccepted = false; referenceSaved = false; remoteRevision = 0; remoteConsecutiveFailures = 0; observe('idle'); remoteRead?.abort(); remoteRead = null; if (remoteTimer) clearTimeout(remoteTimer)
      targets.clear(); jobs.value = []; restored.value = false
    }
    catch (error) { storageError.value = error instanceof Error ? error.message : tComposablesGeneration('ubdClearFailed'); return }
    finally { dispatch({ type: 'settle', ticket }) }
  }
  function dispose() {
    if (isDisposed()) return
    if (backendId) { dispatch({ type: 'dispose' }); remoteRead?.abort(); remoteCommand?.abort(); if (remoteTimer) clearTimeout(remoteTimer); return }
    jobs.value.filter(job => job.status === 'running' || job.status === 'accepted').forEach(job => {
      job.status = job.status === 'running' && job.id === activeJobId && !submissionStarted && job.submitted === false ? 'pending' : 'unknown'
    })
    const save = jobs.value.length && !resetting.value
    dispatch({ type: 'dispose' }); observer?.abort()
    if (save) void persist()
  }
  return { jobs: readonly(jobs), running: readonly(running), progress, engine: readonly(engine), runtimeOwned: () => runtimeOwned,
    restored: readonly(restored), storageError: computed(() => storageError.value || readError.value), pauseReason: readonly(pauseReason),
    resetting: readonly(resetting), background: () => Boolean(backendId), start, resume, retryFailed, cancel, reset, dispose,
    cancelRequested: computed(() => pendingRemotePause.value || cancelRequested.value), pendingRemotePause: readonly(pendingRemotePause), remoteUnverified: readonly(remoteUnverified) }
}
