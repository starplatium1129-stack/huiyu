<script setup lang="ts">
import { irodoriVoiceCardText } from '@/i18n/irodoriVoiceCard'

import { computed, onScopeDispose, ref } from 'vue'
import { irodoriRuntimeReady, readIrodoriVoiceSetup } from '@/application/voice/enginePolicy'
import { irodoriVoiceApi } from '@/api/irodoriVoiceApi'
import { useIrodoriInstaller } from '@/composables/control/useIrodoriInstaller'
import { confirmAction } from '@/composables/useConfirm'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import type { VoiceSetupStatus } from '@/types/api'
import { formatSetupBytes } from '@/utils/localSetupPreparation'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'

const props = defineProps<{
  status: VoiceSetupStatus
  blocked: boolean
  unconfirmed: boolean
  active: boolean
  reloadStatus: () => Promise<VoiceSetupStatus | undefined>
}>()
const emit = defineEmits<{ activate: []; change: [] }>()
const owner = runtimeResourceIdentity(), workspace = props.status.workspacePath
const lifetime = new AbortController()
onScopeDispose(() => lifetime.abort())
const probing = ref(false), editing = ref('')
const issue = ref(''), notice = ref('')
const current = () => !lifetime.signal.aborted && owner === runtimeResourceIdentity() && props.status.workspacePath === workspace
const setup = computed(() => props.unconfirmed ? undefined : readIrodoriVoiceSetup(props.status.irodori))
const positiveRuntime = computed(() => irodoriRuntimeReady(setup.value))
const activeProfiles = computed(() => Object.values(setup.value?.profileCandidates ?? {}).some(row => row.eligible && row.enabled))
const pendingEdit = computed(() => probing.value || Boolean(editing.value))

const { plan, operation, recovery, reviewed, busy, cancelling, notice: installNotice, error: installError,
  planBlock, canInstall, progress, recheck, install, cancel } = useIrodoriInstaller({
  workspace: () => props.status.workspacePath,
  blocked: () => props.blocked || props.unconfirmed || pendingEdit.value,
  onChanged: () => { void props.reloadStatus() },
})
const locked = computed(() => pendingEdit.value || busy.value)
const disabled = computed(() => props.blocked || props.unconfirmed || locked.value)
const canProbe = computed(() => !disabled.value && !recovery.value && setup.value?.runnerPresent && setup.value.modelPresent)

const phaseLabels = computed(() => ({
  'missing-runtime': irodoriVoiceCardText('missingRunner'),
  'missing-model': irodoriVoiceCardText('missingModel'),
  cold: irodoriVoiceCardText('cold'),
  starting: irodoriVoiceCardText('checking'),
  ready: irodoriVoiceCardText('ready'),
  failed: irodoriVoiceCardText('failed'),
} as const))
const reasonLabels = computed<Readonly<Record<string, string | undefined>>>(() => ({
  IRODORI_PROFILE_MISSING: irodoriVoiceCardText('missingProfile'),
  IRODORI_REFERENCE_LANGUAGE: irodoriVoiceCardText('referenceLanguage'),
  IRODORI_REFERENCE_MISSING: irodoriVoiceCardText('referenceMissing'),
  IRODORI_REFERENCE_UNSAFE: irodoriVoiceCardText('referenceLocation'),
  IRODORI_REFERENCE_WAV: irodoriVoiceCardText('referenceFormat'),
  IRODORI_REFERENCE_SIZE: irodoriVoiceCardText('referenceSize'),
  IRODORI_REFERENCE_DURATION: irodoriVoiceCardText('referenceDuration'),
}))
const candidates = computed(() => Object.entries(setup.value?.profileCandidates ?? {}).map(([id, profile]) => ({
  id, ...profile, label: props.status.profiles[id]?.displayName || id,
  reasonLabel: profile.reason ? reasonLabels.value[profile.reason] || irodoriVoiceCardText('referenceCheck') : '',
})))

async function probe() {
  if (!canProbe.value || !current()) return
  probing.value = true; issue.value = ''; notice.value = ''
  try {
    await irodoriVoiceApi.probe(lifetime.signal)
    if (!current()) return
    const refreshed = await props.reloadStatus()
    if (!current()) return
    if (!irodoriRuntimeReady(refreshed?.irodori)) throw new Error(irodoriVoiceCardText('workspaceCheck'))
    notice.value = irodoriVoiceCardText('probePassed')
  } catch (cause) {
    if (current()) {
      issue.value = cause instanceof Error ? cause.message : irodoriVoiceCardText('probeFailed')
      await props.reloadStatus()
    }
  } finally { probing.value = false }
}

