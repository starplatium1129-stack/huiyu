<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue'
import {
  isVoiceSetupOperation,
  voiceSetupApi,
  type VoiceSetupEngineId,
  type VoiceSetupOperation,
  type VoiceSetupPlan,
} from '@/api/inferenceSetupApi'
import { waitLocalSetupOperation } from '@/api/localSetupOperation'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { formatSetupBytes } from '@/utils/localSetupPreparation'

const props = defineProps<{
  engine: VoiceSetupEngineId
  blocked: boolean
  statusUnconfirmed: boolean
}>()
const emit = defineEmits<{ started: []; prepared: [operation: VoiceSetupOperation]; refresh: [] }>()

const plan = shallowRef<VoiceSetupPlan | null>(null)
const operation = shallowRef<VoiceSetupOperation | null>(null)
const checking = ref(false)
const busy = ref(false)
const cancelling = ref(false)
const uncertain = ref(false)
const message = ref('')
const error = ref('')
let disposed = false
let requestSeq = 0
let controller: AbortController | null = null
let activeOpId = ''

const enginePlan = computed(() => plan.value?.engines[props.engine] ?? null)
const visible = computed(() => {
  if (!isLocalStudioHost()) return false
  if (busy.value || uncertain.value || !!error.value) return true
  return !!enginePlan.value && !enginePlan.value.ready
})

const blockReason = computed(() => {
  if (!isLocalStudioHost()) return '请在运行绘遇的本机打开语音设置。'
  if (props.statusUnconfirmed) return '语音状态尚未确认，请先刷新检查。'
  if (!plan.value || !enginePlan.value || checking.value || busy.value) return ''
  if (!enginePlan.value.supported) return enginePlan.value.unsupportedReason || '当前设备暂不支持此原生语音引擎。'
  if (plan.value.freeBytes === null || plan.value.freeBytes < enginePlan.value.requiredBytes) {
    return `工作区可用空间不足，至少需要 ${formatSetupBytes(enginePlan.value.requiredBytes)}。`
  }
  return ''
})

const canStart = computed(() => !props.blocked && !checking.value && !busy.value && !uncertain.value && !!enginePlan.value && !enginePlan.value.ready && !blockReason.value)

const progressText = computed(() => {
  const op = operation.value
  if (!op || op.status !== 'running' || !op.totalBytes || !op.downloadedBytes) return ''
  return `${formatSetupBytes(op.downloadedBytes)} / ${formatSetupBytes(op.totalBytes)}`
})

async function loadPlan() {
  if (!isLocalStudioHost() || disposed) return
  const seq = ++requestSeq
  controller?.abort()
  controller = new AbortController()
  checking.value = true
  try {
    const [nextPlan, opEnv] = await Promise.all([
      voiceSetupApi.getPlan(controller.signal),
      voiceSetupApi.getOperation(controller.signal).catch(() => ({ ok: true as const, operation: null })),
    ])
    if (disposed || seq !== requestSeq) return
    plan.value = nextPlan
    const running = opEnv.operation && isVoiceSetupOperation(opEnv.operation) && opEnv.operation.status === 'running'
      ? opEnv.operation
      : null
    if (running && !busy.value) {
      activeOpId = running.id
      void followOperation(running)
    }
  } catch (cause) {
    if (disposed || seq !== requestSeq) return
    if (cause instanceof DOMException && cause.name === 'AbortError') return
    error.value = cause instanceof Error ? cause.message : '读取语音准备计划失败'
  } finally {
    if (!disposed && seq === requestSeq) checking.value = false
  }
}

