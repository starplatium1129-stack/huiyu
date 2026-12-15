<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue'
import {
  isVoiceSetupOperation,
  voiceSetupApi,
  type VoiceSetupEngineId,
  type VoiceSetupOperation,
  type VoiceSetupPlan,
} from '@/api/inferenceSetupApi'
import { ApiClientError } from '@/api/client'
import { waitLocalSetupOperation } from '@/api/localSetupOperation'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { readSetupRecovery, readVoiceSetupRecovery, saveVoiceSetupRecovery, type VoiceSetupRecovery } from '@/storage/inferenceSetupRecovery'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { formatSetupBytes } from '@/utils/localSetupPreparation'

const props = defineProps<{
  engine: VoiceSetupEngineId
  workspace: string
  blocked: boolean
  statusUnconfirmed: boolean
}>()
const emit = defineEmits<{ started: []; prepared: [operation: VoiceSetupOperation, verified: boolean]; refresh: [] }>()

const plan = shallowRef<VoiceSetupPlan | null>(null)
const operation = shallowRef<VoiceSetupOperation | null>(null)
const checking = ref(false)
const busy = ref(false)
const cancelling = ref(false)
const message = ref('')
const error = ref('')
const controller = new AbortController()
const owner = runtimeResourceIdentity()
const recovery = shallowRef<VoiceSetupRecovery | null>(null)
const operationUncertain = computed(() => !!recovery.value && !busy.value)
const locked = computed(() => busy.value || !!recovery.value)
const retryBlocked = computed(() => busy.value || checking.value)
const displayedEngine = computed(() => recovery.value?.engine ?? props.engine)
const enginePlan = computed(() => plan.value?.engines[displayedEngine.value] ?? null)
const visible = computed(() => isLocalStudioHost() && (locked.value || !!error.value || (enginePlan.value && !enginePlan.value.ready)))

const blockReason = computed(() => {
  if (locked.value || checking.value) return ''
  if (props.statusUnconfirmed) return '语音状态尚未确认，请先刷新检查。'
  if (!plan.value || !enginePlan.value) return ''
  if (!enginePlan.value.supported) return enginePlan.value.unsupportedReason || '当前设备暂不支持此原生语音引擎。'
  if (enginePlan.value.profileConflict) return enginePlan.value.profileConflict
  if (plan.value.freeBytes === null || plan.value.freeBytes < enginePlan.value.requiredBytes) {
    return `工作区可用空间不足，至少需要 ${formatSetupBytes(enginePlan.value.requiredBytes)}。`
  }
  return ''
})

const canStart = computed(() => !props.blocked && !checking.value && !locked.value && !!enginePlan.value && !enginePlan.value.ready && !blockReason.value)
const progressText = computed(() => {
  const op = operation.value
  if (!op || op.status !== 'running' || !op.totalBytes || !op.downloadedBytes) return ''
  return `${formatSetupBytes(op.downloadedBytes)} / ${formatSetupBytes(op.totalBytes)}`
})

function assertCurrent(expected?: VoiceSetupRecovery) {
  controller.signal.throwIfAborted()
  if (owner !== runtimeResourceIdentity()) throw new Error('工作区已变化，请回到原目录核对。')
  if (!expected) return
  const saved = readVoiceSetupRecovery(props.workspace)
  if (!saved || saved.id !== expected.id || saved.runtimeId !== expected.runtimeId
    || saved.planId !== expected.planId || saved.engine !== expected.engine || saved.startedAt !== expected.startedAt) {
    throw new Error('语音准备记录已变化，请重新核对进度。')
  }
}

function accept(value: unknown, expected: VoiceSetupRecovery): VoiceSetupOperation {
  assertCurrent(expected)
  if (!isVoiceSetupOperation(value) || value.id !== expected.id || value.workspacePath !== expected.workspace
    || value.planId !== expected.planId || value.voiceEngine !== expected.engine
    || (expected.startedAt !== undefined && value.startedAt !== expected.startedAt)) {
    throw new Error('返回的记录与原语音操作不符。')
  }
  operation.value = value
  message.value = value.message
  return value
}

async function refreshPlan() {
  plan.value = null
  const next = await voiceSetupApi.getPlan(controller.signal)
  assertCurrent()
  if (next.workspacePath !== props.workspace) throw new Error('工作区已变更，请重启绘遇后重新检查。')
  plan.value = next
}

async function release(record: VoiceSetupRecovery) {
  assertCurrent(record)
  await saveVoiceSetupRecovery(record.workspace, null, record.id)
  recovery.value = null
  operation.value = null
}

