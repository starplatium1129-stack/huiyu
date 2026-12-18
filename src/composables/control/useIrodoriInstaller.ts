import { computed, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { ApiClientError } from '@/api/client'
import { irodoriVoiceApi, isIrodoriInstallOperation, type IrodoriInstallOperation, type IrodoriInstallPlan } from '@/api/irodoriVoiceApi'
import { waitLocalSetupOperation } from '@/api/localSetupOperation'
import { localSetupApi } from '@/api/localSetupApi'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { readIrodoriSetupRecovery, saveIrodoriSetupRecovery, type IrodoriSetupRecovery } from '@/storage/inferenceSetupRecovery'
import { formatSetupBytes } from '@/utils/localSetupPreparation'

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
    if (!inScope()) throw new Error('工作区已变化，请在原目录核对 Irodori 安装。')
    if (record) {
      const saved = readIrodoriSetupRecovery(workspace)
      if (!saved || saved.id !== record.id || saved.runtimeId !== record.runtimeId ||
        saved.planId !== record.planId || saved.startedAt !== record.startedAt) {
        throw new Error('原安装记录已变化，请重新核对。')
      }
    }
  }

  watch(() => plan.value?.planId, () => { reviewed.value = false }, { flush: 'sync' })
  const planBlock = computed(() => {
    const selected = plan.value
    if (!selected || selected.installed) return ''
    if (!selected.supported) return selected.unsupportedReason || '当前平台还没有可验证的 Irodori 安装包。'
    if (selected.freeBytes === null) return '无法确认工作区可用空间。'
    if (selected.freeBytes < selected.requiredBytes) return '工作区可用空间不足。'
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
    if (next.workspacePath !== workspace) throw new Error('运行时目录与当前工作区不一致，未进行安装。')
    plan.value = next
    return next
  }

  function accept(value: unknown, record: IrodoriSetupRecovery) {
    check(record)
    if (!isIrodoriInstallOperation(value) || value.id !== record.id || value.workspacePath !== record.workspace
      || value.planId !== record.planId || (record.startedAt !== undefined && value.startedAt !== record.startedAt)) {
      throw new Error('安装回执与原操作不一致，已保留恢复编号。')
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
        throw new Error('安装已结束，但尚未核对到同一版本的原生组件。')
      }
      notice.value = '安装文件及 CPU 加载自检通过。还未更改语音方式，请检查本机发声。'
    } else if (terminal.status === 'failed') {
      error.value = terminal.cancelled ? '已取消安装，已下载的文件保留。' : terminal.error || terminal.message || 'Irodori 安装未完成。'
    } else throw new Error('安装尚未结束。')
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
        throw new Error('重启后未查到原安装编号。请核对当前文件，再决定是否重新安装。')
      }
      throw new Error('尚未查到原操作，未重复提交。')
    }
    if (snapshot.runtimeId !== record.runtimeId && snapshot.operation.status === 'running') {
      throw new Error('运行时已更换，原操作的结束回执尚未确认。')
    }
    await follow(snapshot.operation, record)
  }

  async function run(work: () => Promise<void>) {
    if (busy.value || !inScope() || lifetime.signal.aborted) return
    busy.value = true
    error.value = ''; notice.value = ''
    try { await work() }
    catch (cause) {
      if (!lifetime.signal.aborted && inScope()) error.value = (recovery.value ? '请重新检查原安装编号；未重复提交。' : '')
        + (cause instanceof Error ? cause.message : 'Irodori 安装状态未能确认。')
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
          throw new Error('另一个工作区的 Irodori 安装仍在运行。')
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
      if (snapshot.operation?.status === 'running') throw new Error('已有准备操作，请等待结束后再试。')
      if (options.blocked() || plan.value !== selected || !reviewed.value
        || binding && (binding.restartRequired || binding.activeRoot !== workspace)) throw new Error('准备计划或工作区已变化，未提交安装。')
      const record = { id: crypto.randomUUID(), workspace, runtimeId: snapshot.runtimeId, planId: selected.planId }
      await saveIrodoriSetupRecovery(workspace, record)
      recovery.value = record
      let dispatched = false
      let initial: IrodoriInstallOperation
      try {
        check(record)
        if (options.blocked() || plan.value !== selected || !reviewed.value) throw new Error('准备计划已变化，未提交安装。')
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
      if (operation.value?.id === current.id && operation.value.status === 'running') notice.value = '正在等待安装安全停止。'
    } catch (cause) {
      if (operation.value?.id === current.id && operation.value.status === 'running') {
        error.value = cause instanceof Error ? cause.message : '未能确认取消，请重新检查。'
        cancelling.value = false
      }
    }
  }

  onMounted(() => { void recheck() })
  onScopeDispose(() => lifetime.abort())
  return { plan, operation, recovery, reviewed, busy, cancelling, notice, error, planBlock, canInstall, progress, recheck, install, cancel }
}
