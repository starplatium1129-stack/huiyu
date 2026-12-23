import { computed, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { ApiClientError } from '@/api/client'
import { irodoriVoiceApi, isIrodoriInstallOperation, type IrodoriInstallOperation, type IrodoriInstallPlan } from '@/api/irodoriVoiceApi'
import { waitLocalSetupOperation } from '@/api/localSetupOperation'
import { localSetupApi } from '@/api/localSetupApi'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { readIrodoriSetupRecovery, saveIrodoriSetupRecovery, type IrodoriSetupRecovery } from '@/storage/inferenceSetupRecovery'
import { formatSetupBytes } from '@/utils/localSetupPreparation'
import { tComposablesControl } from '@/i18n/composablesControl'

export function useIrodoriInstaller(options: { workspace: () => string; blocked: () => boolean; onChanged: () => void }) {
  const owner = runtimeResourceIdentity(), workspace = options.workspace()
  const lifetime = new AbortController()
  const plan = shallowRef<IrodoriInstallPlan>()
  const operation = shallowRef<IrodoriInstallOperation>()
  const recovery = shallowRef<IrodoriSetupRecovery | null>(null)
  const reviewed = ref(false), busy = ref(false), cancelling = ref(false)
  const notice = ref(''), error = ref('')
  const inScope = () => owner === runtimeResourceIdentity() && workspace === options.workspace()
  function check(record?: IrodoriSetupRecovery) {
    lifetime.signal.throwIfAborted()
    if (!inScope()) throw new Error(tComposablesControl('irWorkspaceChanged'))
    if (record) {
      const saved = readIrodoriSetupRecovery(workspace)
      if (!saved || saved.id !== record.id || saved.runtimeId !== record.runtimeId ||
        saved.planId !== record.planId || saved.startedAt !== record.startedAt) {
        throw new Error(tComposablesControl('irRecordChanged'))
      }
    }
  }

  watch(() => plan.value?.planId, () => { reviewed.value = false }, { flush: 'sync' })
  const planBlock = computed(() => {
    const selected = plan.value
    if (!selected || selected.installed) return ''
    if (!selected.supported) return selected.unsupportedReason || tComposablesControl('irUnsupported')
    if (selected.freeBytes === null) return tComposablesControl('irSpaceUnknown')
    if (selected.freeBytes < selected.requiredBytes) return tComposablesControl('irSpaceLow')
    return ''
  })
  const canInstall = computed(() => !!plan.value && !plan.value.installed && reviewed.value && !options.blocked()
    && !busy.value && !recovery.value && !planBlock.value)
  const progress = computed(() => {
    const op = operation.value
    return op?.status === 'running' && op.totalBytes && op.downloadedBytes !== undefined
      ? `${formatSetupBytes(op.downloadedBytes)} / ${formatSetupBytes(op.totalBytes)}` : ''
  })

  async function refreshPlan() {
    check()
    const next = await irodoriVoiceApi.plan(lifetime.signal)
    check()
    if (next.workspacePath !== workspace) throw new Error(tComposablesControl('irDirMismatch'))
    plan.value = next
    return next
  }

  function accept(value: unknown, record: IrodoriSetupRecovery) {
    check(record)
    if (!isIrodoriInstallOperation(value) || value.id !== record.id || value.workspacePath !== record.workspace
      || value.planId !== record.planId || (record.startedAt !== undefined && value.startedAt !== record.startedAt)) {
      throw new Error(tComposablesControl('irReceiptMismatch'))
    }
    operation.value = value
    return value
  }

  async function clear(record: IrodoriSetupRecovery) {
    await saveIrodoriSetupRecovery(workspace, null, record.id)
    recovery.value = null
    operation.value = undefined
  }

  async function follow(value: unknown, record: IrodoriSetupRecovery) {
    const first = accept(value, record)
    if (record.startedAt === undefined) {
      const old = record
      record = { ...record, startedAt: first.startedAt }
      check(old)
      await saveIrodoriSetupRecovery(workspace, record, old.id)
      recovery.value = record
    }
    if (first.status === 'running') {
      try {
        await waitLocalSetupOperation({ ok: true, operation: first }, {
          signal: lifetime.signal, timeoutMs: 6 * 3600 * 1000, observeOnly: true,
          recoverJournal: true, runtimeId: record.runtimeId, onOperation: next => { accept(next, record) },
        })
      } catch (cause) {
        if (operation.value?.status !== 'failed') throw cause
      }
    }
    const terminal = accept(operation.value, record)
    if (terminal.status === 'completed') {
      // Install completion is neither a live worker nor an active engine.
      const confirmed = await refreshPlan()
      check(record)
      if (!confirmed.installed || terminal.result?.runtimeVersion !== confirmed.runtimeVersion
        || terminal.result.modelRevision !== confirmed.sources.model.revision) {
        throw new Error(tComposablesControl('irVersionUnverified'))
      }
      notice.value = tComposablesControl('irInstallPassed')
    } else if (terminal.status === 'failed') {
      error.value = terminal.cancelled ? tComposablesControl('irInstallCancelled') : terminal.error || terminal.message || tComposablesControl('irInstallIncomplete')
    } else throw new Error(tComposablesControl('irInstallNotFinished'))
    await clear(record)
    if (terminal.status === 'failed') await refreshPlan()
    options.onChanged()
  }

  async function resume(record: IrodoriSetupRecovery) {
    check(record)
    const snapshot = await localSetupApi.getOperation(lifetime.signal, record.id)
    check(record)
    if (!snapshot.operation) {
      if (snapshot.runtimeId !== record.runtimeId) {
        await refreshPlan()
        check(record)
        await clear(record)
        throw new Error(tComposablesControl('irIdMissingAfterRestart'))
      }
      throw new Error(tComposablesControl('irOpNotFound'))
    }
    if (snapshot.runtimeId !== record.runtimeId && snapshot.operation.status === 'running') {
      throw new Error(tComposablesControl('irRuntimeChanged'))
    }
    await follow(snapshot.operation, record)
  }

  async function run(work: () => Promise<void>) {
    if (busy.value || !inScope() || lifetime.signal.aborted) return
    busy.value = true
    error.value = ''; notice.value = ''
    try { await work() }
    catch (cause) {
      if (!lifetime.signal.aborted && inScope()) error.value = (recovery.value ? tComposablesControl('irCheckOrigFirst') : '')
        + (cause instanceof Error ? cause.message : tComposablesControl('irStatusUnconfirmed'))
    } finally { busy.value = false; cancelling.value = false }
  }

  function recheck() {
    return run(async () => {
      recovery.value = readIrodoriSetupRecovery(workspace)
      if (recovery.value) return resume(recovery.value)
      const snapshot = await localSetupApi.getOperation(lifetime.signal)
      check()
      const current = snapshot.operation
      if (current?.kind === 'prepare-irodori' && current.status === 'running') {
        if (!isIrodoriInstallOperation(current) || current.workspacePath !== workspace) {
          throw new Error(tComposablesControl('irOtherWorkspaceRunning'))
        }
        const record = { id: current.id, workspace, runtimeId: snapshot.runtimeId, planId: current.planId, startedAt: current.startedAt }
        await saveIrodoriSetupRecovery(workspace, record)
        recovery.value = record
        return follow(current, record)
      }
      await refreshPlan()
    })
  }

  function install() {
    const selected = plan.value
    if (!selected || !canInstall.value) return
    return run(async () => {
      const [snapshot, binding] = await Promise.all([localSetupApi.getOperation(lifetime.signal), getDesktopCapabilities()?.getWorkspace()])
      check()
      if (snapshot.operation?.status === 'running') throw new Error(tComposablesControl('irOtherOpRunning'))
      if (options.blocked() || plan.value !== selected || !reviewed.value
        || binding && (binding.restartRequired || binding.activeRoot !== workspace)) throw new Error(tComposablesControl('irPlanOrWorkspaceChanged'))
      const record = { id: crypto.randomUUID(), workspace, runtimeId: snapshot.runtimeId, planId: selected.planId }
      await saveIrodoriSetupRecovery(workspace, record)
      recovery.value = record
      let dispatched = false
      let initial: IrodoriInstallOperation
      try {
        check(record)
        if (options.blocked() || plan.value !== selected || !reviewed.value) throw new Error(tComposablesControl('irPlanChanged'))
        dispatched = true
        initial = (await irodoriVoiceApi.install({ operationId: record.id, workspacePath: workspace,
          planId: record.planId, reviewed: true }, lifetime.signal)).operation
      } catch (cause) {
        const rejected = cause instanceof ApiClientError && cause.kind === 'http' && [400, 401, 403, 404, 405, 413, 422].includes(cause.status)
        if (inScope() && (!dispatched || rejected)) await clear(record)
        else if (!lifetime.signal.aborted && inScope()) return resume(record)
        throw cause
      }
      await follow(initial, record)
    })
  }

  async function cancel() {
    const current = operation.value, record = recovery.value
    if (!record || current?.status !== 'running' || !current.cancelAllowed || cancelling.value) return
    cancelling.value = true
    try {
      accept(current, record)
      await localSetupApi.cancelEnvironment(current.id)
      if (operation.value?.id === current.id && operation.value.status === 'running') notice.value = tComposablesControl('irWaitingStop')
    } catch (cause) {
      if (operation.value?.id === current.id && operation.value.status === 'running') {
        error.value = cause instanceof Error ? cause.message : tComposablesControl('irCancelUnconfirmed')
        cancelling.value = false
      }
    }
  }

  onMounted(() => { void recheck() })
  onScopeDispose(() => lifetime.abort())
  return { plan, operation, recovery, reviewed, busy, cancelling, notice, error, planBlock, canInstall, progress, recheck, install, cancel }
}