async function followOperation(initial: VoiceSetupOperation) {
  busy.value = true
  uncertain.value = false
  error.value = ''
  operation.value = initial
  message.value = initial.message || '正在自动准备本机语音…'
  try {
    await waitLocalSetupOperation(
      { ok: true, operation: initial },
      {
        timeoutMs: 6 * 3600 * 1000,
        recoverJournal: true,
        onMessage: next => {
          if (next) message.value = next
        },
        onOperation: op => {
          if (isVoiceSetupOperation(op)) operation.value = op
        },
      },
    )
    if (disposed) return
    message.value = operation.value?.message || '原生语音已自动准备并启用。'
    error.value = ''
    activeOpId = ''
    emit('prepared', initial)
    await loadPlan()
  } catch (cause) {
    if (disposed) return
    const text = cause instanceof Error ? cause.message : '语音准备未完成'
    if (text.includes('待确认') || text.includes('连接')) {
      uncertain.value = true
      message.value = '与本机连接暂时中断，请点击「重新检查」核对后台准备结果（不会重复下载）。'
    } else {
      error.value = operation.value?.cancelled ? '已取消语音准备，已下载文件已保留，随时可重试。' : text
      activeOpId = ''
      await loadPlan()
    }
  } finally {
    if (!disposed) {
      busy.value = false
      cancelling.value = false
    }
  }
}

async function startPrepare() {
  if (!canStart.value || !plan.value) return
  emit('started')
  error.value = ''
  uncertain.value = false
  busy.value = true
  message.value = '正在提交语音自动准备任务…'
  const opId = activeOpId || (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : undefined)
  if (opId) activeOpId = opId
  try {
    const res = await voiceSetupApi.prepare({
      operationId: opId,
      workspacePath: plan.value.workspacePath,
      planId: plan.value.planId,
      reviewed: true,
      engine: props.engine,
    })
    if (disposed) return
    await followOperation(res.operation)
  } catch (cause) {
    if (disposed) return
    busy.value = false
    error.value = cause instanceof Error ? cause.message : '启动语音自动准备失败'
  }
}

async function cancelPrepare() {
  if (!operation.value?.id || cancelling.value) return
  cancelling.value = true
  try {
    await voiceSetupApi.cancel(operation.value.id)
    message.value = '正在取消语音准备…'
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '发送取消请求失败'
    cancelling.value = false
  }
}

function recheck() {
  error.value = ''
  uncertain.value = false
  emit('refresh')
  void loadPlan()
}

defineExpose({ recheck: loadPlan })
onMounted(() => { void loadPlan() })
watch(() => props.engine, () => {
  if (!busy.value) {
    error.value = ''
    void loadPlan()
  }
})
onScopeDispose(() => {
  disposed = true
  controller?.abort()
})
</script>

<template>
  <div v-if="visible" class="voice-auto-setup" :aria-label="enginePlan?.label || '一键准备本机语音'">
    <strong>一键准备 · {{ enginePlan?.label || (engine === 'voxcpm2' ? 'VoxCPM2 原生语音' : 'GPT-SoVITS 零 Python 日语语音') }}</strong>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="blockReason">{{ blockReason }}</p>
    <p v-else-if="busy || checking" role="status">
      {{ busy ? (message || '正在自动下载并配置原生语音…') : '正在检查可自动准备的语音组件…' }}
      <span v-if="progressText">（{{ progressText }}）</span>
    </p>
    <template v-if="enginePlan && !enginePlan.ready && !blockReason && !busy && !checking && !uncertain">
      <p>将自动补齐：{{ enginePlan.missingSteps.join('、') }}。全程免 Python，完成后自动启用，保留已有自定义声线。</p>
      <p>
        {{ enginePlan.downloadBytes ? `预计下载 ${formatSetupBytes(enginePlan.downloadBytes)}` : '组件已在本地，可直接启用' }}，
        需预留约 {{ formatSetupBytes(enginePlan.requiredBytes) }} 空间。
      </p>
    </template>
    <div class="voice-auto-actions">
      <button
        v-if="!blockReason && !uncertain && enginePlan && !enginePlan.ready"
        class="btn btn-primary btn-sm"
        type="button"
        :disabled="!canStart"
        @click="startPrepare"
      >
        {{ busy ? '准备中…' : '一键下载并启用' }}
      </button>
      <button
        v-if="busy && operation?.cancelAllowed !== false && !uncertain"
        class="btn btn-quiet btn-sm"
        type="button"
        :disabled="cancelling"
        @click="cancelPrepare"
      >
        {{ cancelling ? '取消中…' : '取消准备' }}
      </button>
      <button
        v-if="uncertain || error || blockReason"
        class="btn btn-quiet btn-sm"
        type="button"
        :disabled="checking || busy"
        @click="recheck"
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
