<script setup lang="ts">
import { voiceAutoSetupCardText } from '@/i18n/voiceAutoSetupCard'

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
import SystemDriveDownloadModal from '@/components/control/SystemDriveDownloadModal.vue'
import { useSystemDriveGuard } from '@/composables/control/useSystemDriveGuard'

const systemDrive = useSystemDriveGuard()

const props = defineProps<{
  engine: VoiceSetupEngineId
  workspace: string
  blocked: boolean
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
const retryBlocked = computed(() => busy.value || checking.value)
const displayedEngine = computed(() => operation.value?.voiceEngine ?? props.engine)
const enginePlan = computed(() => plan.value?.engines[displayedEngine.value] ?? null)
const visible = computed(() => isLocalStudioHost() && (busy.value || !!error.value || (enginePlan.value && !enginePlan.value.ready)))

const blockReason = computed(() => {
  if (busy.value || checking.value) return ''
  if (!plan.value || !enginePlan.value) return ''
  if (!enginePlan.value.supported) return enginePlan.value.unsupportedReason || voiceAutoSetupCardText('unsupported')
  if (enginePlan.value.profileConflict) return enginePlan.value.profileConflict
  if (plan.value.freeBytes === null || plan.value.freeBytes < enginePlan.value.requiredBytes) {
    return voiceAutoSetupCardText('lowSpace', { value: formatSetupBytes(enginePlan.value.requiredBytes) })
  }
  return ''
})

const canStart = computed(() => !props.blocked && !checking.value && !busy.value && !!enginePlan.value && !enginePlan.value.ready && !blockReason.value)
const progressText = computed(() => {
  const op = operation.value
  if (!op || op.status !== 'running' || !op.totalBytes || !op.downloadedBytes) return ''
  return `${formatSetupBytes(op.downloadedBytes)} / ${formatSetupBytes(op.totalBytes)}`
})

async function refreshPlan() {
  const next = await voiceSetupApi.getPlan(controller.signal)
  if (!controller.signal.aborted) plan.value = next
}

async function follow(initial: VoiceSetupOperation) {
  busy.value = true
  operation.value = initial
  message.value = initial.message
  if (initial.status === 'running') {
    try {
      await waitLocalSetupOperation({ ok: true, operation: initial }, {
        signal: controller.signal, observeOnly: true, timeoutMs: 6 * 3600 * 1000,
        onOperation: value => {
          if (isVoiceSetupOperation(value)) {
            operation.value = value
            message.value = value.message
          }
        },
      })
    } catch (cause) {
      if (operation.value?.status !== 'failed') throw cause
    }
  }
  const final = operation.value
  operation.value = null
  if (!final || controller.signal.aborted) return
  if (final.status === 'completed') {
    error.value = ''
    let verified = false
    try {
      await refreshPlan()
      verified = plan.value?.engines[final.voiceEngine]?.ready === true
    } finally {
      if (!controller.signal.aborted) emit('prepared', final, verified)
    }
  } else {
    error.value = final.cancelled ? voiceAutoSetupCardText('cancelled') : final.error || final.message || voiceAutoSetupCardText('incomplete')
    emit('refresh')
    await refreshPlan()
  }
}

function report(cause: unknown) {
  if (controller.signal.aborted) return
  error.value = cause instanceof Error ? cause.message : voiceAutoSetupCardText('readFailed')
}

async function loadPlan(refreshStatus = false) {
  if (!isLocalStudioHost() || retryBlocked.value) return
  checking.value = true
  error.value = ''
  try {
    if (refreshStatus) emit('refresh')
    const { operation: current } = await voiceSetupApi.getOperation(controller.signal)
    if (controller.signal.aborted) return
    if (current?.status === 'running' && isVoiceSetupOperation(current) && current.workspacePath === props.workspace) {
      await follow(current)
    } else {
      await refreshPlan()
    }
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
  emit('started')
  error.value = ''
  busy.value = true
  message.value = voiceAutoSetupCardText('submitting')
  try {
    const result = await voiceSetupApi.prepare({
      workspacePath: selected.workspacePath,
      planId: selected.planId,
      reviewed: true,
      engine: props.engine,
    }, controller.signal)
    await follow(result.operation)
  } catch (cause) {
    report(cause)
    if (!controller.signal.aborted) await refreshPlan().catch(() => {})
  } finally {
    busy.value = false
    cancelling.value = false
  }
}

async function cancelPrepare() {
  const current = operation.value
  if (!current?.cancelAllowed || current.status !== 'running' || !busy.value || cancelling.value) return
  cancelling.value = true
  try {
    await voiceSetupApi.cancel(current.id)
    if (operation.value?.id === current.id && operation.value.status === 'running') message.value = voiceAutoSetupCardText('cancelPending')
  } catch (cause) {
    if (operation.value?.id === current.id && operation.value.status === 'running') {
      error.value = cause instanceof Error ? cause.message : voiceAutoSetupCardText('cancelFailed')
      cancelling.value = false
    }
  }
}

function requestStartPrepare() {
  void systemDrive.guard(() => startPrepare(), {
    workspacePath: props.workspace,
    needsDownload: (enginePlan.value?.downloadBytes ?? 0) > 0,
  })
}

defineExpose({ recheck: loadPlan, locked: busy, retryBlocked })
onMounted(() => { void loadPlan() })
watch(() => props.engine, () => {
  if (!busy.value) void loadPlan()
})
onScopeDispose(() => controller.abort())
</script>

<template>
  <div v-if="visible" class="voice-auto-setup" :aria-label="enginePlan?.label || voiceAutoSetupCardText('title')">
    <div class="voice-auto-head">
      <strong>{{ voiceAutoSetupCardText('setup', { value: enginePlan?.label || (displayedEngine === 'voxcpm2' ? voiceAutoSetupCardText('vox') : voiceAutoSetupCardText('gsv')) }) }}</strong>
      <div class="voice-auto-actions">
        <button
          v-if="!blockReason && enginePlan && !enginePlan.ready"
          class="btn btn-primary btn-sm"
          type="button"
          :disabled="!canStart"
          @click="requestStartPrepare"
        >
          {{ busy ? voiceAutoSetupCardText('preparing') : voiceAutoSetupCardText('enable') }}
        </button>
        <button
          v-if="busy && operation?.status === 'running' && operation.cancelAllowed"
          class="btn btn-quiet btn-sm"
          type="button"
          :disabled="cancelling"
          @click="cancelPrepare"
        >
          {{ cancelling ? voiceAutoSetupCardText('cancelling') : voiceAutoSetupCardText('cancel') }}
        </button>
        <button
          v-if="error || blockReason"
          class="btn btn-quiet btn-sm"
          type="button"
          :disabled="checking || busy"
          @click="loadPlan(true)"
        >{{ voiceAutoSetupCardText('recheck') }}</button>
      </div>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="blockReason">{{ blockReason }}</p>
    <p v-else-if="busy || checking" role="status">
      {{ busy ? (message || voiceAutoSetupCardText('downloading')) : voiceAutoSetupCardText('checking') }}
      <span v-if="progressText">（{{ progressText }}）</span>
    </p>
    <p v-else-if="enginePlan && !enginePlan.ready">
      {{ enginePlan.missingSteps.join(' · ') }} · {{ voiceAutoSetupCardText('space', { value: enginePlan.downloadBytes ? voiceAutoSetupCardText('download', { value: formatSetupBytes(enginePlan.downloadBytes) }) : voiceAutoSetupCardText('local'), value2: formatSetupBytes(enginePlan.requiredBytes) }) }}
    </p>
    <SystemDriveDownloadModal
      v-model:open="systemDrive.open.value"
      :workspace-path="systemDrive.workspacePath.value"
      @switch-workspace="systemDrive.onSwitchWorkspace"
      @continue="systemDrive.onContinueOnSystemDrive"
    />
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
.voice-auto-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--s-2);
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
