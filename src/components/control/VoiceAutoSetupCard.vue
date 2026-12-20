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
  if (props.statusUnconfirmed) return voiceAutoSetupCardText('unknown')
  if (!plan.value || !enginePlan.value) return ''
  if (!enginePlan.value.supported) return enginePlan.value.unsupportedReason || voiceAutoSetupCardText('unsupported')
  if (enginePlan.value.profileConflict) return enginePlan.value.profileConflict
  if (plan.value.freeBytes === null || plan.value.freeBytes < enginePlan.value.requiredBytes) {
    return voiceAutoSetupCardText('lowSpace', { value: formatSetupBytes(enginePlan.value.requiredBytes) })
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
  if (owner !== runtimeResourceIdentity()) throw new Error(voiceAutoSetupCardText('workspaceChanged'))
  if (!expected) return
  const saved = readVoiceSetupRecovery(props.workspace)
  if (!saved || saved.id !== expected.id || saved.runtimeId !== expected.runtimeId
    || saved.planId !== expected.planId || saved.engine !== expected.engine || saved.startedAt !== expected.startedAt) {
    throw new Error(voiceAutoSetupCardText('recordChanged'))
  }
}

function accept(value: unknown, expected: VoiceSetupRecovery): VoiceSetupOperation {
  assertCurrent(expected)
  if (!isVoiceSetupOperation(value) || value.id !== expected.id || value.workspacePath !== expected.workspace
    || value.planId !== expected.planId || value.voiceEngine !== expected.engine
    || (expected.startedAt !== undefined && value.startedAt !== expected.startedAt)) {
    throw new Error(voiceAutoSetupCardText('recordMismatch'))
  }
  operation.value = value
  message.value = value.message
  return value
}

async function refreshPlan() {
  plan.value = null
  const next = await voiceSetupApi.getPlan(controller.signal)
  assertCurrent()
  if (next.workspacePath !== props.workspace) throw new Error(voiceAutoSetupCardText('restart'))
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
  if (final.status === 'running') throw new Error(voiceAutoSetupCardText('awaitingResult'))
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
    error.value = final.cancelled ? voiceAutoSetupCardText('cancelled') : final.error || final.message || voiceAutoSetupCardText('incomplete')
    emit('refresh')
    await refreshPlan()
  }
}

async function recover(record: VoiceSetupRecovery) {
  const { operation: value, runtimeId } = await voiceSetupApi.getOperation(controller.signal, record.id)
  assertCurrent(record)
  if (!value && runtimeId !== record.runtimeId) {
    await release(record)
    error.value = voiceAutoSetupCardText('missingAfterRestart')
    emit('refresh')
    await refreshPlan()
    return
  }
  if (!value) throw new Error(voiceAutoSetupCardText('missingId'))
  if (runtimeId !== record.runtimeId && value.status === 'running') throw new Error(voiceAutoSetupCardText('restarted'))
  await follow(accept(value, record), record)
}

function report(cause: unknown) {
  if (controller.signal.aborted) return
  const detail = cause instanceof Error ? cause.message : voiceAutoSetupCardText('readFailed')
  error.value = recovery.value ? voiceAutoSetupCardText('checkOriginal') + detail : detail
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
        throw new Error(voiceAutoSetupCardText('otherWorkspace'))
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
  message.value = voiceAutoSetupCardText('submitting')
  try {
    const before = await voiceSetupApi.getOperation(controller.signal)
    assertCurrent()
    if (before.operation?.status === 'running') throw new Error(voiceAutoSetupCardText('controlBusy'))
    if (readSetupRecovery(selected.workspacePath)) throw new Error(voiceAutoSetupCardText('pendingReceipt'))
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
        throw new Error(voiceAutoSetupCardText('changed'))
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
    if (recovery.value?.id === record.id && operation.value?.status === 'running') message.value = voiceAutoSetupCardText('cancelPending')
  } catch (cause) {
    if (recovery.value?.id !== record.id || !busy.value || operation.value?.status !== 'running') return
    error.value = cause instanceof Error ? cause.message : voiceAutoSetupCardText('cancelFailed')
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
  <div v-if="visible" class="voice-auto-setup" :aria-label="enginePlan?.label || voiceAutoSetupCardText('title')">
    <strong>{{ voiceAutoSetupCardText('setup', { value: enginePlan?.label || (displayedEngine === 'voxcpm2' ? voiceAutoSetupCardText('vox') : voiceAutoSetupCardText('gsv')) }) }}</strong>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="blockReason">{{ blockReason }}</p>
    <p v-else-if="busy || checking" role="status">
      {{ busy ? (message || voiceAutoSetupCardText('downloading')) : voiceAutoSetupCardText('checking') }}
      <span v-if="progressText">（{{ progressText }}）</span>
    </p>
    <template v-if="enginePlan && !enginePlan.ready && !blockReason && !locked && !checking">
      <p>{{ voiceAutoSetupCardText('components', { value: enginePlan.missingSteps.join('、') }) }}</p>
      <p>
        {{ voiceAutoSetupCardText('space', { value: enginePlan.downloadBytes ? voiceAutoSetupCardText('download', { value: formatSetupBytes(enginePlan.downloadBytes) }) : voiceAutoSetupCardText('local'), value2: formatSetupBytes(enginePlan.requiredBytes) }) }}</p>
    </template>
    <div class="voice-auto-actions">
      <button
        v-if="!blockReason && !operationUncertain && enginePlan && !enginePlan.ready"
        class="btn btn-primary btn-sm"
        type="button"
        :disabled="!canStart"
        @click="startPrepare"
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
        v-if="operationUncertain || error || blockReason"
        class="btn btn-quiet btn-sm"
        type="button"
        :disabled="checking || busy"
        @click="loadPlan(true)"
      >{{ voiceAutoSetupCardText('recheck') }}</button>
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