async function follow(initial: VoiceSetupOperation, record: VoiceSetupRecovery) {
  busy.value = true
  accept(initial, record)
  if (initial.status === 'running') {
    if (record.startedAt === undefined) {
      record = { ...record, startedAt: initial.startedAt }
      await saveVoiceSetupRecovery(record.workspace, record, record.id)
      recovery.value = record
    }
    try {
      // Disposing this view detaches observation only. Cancellation is explicit.
      await waitLocalSetupOperation({ ok: true, operation: initial }, {
        signal: controller.signal, observeOnly: true, timeoutMs: 6 * 3600 * 1000,
        recoverJournal: true, runtimeId: record.runtimeId,
        onOperation: value => accept(value, record),
      })
    } catch (cause) {
      if (operation.value?.status !== 'failed') throw cause
    }
  }
  const final = accept(operation.value, record)
  if (final.status === 'running') throw new Error('尚未收到语音准备结果。')
  await release(record)
  assertCurrent()
  if (final.status === 'completed') {
    // A cancel request may have been rejected because this job already finished.
    error.value = ''
    // The worker switched engines. Check the actual voice pack as well as
    // runtime files before reporting readiness, even on journal recovery.
    let verified = false
    try {
      await refreshPlan()
      verified = plan.value?.engines[final.voiceEngine]?.ready === true
    } finally {
      assertCurrent()
      emit('prepared', final, verified)
    }
  } else {
    error.value = final.cancelled ? '已取消语音准备，已下载文件已保留。' : final.error || final.message || '语音准备未完成'
    emit('refresh')
    await refreshPlan()
  }
}

async function recover(record: VoiceSetupRecovery) {
  const { operation: value, runtimeId } = await voiceSetupApi.getOperation(controller.signal, record.id)
  assertCurrent(record)
  if (!value && runtimeId !== record.runtimeId) {
    await release(record)
    error.value = '重启后未查到原编号。请核对已安装的组件，再决定是否重新提交。'
    emit('refresh')
    await refreshPlan()
    return
  }
  if (!value) throw new Error('尚未查到原编号。仍无记录时请完全退出并重启绘遇后再检查。')
  if (runtimeId !== record.runtimeId && value.status === 'running') throw new Error('后台已重启，尚未收到原任务的结束记录。')
  await follow(accept(value, record), record)
}

function report(cause: unknown) {
  if (controller.signal.aborted) return
  const detail = cause instanceof Error ? cause.message : '无法读取语音准备状态。'
  error.value = recovery.value ? '语音准备结果待确认，请点「重新检查」核对原编号，不会重复下载。' + detail : detail
}

async function loadPlan(refreshStatus = false) {
  if (!isLocalStudioHost() || retryBlocked.value) return
  checking.value = true
  error.value = ''
  try {
    assertCurrent()
    // A journal lookup always takes priority over the latest, possibly unrelated, operation.
    const saved = readVoiceSetupRecovery(props.workspace)
    recovery.value = saved
    if (saved) return await recover(saved)
    if (refreshStatus) emit('refresh')
    plan.value = null
    const { operation: current, runtimeId } = await voiceSetupApi.getOperation(controller.signal)
    assertCurrent()
    if (current?.kind === 'prepare-voice-engine' && current.status === 'running') {
      if (!isVoiceSetupOperation(current) || current.workspacePath !== props.workspace) {
        throw new Error('其他工作区正在准备语音，请到原工作区查看进度。')
      }
      const record = { id: current.id, workspace: current.workspacePath, runtimeId, planId: current.planId,
        engine: current.voiceEngine, startedAt: current.startedAt }
      await saveVoiceSetupRecovery(record.workspace, record)
      recovery.value = record
      await follow(current, record)
    } else await refreshPlan()
  } catch (cause) {
    report(cause)
  } finally {
    checking.value = false
    busy.value = false
    cancelling.value = false
  }
}

async function startPrepare() {
  const selected = plan.value
  if (!canStart.value || !selected) return
  const engine = props.engine
  emit('started')
  error.value = ''
  busy.value = true
  message.value = '正在提交语音自动准备任务…'
  try {
    const before = await voiceSetupApi.getOperation(controller.signal)
    assertCurrent()
    if (before.operation?.status === 'running') throw new Error('控制室另有操作进行中，请等待结束后再试。')
    if (readSetupRecovery(selected.workspacePath)) throw new Error('另有原生安装回执待核对，请先在原安装入口重新检查。')
    const record = { id: crypto.randomUUID(), workspace: selected.workspacePath, runtimeId: before.runtimeId,
      planId: selected.planId, engine }
    await saveVoiceSetupRecovery(record.workspace, record)
    recovery.value = record
    let dispatched = false
    let initial: VoiceSetupOperation
    try {
      const binding = await getDesktopCapabilities()?.getWorkspace()
      assertCurrent(record)
      if (props.blocked || props.statusUnconfirmed || props.engine !== engine || plan.value !== selected
        || (binding && (binding.restartRequired || binding.activeRoot !== record.workspace))) {
        throw new Error('语音方式或工作区已变化，未提交请求。请重新检查。')
      }
      dispatched = true
      const result = await voiceSetupApi.prepare({ operationId: record.id, workspacePath: record.workspace,
        planId: record.planId, reviewed: true, engine })
      initial = result.operation
    } catch (cause) {
      if (dispatched && !(cause instanceof ApiClientError && cause.kind === 'http'
        && cause.status >= 400 && cause.status < 500 && cause.code !== 'OPERATION_EXISTS')) {
        return await recover(record)
      }
      // A definite rejection, or leaving before dispatch, cannot own a background task.
      if (owner === runtimeResourceIdentity()) {
        await saveVoiceSetupRecovery(record.workspace, null, record.id)
        recovery.value = null
        if (!controller.signal.aborted) await refreshPlan()
      }
      throw cause
    }
    await follow(initial, record)
  } catch (cause) {
    report(cause)
  } finally {
    busy.value = false
    cancelling.value = false
  }
}

