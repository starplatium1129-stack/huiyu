<script setup lang="ts">
import { computed, onMounted, watch } from 'vue'
import { useVoiceRunnerSetup } from '@/composables/control/useInferenceSetup'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { formatSetupBytes } from '@/utils/localSetupPreparation'
import type { VoiceSetupStatus } from '@/types/api'
import type { InferenceSetupOperation } from '@/api/inferenceSetupApi'

const props = defineProps<{
  status: VoiceSetupStatus
  engine?: 'voxcpm2' | 'gpt-sovits-native'
  blocked: boolean
  statusUnconfirmed: boolean
}>()
const emit = defineEmits<{ started: []; installed: [operation: InferenceSetupOperation]; refresh: [] }>()
const setup = useVoiceRunnerSetup(computed(() => props.blocked), op => emit('installed', op))
const { plan, nativeRunners, busy, checking, canCancel, message, error, operationUncertain, runnerOperation } = setup
const isGsv = computed(() => props.engine === 'gpt-sovits-native')
const target = computed(() => isGsv.value ? 'onnx-runtime' : props.status.checks.voxcpmNativeBin ? 'cuda-runtime' : 'voxcpm2')
const cuda = computed(() => nativeRunners.value?.cudaRuntime)
const ort = computed(() => nativeRunners.value?.onnxRuntime)
const runner = computed(() => nativeRunners.value?.runners.find(item => item.id === 'voxcpm2'))
const item = computed(() => target.value === 'onnx-runtime' ? ort.value : target.value === 'cuda-runtime' ? cuda.value : runner.value)
const license = computed(() => cuda.value?.sources?.find(source => source.licenseUrl)?.licenseUrl)
const unavailable = computed(() => {
  const checks = props.status.checks
  if (!isLocalStudioHost()) return '请在运行绘遇的本机打开语音设置。'
  if (!isGsv.value && checks.voxcpmNativeDisabled) return 'AICS_VOXCPM_NATIVE=0 已禁用原生语音。请先解除禁用并重启绘遇。'
  if (!isGsv.value && checks.voxcpmNativeOverride && !checks.voxcpmNativeBin) return '自定义 AICS_VOXCPM_NATIVE_BIN 路径无效。请修正路径或取消指定后重启绘遇。'
  return ''
})
const reason = computed(() => {
  if (unavailable.value) return unavailable.value
  if (props.statusUnconfirmed) return '语音状态尚未确认，请重新检查。'
  if (!plan.value || checking.value || busy.value) return ''
  if (setup.workspacePending.value || props.status.workspacePath !== plan.value.workspacePath) return '工作区已变更，请重启绘遇后重新检查。'
  if (!item.value) return '此版本没有语音修复清单，请更新桌面端。'
  if (!item.value.supported) return target.value === 'onnx-runtime'
    ? 'ONNX Runtime 需要受支持的 Windows 10 22H2 或更新版本（x64）。'
    : '自动修复需要受支持的 Windows x64、NVIDIA 显卡和驱动。'
  if (target.value === 'voxcpm2' && !runner.value?.manifestAvailable) return '安装包未提供适配本机显卡的 VoxCPM2 执行器。请使用含对应架构的安装包，保留现有 AI 工作区。'
  if (plan.value.freeBytes === null || plan.value.freeBytes < item.value.requiredBytes) return '请确认工作区可用空间至少为 ' + formatSetupBytes(item.value.requiredBytes)
  if (item.value.installed && !item.value.outdated) return '安装清单和语音检查结果不一致，请刷新语音状态。'
  return ''
})
const ready = computed(() => !reason.value && setup.canInstallRunner(target.value))
const progress = computed(() => {
  const op = runnerOperation.value
  if (!op?.totalBytes || !op.downloadedBytes || op.status !== 'running') return ''
  return formatSetupBytes(op.downloadedBytes) + ' / ' + formatSetupBytes(op.totalBytes)
})
function repair() {
  if (!ready.value) return
  emit('started')
  void setup.installNativeRunner(target.value)
}
function inspect() {
  if (unavailable.value) return
  // Loading a different workspace plan first would lose the recovery ID.
  if (operationUncertain.value && plan.value) void setup.reconcile()
  else void setup.recheck()
}
const retryBlocked = computed(() => props.blocked || checking.value || (busy.value && !operationUncertain.value))
function recheck() {
  if (unavailable.value || retryBlocked.value) return
  // Keep unresolved work bound to its receipt. When idle, refresh the voice
  // checks first; the status watcher reads a new plan only if still needed.
  if (operationUncertain.value) inspect()
  else emit('refresh')
}
defineExpose({ operationUncertain, retryBlocked, recheck, locked: busy })
onMounted(inspect)
watch(() => props.status, inspect)
</script>

<template>
  <div class="voice-repair" :aria-label="isGsv ? 'GPT-SoVITS 原生运行环境' : 'VoxCPM2 运行环境'">
    <strong>{{ target === 'onnx-runtime' ? '未检测到共享 ONNX Runtime 运行库' : target === 'voxcpm2' ? '未检测到可用的 VoxCPM2 执行器' : '未检测到共享 CUDA 运行库' }}</strong>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="reason">{{ reason }}</p>
    <p v-else-if="busy || checking" role="status">{{ busy ? message || '正在准备原生语音组件…' : '正在检查本机组件…' }} {{ progress }}</p>
    <template v-if="item && !reason && !busy && !checking && !operationUncertain">
      <p>{{ target === 'onnx-runtime' ? '仅补齐 Microsoft ONNX Runtime。GPT-SoVITS 还需原生执行器、基础模型和声线' : target === 'voxcpm2' ? '补齐执行器与所需的共享 CUDA' : '只补齐共享 CUDA，若 VoxCPM2 已能正常朗读可跳过' }}。保留模型、声线和设置。</p>
      <p>{{ item.downloadBytes ? '最多下载 ' + formatSetupBytes(item.downloadBytes) : '可从本机恢复，无需下载' }}。
        <template v-if="target !== 'onnx-runtime' && cuda?.downloadBytes">点击修复即接受 <a :href="license || 'https://docs.nvidia.com/cuda/eula/index.html'" target="_blank" rel="noopener noreferrer">NVIDIA CUDA 许可</a>。</template>
      </p>
    </template>
    <div v-if="!unavailable" class="voice-repair-actions">
      <button v-if="!reason && !operationUncertain" class="btn btn-primary btn-sm" type="button" :disabled="!ready" @click="repair">{{ busy ? '修复中…' : '一键修复语音环境' }}</button>
      <button v-if="busy && canCancel && !operationUncertain" class="btn btn-quiet btn-sm" type="button" @click="setup.cancel">取消修复</button>
      <button v-if="operationUncertain || error || reason" class="btn btn-quiet btn-sm" type="button" :disabled="retryBlocked" @click="recheck">重新检查</button>
    </div>
  </div>
</template>

<style scoped>
.voice-repair { display: grid; gap: var(--s-2); min-inline-size: 0; padding: var(--s-3) var(--s-4); border: 1px solid var(--border-strong); border-radius: var(--r-md); background: var(--bg-base); overflow-wrap: anywhere; }
.voice-repair strong { font-size: var(--fs-label-sm); color: var(--text-primary); }
.voice-repair p { margin: 0; font-size: var(--fs-label-xs); line-height: 1.6; color: var(--text-secondary); }
.voice-repair p[role='alert'] { color: var(--danger-text); }
.voice-repair-actions { display: flex; flex-wrap: wrap; gap: var(--s-2); }
</style>