async function setProfile(id: string) {
  const row = setup.value?.profileCandidates[id]
  if (!row || disabled.value || recovery.value || !current() || !row.enabled && (!row.eligible || !positiveRuntime.value)) return
  const enabled = !row.enabled, label = props.status.profiles[id]?.displayName || id
  editing.value = id; issue.value = ''; notice.value = ''
  let confirmed = false
  try {
    const accepted = await confirmAction({
      title: enabled ? irodoriVoiceCardText('enableTitle', { label }) : irodoriVoiceCardText('disableTitle', { label }),
      message: enabled
        ? irodoriVoiceCardText('enableTerms')
        : irodoriVoiceCardText('disableTerms'),
      confirmLabel: enabled ? irodoriVoiceCardText('enableVoice') : irodoriVoiceCardText('disableVoice'),
      danger: false,
      signal: lifetime.signal,
    })
    if (!accepted || !current() || props.blocked) return
    // Recheck after the confirmation, not before it. The server also compares
    // the exact source/destination revision before applying the narrow patch.
    const fresh = readIrodoriVoiceSetup((await props.reloadStatus())?.irodori)
    const prior = fresh?.profileCandidates[id]
    if (!current()) return
    if (!prior || prior.revision !== row.revision || prior.enabled === enabled
      || enabled && (!prior.eligible || !irodoriRuntimeReady(fresh))) {
      throw new Error(irodoriVoiceCardText('changed'))
    }
    const result = await irodoriVoiceApi.setProfile(id, { enabled, expectedRevision: row.revision }, lifetime.signal)
    if (!current()) return
    confirmed = true
    const verified = readIrodoriVoiceSetup((await props.reloadStatus())?.irodori)?.profileCandidates[id]
    if (!current()) return
    if (!verified || verified.revision !== result.candidate.revision || verified.enabled !== enabled) {
      throw new Error(irodoriVoiceCardText('receiptUnverified'))
    }
    emit('change')
    notice.value = enabled ? irodoriVoiceCardText('enabledNotice') : irodoriVoiceCardText('disabledNotice')
  } catch (cause) {
    if (current()) {
      if (!confirmed) await props.reloadStatus()
      if (current()) issue.value = (cause instanceof Error ? cause.message : irodoriVoiceCardText('saveUnknown'))
        + (confirmed ? '' : irodoriVoiceCardText('noRetry'))
    }
  } finally { editing.value = '' }
}

function prepareInstall() {
  if (!canInstall.value) return
  issue.value = ''; notice.value = ''
  return install()
}

function refresh() {
  if (locked.value || !current()) return
  issue.value = ''; notice.value = ''
  void Promise.all([props.reloadStatus(), recheck()])
}
defineExpose({ locked })
</script>