async function cancelPrepare() {
  const current = operation.value
  const record = recovery.value
  if (!current?.cancelAllowed || current.status !== 'running' || !record || !busy.value || cancelling.value) return
  cancelling.value = true
  try {
    accept(current, record)
    await voiceSetupApi.cancel(current.id)
    if (recovery.value?.id === record.id && operation.value?.status === 'running') message.value = '正在取消语音准备…'
  } catch (cause) {
    if (recovery.value?.id !== record.id || !busy.value || operation.value?.status !== 'running') return
    error.value = cause instanceof Error ? cause.message : '发送取消请求失败'
    cancelling.value = false
  }
}

defineExpose({ recheck: loadPlan, operationUncertain, locked, retryBlocked })
onMounted(() => { void loadPlan() })
watch(() => props.engine, () => {
  if (!locked.value) void loadPlan()
})
onScopeDispose(() => controller.abort())
</script>

<template>
  <div v-if="visible" class="voice-auto-setup" :aria-label="enginePlan?.label || '一键准备本机语音'">
    <strong>一键准备 · {{ enginePlan?.label || (displayedEngine === 'voxcpm2' ? 'VoxCPM2 原生语音' : 'GPT-SoVITS 零 Python 日语语音') }}</strong>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="blockReason">{{ blockReason }}</p>
    <p v-else-if="busy || checking" role="status">
      {{ busy ? (message || '正在自动下载并配置原生语音…') : '正在检查可自动准备的语音组件…' }}
      <span v-if="progressText">（{{ progressText }}）</span>
    </p>
    <template v-if="enginePlan && !enginePlan.ready && !blockReason && !locked && !checking">
      <p>将自动补齐：{{ enginePlan.missingSteps.join('、') }}。全程免 Python，完成后自动启用，保留已有自定义声线。</p>
      <p>
        {{ enginePlan.downloadBytes ? `预计下载 ${formatSetupBytes(enginePlan.downloadBytes)}` : '组件已在本地，可直接启用' }}，
        需预留约 {{ formatSetupBytes(enginePlan.requiredBytes) }} 空间。
      </p>
    </template>
    <div class="voice-auto-actions">
      <button
        v-if="!blockReason && !operationUncertain && enginePlan && !enginePlan.ready"
        class="btn btn-primary btn-sm"
        type="button"
        :disabled="!canStart"
        @click="startPrepare"
      >
        {{ busy ? '准备中…' : '一键下载并启用' }}
      </button>
      <button
        v-if="busy && operation?.status === 'running' && operation.cancelAllowed"
        class="btn btn-quiet btn-sm"
        type="button"
        :disabled="cancelling"
        @click="cancelPrepare"
      >
        {{ cancelling ? '取消中…' : '取消准备' }}
      </button>
      <button
        v-if="operationUncertain || error || blockReason"
        class="btn btn-quiet btn-sm"
        type="button"
        :disabled="checking || busy"
        @click="loadPlan(true)"
      >
        重新检查
      </button>
    </div>
  </div>
</template>

<style scoped>
.voice-auto-setup {
  display: grid;
  gap: var(--s-2);
  min-inline-size: 0;
  padding: var(--s-3) var(--s-4);
  border: 1px solid var(--border-strong);
  border-radius: var(--r-md);
  background: var(--bg-base);
  overflow-wrap: anywhere;
}
.voice-auto-setup strong {
  font-size: var(--fs-label-sm);
  color: var(--text-primary);
}
.voice-auto-setup p {
  margin: 0;
  font-size: var(--fs-label-xs);
  line-height: 1.6;
  color: var(--text-secondary);
}
.voice-auto-setup p[role='alert'] {
  color: var(--danger-text);
}
.voice-auto-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-2);
}
</style>
