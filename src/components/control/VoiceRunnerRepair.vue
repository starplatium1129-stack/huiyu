<script setup lang="ts">
import { voiceRunnerRepairText } from '@/i18n/voiceRunnerRepair'

import { computed, onMounted, watch } from 'vue'
import { useVoiceRunnerSetup } from '@/composables/control/useInferenceSetup'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { formatSetupBytes } from '@/utils/localSetupPreparation'
import type { VoiceSetupStatus } from '@/types/api'
import type { InferenceSetupOperation } from '@/api/inferenceSetupApi'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'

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
  if (!isLocalStudioHost()) return voiceRunnerRepairText('localOnly')
  if (!isGsv.value && checks.voxcpmNativeDisabled) return voiceRunnerRepairText('disabled')
  if (!isGsv.value && checks.voxcpmNativeOverride && !checks.voxcpmNativeBin) return voiceRunnerRepairText('customRunnerInvalid')
  return ''
})
const reason = computed(() => {
  if (unavailable.value) return unavailable.value
  if (props.statusUnconfirmed) return voiceRunnerRepairText('unknown')
  if (!plan.value || checking.value || busy.value) return ''
  if (setup.workspacePending.value || props.status.workspacePath !== plan.value.workspacePath) return voiceRunnerRepairText('workspaceChanged')
  if (!item.value) return voiceRunnerRepairText('manifestMissing')
  if (!item.value.supported) return target.value === 'onnx-runtime'
    ? voiceRunnerRepairText('ortRequirements')
    : voiceRunnerRepairText('requirements')
  if (target.value === 'voxcpm2' && !runner.value?.manifestAvailable) return voiceRunnerRepairText('architectureMissing')
  if (plan.value.freeBytes === null || plan.value.freeBytes < item.value.requiredBytes) return voiceRunnerRepairText('requiredSpace') + formatSetupBytes(item.value.requiredBytes)
  if (item.value.installed && !item.value.outdated) return voiceRunnerRepairText('mismatch')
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
const statusLabel = computed(() => {
  if (unavailable.value) return voiceRunnerRepairText('statusBlocked')
  if (operationUncertain.value) return voiceRunnerRepairText('statusUnknown')
  if (busy.value) return voiceRunnerRepairText('statusRepairing')
  if (checking.value) return voiceRunnerRepairText('statusChecking')
  if (error.value || reason.value) return voiceRunnerRepairText('statusNeedsCheck')
  return voiceRunnerRepairText('statusReady')
})
const statusState = computed(() => {
  if (unavailable.value) return 'blocked'
  if (operationUncertain.value) return 'unknown'
  if (busy.value) return 'busy'
  if (checking.value) return 'checking'
  if (error.value || reason.value) return 'needs-check'
  return 'ready'
})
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
  <div class="voice-repair" :data-state="statusState" :aria-label="isGsv ? voiceRunnerRepairText('gsv') : voiceRunnerRepairText('vox')">
    <div class="voice-repair-heading">
      <div class="voice-repair-title">
        <strong>{{ target === 'onnx-runtime' ? voiceRunnerRepairText('ortMissing') : target === 'voxcpm2' ? voiceRunnerRepairText('runnerMissing') : voiceRunnerRepairText('cudaMissing') }}</strong>
        <div class="voice-repair-chips" :aria-label="voiceRunnerRepairText('diagnostics')">
          <span class="voice-repair-chip">{{ isGsv ? voiceRunnerRepairText('capabilityOnnx') : voiceRunnerRepairText('capabilityCuda') }}</span>
          <span class="voice-repair-chip">{{ voiceRunnerRepairText('capabilityNative') }}</span>
          <span class="voice-repair-chip">{{ voiceRunnerRepairText('capabilityPreserve') }}</span>
        </div>
      </div>
      <span class="voice-repair-status" role="status">
        <span class="voice-repair-status-dot" :data-state="statusState" aria-hidden="true" />
        {{ statusLabel }}
      </span>
    </div>

    <div class="voice-repair-message">
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-else-if="reason">{{ reason }}</p>
      <p v-else-if="busy || checking" role="status">{{ busy ? message || voiceRunnerRepairText('preparing') : voiceRunnerRepairText('checking') }} {{ progress }}</p>
    </div>

    <details v-if="item && !reason && !busy && !checking && !operationUncertain" class="voice-repair-details">
      <StudioDisclosureSummary>{{ voiceRunnerRepairText('diagnostics') }}</StudioDisclosureSummary>
      <div data-disclosure-content class="voice-repair-diagnostics">
        <p>{{ voiceRunnerRepairText('keep', { value: target === 'onnx-runtime' ? voiceRunnerRepairText('ortOnly') : target === 'voxcpm2' ? voiceRunnerRepairText('runnerAndCuda') : voiceRunnerRepairText('cudaOnly') }) }}</p>
        <p>{{ item.downloadBytes ? voiceRunnerRepairText('maximum') + formatSetupBytes(item.downloadBytes) : voiceRunnerRepairText('localRestore') }}。
          <template v-if="target !== 'onnx-runtime' && cuda?.downloadBytes">{{ voiceRunnerRepairText('terms') }}<a :href="license || 'https://docs.nvidia.com/cuda/eula/index.html'" target="_blank" rel="noopener noreferrer">{{ voiceRunnerRepairText('cudaLicense') }}</a>。</template>
        </p>
      </div>
    </details>

    <div v-if="!unavailable" class="voice-repair-actions">
      <button v-if="!reason && !operationUncertain" class="btn btn-primary btn-sm" type="button" :disabled="!ready" @click="repair">{{ busy ? voiceRunnerRepairText('repairing') : voiceRunnerRepairText('repair') }}</button>
      <button v-if="busy && canCancel && !operationUncertain" class="btn btn-quiet btn-sm" type="button" @click="setup.cancel">{{ voiceRunnerRepairText('cancel') }}</button>
      <button v-if="operationUncertain || error || reason" class="btn btn-quiet btn-sm" type="button" :disabled="retryBlocked" @click="recheck">{{ voiceRunnerRepairText('recheck') }}</button>
    </div>
  </div>
</template>

<style scoped>
.voice-repair { display: grid; gap: var(--s-3); min-inline-size: 0; padding: var(--s-3) var(--s-4); border: 1px solid var(--border-strong); border-radius: var(--r-md); background: var(--bg-base); overflow-wrap: anywhere; }
.voice-repair-heading { display: flex; flex-wrap: wrap; align-items: flex-start; gap: var(--s-2); }
.voice-repair-title { display: grid; gap: var(--s-2); flex: 1 1 16rem; min-inline-size: 0; }
.voice-repair-title strong { font-size: var(--fs-label-sm); color: var(--text-primary); }
.voice-repair-chips { display: flex; flex-wrap: wrap; gap: var(--s-1); }
.voice-repair-chip { display: inline-flex; align-items: center; min-block-size: 1.5rem; padding: 0 var(--s-2); border: 1px solid var(--border-soft); border-radius: 999px; color: var(--text-secondary); background: var(--bg-base); font-size: var(--fs-label-xs); }
.voice-repair-status { display: inline-flex; align-items: center; gap: var(--s-1); flex: 0 1 auto; color: var(--text-secondary); font-size: var(--fs-label-xs); white-space: nowrap; }
.voice-repair-status-dot { inline-size: .5rem; block-size: .5rem; flex: 0 0 .5rem; border-radius: 50%; background: var(--text-secondary); }
.voice-repair-status-dot[data-state='ready'] { background: var(--text-primary); }
.voice-repair-status-dot[data-state='needs-check'], .voice-repair-status-dot[data-state='blocked'] { background: var(--danger-text); }
.voice-repair-status-dot[data-state='busy'], .voice-repair-status-dot[data-state='checking'] { opacity: .55; }
.voice-repair-message { display: grid; gap: var(--s-1); }
.voice-repair p { margin: 0; font-size: var(--fs-label-xs); line-height: 1.6; color: var(--text-secondary); }
.voice-repair p[role='alert'] { color: var(--danger-text); }
.voice-repair-details { border-block-start: 1px solid var(--border-soft); padding-block-start: var(--s-2); }
.voice-repair-diagnostics { display: grid; gap: var(--s-2); }
.voice-repair-actions { display: flex; flex-wrap: wrap; gap: var(--s-2); }
</style>
