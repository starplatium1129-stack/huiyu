import { computed, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { irodoriVoiceApi, isIrodoriInstallOperation, type IrodoriInstallOperation, type IrodoriInstallPlan } from '@/api/irodoriVoiceApi'
import { waitLocalSetupOperation } from '@/api/localSetupOperation'
import { localSetupApi } from '@/api/localSetupApi'
import { formatSetupBytes } from '@/utils/localSetupPreparation'
import { tComposablesControl } from '@/i18n/composablesControl'

export function useIrodoriInstaller(options: { workspace: () => string; blocked: () => boolean; onChanged: () => void }) {
  const lifetime = new AbortController()
  const plan = shallowRef<IrodoriInstallPlan>()
  const operation = shallowRef<IrodoriInstallOperation>()
  const reviewed = ref(false), busy = ref(false), cancelling = ref(false)
  const notice = ref(''), error = ref('')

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
    && !busy.value && !planBlock.value)
  const progress = computed(() => {
    const op = operation.value
    return op?.status === 'running' && op.totalBytes && op.downloadedBytes !== undefined
      ? `${formatSetupBytes(op.downloadedBytes)} / ${formatSetupBytes(op.totalBytes)}` : ''
  })

  async function refreshPlan() {
    const next = await irodoriVoiceApi.plan(lifetime.signal)
    if (lifetime.signal.aborted) return next
    plan.value = next
    return next
  }

  async function follow(initial: IrodoriInstallOperation) {
    operation.value = initial
    if (initial.status === 'running') {
      try {
        await waitLocalSetupOperation({ ok: true, operation: initial }, {
          signal: lifetime.signal, timeoutMs: 6 * 3600 * 1000, observeOnly: true,
          onOperation: next => {
            if (isIrodoriInstallOperation(next)) operation.value = next
          },
        })
      } catch (cause) {
        if (operation.value?.status !== 'failed') throw cause
      }
    }
    const terminal = operation.value
    operation.value = undefined
    if (terminal?.status === 'completed') {
      await refreshPlan()
      notice.value = tComposablesControl('irInstallPassed')
    } else if (terminal?.status === 'failed') {
      error.value = terminal.cancelled ? tComposablesControl('irInstallCancelled') : terminal.error || terminal.message || tComposablesControl('irInstallIncomplete')
      await refreshPlan()
    }
    options.onChanged()
  }

  async function run(work: () => Promise<void>) {
    if (busy.value || lifetime.signal.aborted) return
    busy.value = true
    error.value = ''; notice.value = ''
    try { await work() }
    catch (cause) {
      if (!lifetime.signal.aborted) error.value = cause instanceof Error ? cause.message : tComposablesControl('irStatusUnconfirmed')
    } finally { busy.value = false; cancelling.value = false }
  }

  function recheck() {
    return run(async () => {
      const snapshot = await localSetupApi.getOperation(lifetime.signal)
      const current = snapshot.operation
      if (current?.status === 'running' && isIrodoriInstallOperation(current) && current.workspacePath === options.workspace()) {
        await follow(current)
        return
      }
      await refreshPlan()
    })
  }

  function install() {
    const selected = plan.value
    if (!selected || !canInstall.value) return
    return run(async () => {
      const result = await irodoriVoiceApi.install({
        operationId: crypto.randomUUID(),
        workspacePath: options.workspace(),
        planId: selected.planId,
        reviewed: true,
      }, lifetime.signal)
      await follow(result.operation)
    })
  }

  async function cancel() {
    const current = operation.value
    if (current?.status !== 'running' || !current.cancelAllowed || cancelling.value) return
    cancelling.value = true
    try {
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
  return { plan, operation, reviewed, busy, cancelling, notice, error, planBlock, canInstall, progress, recheck, install, cancel }
}