<template>
  <div class="irodori-card">
    <div class="irodori-heading">
      <div>
        <strong>{{ irodoriVoiceCardText('title') }}</strong>
        <p>{{ irodoriVoiceCardText('localNote') }}</p>
      </div>
      <span class="irodori-status" role="status">
        {{ probing ? irodoriVoiceCardText('checking') : setup ? phaseLabels[setup.phase] : irodoriVoiceCardText('unknown') }}
        <template v-if="!probing && positiveRuntime && setup?.device">
          · {{ setup.device.toLowerCase() === 'cpu' ? 'CPU' : 'GPU · ' + setup.device }}
        </template>
      </span>
    </div>

    <div class="irodori-actions">
      <button v-if="!active" class="btn btn-primary btn-sm" type="button"
        :disabled="disabled || !positiveRuntime || !activeProfiles || !!recovery" @click="emit('activate')">{{ irodoriVoiceCardText('switchEngine') }}</button>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="!canProbe" @click="probe">{{ irodoriVoiceCardText('probe') }}</button>
      <button class="btn btn-quiet btn-sm" type="button" :disabled="locked" @click="refresh">{{ recovery ? irodoriVoiceCardText('verifyInstall') : irodoriVoiceCardText('recheck') }}</button>
    </div>
    <p v-if="positiveRuntime && !activeProfiles">{{ irodoriVoiceCardText('requireProfile') }}</p>

    <details v-if="plan" :open="!plan.installed || !!recovery" class="irodori-details">
      <StudioDisclosureSummary>{{ plan.installed ? irodoriVoiceCardText('installed') : irodoriVoiceCardText('conditions') }}</StudioDisclosureSummary>
      <div data-disclosure-content class="irodori-group">
        <p>{{ irodoriVoiceCardText('runtimeVersion', { modelFile: plan.modelFile, runtimeVersion: plan.runtimeVersion }) }}</p>
        <p>{{ irodoriVoiceCardText('space', { value: formatSetupBytes(plan.downloadBytes), value2: formatSetupBytes(plan.requiredBytes) }) }}</p>
        <div class="irodori-actions">
          <a :href="plan.sources.runtime.url" target="_blank" rel="noopener noreferrer">{{ irodoriVoiceCardText('runnerSource', { license: plan.sources.runtime.license }) }}</a>
          <a :href="plan.sources.model.url" target="_blank" rel="noopener noreferrer">{{ irodoriVoiceCardText('modelSource', { license: plan.sources.model.license }) }}</a>
        </div>
        <p v-if="plan.sources.model.codecLicense">{{ irodoriVoiceCardText('codec', { codecLicense: plan.sources.model.codecLicense }) }}</p>
        <p v-if="planBlock">{{ planBlock }}</p>
        <label v-if="!plan.installed && !planBlock && !recovery" class="irodori-review">
          <input v-model="reviewed" type="checkbox" :disabled="disabled" />{{ irodoriVoiceCardText('review') }}</label>
        <button v-if="!plan.installed && !recovery" class="btn btn-ghost btn-sm" type="button" :disabled="!canInstall" @click="prepareInstall">{{ irodoriVoiceCardText('prepare') }}</button>
      </div>
    </details>
    <div v-if="operation?.status === 'running'" class="irodori-actions">
      <span role="status">{{ operation.message }} {{ progress }}</span>
      <button v-if="operation.cancelAllowed" class="btn btn-quiet btn-sm" type="button" :disabled="cancelling" @click="cancel">{{ cancelling ? irodoriVoiceCardText('cancelling') : irodoriVoiceCardText('cancel') }}</button>
    </div>

    <ul v-if="candidates.length" class="irodori-voices" :aria-label="irodoriVoiceCardText('voices')">
      <li v-for="row in candidates" :key="row.id">
        <div>
          <strong>{{ row.label }}</strong>
          <span>{{ row.enabled ? (row.eligible ? irodoriVoiceCardText('enabled') : irodoriVoiceCardText('needsCheck')) : (row.eligible ? irodoriVoiceCardText('eligible') : irodoriVoiceCardText('ineligible')) }}</span>
          <small v-if="row.reasonLabel">{{ row.reasonLabel }}</small>
        </div>
        <button class="btn btn-ghost btn-sm" type="button" :aria-label="irodoriVoiceCardText('toggle', { value: row.enabled ? irodoriVoiceCardText('disable') : irodoriVoiceCardText('enable'), label: row.label })"
          :disabled="disabled || !!recovery || !row.enabled && (!row.eligible || !positiveRuntime)" @click="setProfile(row.id)">
          {{ editing === row.id ? irodoriVoiceCardText('processing') : (row.enabled ? irodoriVoiceCardText('disable') : irodoriVoiceCardText('enableVoice')) }}
        </button>
      </li>
    </ul>
    <p v-else-if="setup?.profileCandidatesError" role="alert">{{ irodoriVoiceCardText('profileReadError') }}</p>
    <p v-else-if="setup">{{ irodoriVoiceCardText('noLegacy') }}</p>
    <p v-if="issue || installError" role="alert">{{ issue || installError }}</p>
    <p v-else-if="notice || installNotice" role="status">{{ notice || installNotice }}</p>
  </div>
</template>

<style scoped>
.irodori-card, .irodori-group { display: grid; gap: var(--s-2); }
.irodori-card p { margin: 0; color: var(--text-secondary); }
.irodori-heading, .irodori-actions, .irodori-voices li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
.irodori-heading > div { flex: 1 1 auto; }
.irodori-status { font-size: var(--fs-label); }
.irodori-details, .irodori-voices { border-block-start: 1px solid var(--border-soft); padding-block-start: var(--s-2); }
.irodori-review { display: flex; gap: var(--s-1); align-items: center; }
.irodori-voices { margin: 0; padding-inline-start: 0; list-style: none; }
.irodori-voices li { justify-content: space-between; padding-block: var(--s-2); }
.irodori-voices li > div { display: grid; gap: var(--s-1); }
.irodori-voices li span, .irodori-voices li small { color: var(--text-secondary); }
</style>
