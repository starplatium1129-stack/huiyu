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
import SystemDriveDownloadModal from '@/components/control/SystemDriveDownloadModal.vue'
import { useSystemDriveGuard } from '@/composables/control/useSystemDriveGuard'

const systemDrive = useSystemDriveGuard()

const props = defineProps<{
  status: VoiceSetupStatus
  blocked: boolean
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
const setup = computed(() => readIrodoriVoiceSetup(props.status.irodori))
const positiveRuntime = computed(() => irodoriRuntimeReady(setup.value))
const activeProfiles = computed(() => Object.values(setup.value?.profileCandidates ?? {}).some(row => row.eligible && row.enabled))
const pendingEdit = computed(() => probing.value || Boolean(editing.value))

const { plan, operation, reviewed, busy, cancelling, notice: installNotice, error: installError,
  planBlock, canInstall, progress, recheck, install, cancel } = useIrodoriInstaller({
  workspace: () => props.status.workspacePath,
  blocked: () => props.blocked || pendingEdit.value,
  onChanged: () => { void props.reloadStatus() },
})
const locked = computed(() => pendingEdit.value || busy.value)
const disabled = computed(() => props.blocked || locked.value)
const canProbe = computed(() => !disabled.value && setup.value?.runnerPresent && setup.value.modelPresent)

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

const profileStats = computed(() => {
  const rows = candidates.value
  return {
    total: rows.length,
    enabled: rows.filter(row => row.enabled).length,
  }
})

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
  if (!row || disabled.value || !current() || !row.enabled && (!row.eligible || !positiveRuntime.value)) return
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
      if (current()) issue.value = cause instanceof Error ? cause.message : irodoriVoiceCardText('saveUnknown')
    }
  } finally { editing.value = '' }
}

function requestPrepareInstall() {
  if (!canInstall.value) return
  void systemDrive.guard(() => prepareInstall(), {
    workspacePath: props.status.workspacePath,
    needsDownload: (plan.value?.downloadBytes ?? 0) > 0,
  })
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
  <div class="irodori-card" :data-state="probing ? 'checking' : setup?.phase || 'unknown'">
    <div class="irodori-heading">
      <div class="irodori-heading-main">
        <div class="irodori-title-row">
          <strong>{{ irodoriVoiceCardText('title') }}</strong>
          <span class="irodori-tech-tag">Irodori-TTS</span>
        </div>
        <div class="irodori-capabilities" :aria-label="irodoriVoiceCardText('capabilityDetails')">
          <span class="irodori-chip" :title="irodoriVoiceCardText('nativeTooltip')">{{ irodoriVoiceCardText('native') }}</span>
          <span class="irodori-chip" :title="irodoriVoiceCardText('japaneseTooltip')">{{ irodoriVoiceCardText('japaneseOnly') }}</span>
          <span class="irodori-chip" :title="irodoriVoiceCardText('noPythonTooltip')">{{ irodoriVoiceCardText('noPython') }}</span>
        </div>
      </div>
      <span class="irodori-status" role="status">
        <span class="irodori-status-dot" :data-state="probing ? 'checking' : setup?.phase || 'unknown'" aria-hidden="true" />
        <span>{{ probing ? irodoriVoiceCardText('checking') : setup ? phaseLabels[setup.phase] : irodoriVoiceCardText('unknown') }}</span>
        <small v-if="!probing && positiveRuntime && setup?.device">
          {{ setup.device.toLowerCase() === 'cpu' ? 'CPU' : 'GPU · ' + setup.device }}
        </small>
      </span>
    </div>

    <details class="irodori-scope">
      <StudioDisclosureSummary>{{ irodoriVoiceCardText('scope') }}</StudioDisclosureSummary>
      <div data-disclosure-content class="irodori-scope-body">
        <p>{{ irodoriVoiceCardText('localNote') }}</p>
      </div>
    </details>

    <div class="irodori-actions">
      <button v-if="!active" class="btn btn-primary btn-sm" type="button"
        :disabled="disabled || !positiveRuntime || !activeProfiles" @click="emit('activate')">{{ irodoriVoiceCardText('switchEngine') }}</button>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="!canProbe" @click="probe">{{ irodoriVoiceCardText('probe') }}</button>
      <button class="btn btn-quiet btn-sm" type="button" :disabled="locked" @click="refresh">{{ irodoriVoiceCardText('recheck') }}</button>
    </div>
    <p v-if="positiveRuntime && !activeProfiles" class="irodori-hint">{{ irodoriVoiceCardText('requireProfile') }}</p>

    <details v-if="plan" :open="!plan.installed" class="irodori-details">
      <StudioDisclosureSummary>
        <span>{{ plan.installed ? irodoriVoiceCardText('installed') : irodoriVoiceCardText('conditions') }}</span>
        <small>{{ plan.modelFile }} · {{ plan.runtimeVersion }}</small>
      </StudioDisclosureSummary>
      <div data-disclosure-content class="irodori-group">
        <p>{{ irodoriVoiceCardText('runtimeVersion', { modelFile: plan.modelFile, runtimeVersion: plan.runtimeVersion }) }}</p>
        <p>{{ irodoriVoiceCardText('space', { value: formatSetupBytes(plan.downloadBytes), value2: formatSetupBytes(plan.requiredBytes) }) }}</p>
        <div class="irodori-actions">
          <a :href="plan.sources.runtime.url" target="_blank" rel="noopener noreferrer">{{ irodoriVoiceCardText('runnerSource', { license: plan.sources.runtime.license }) }}</a>
          <a :href="plan.sources.model.url" target="_blank" rel="noopener noreferrer">{{ irodoriVoiceCardText('modelSource', { license: plan.sources.model.license }) }}</a>
        </div>
        <p v-if="plan.sources.model.codecLicense">{{ irodoriVoiceCardText('codec', { codecLicense: plan.sources.model.codecLicense }) }}</p>
        <p v-if="planBlock">{{ planBlock }}</p>
        <label v-if="!plan.installed && !planBlock" class="irodori-review">
          <input v-model="reviewed" type="checkbox" :disabled="disabled" />{{ irodoriVoiceCardText('review') }}</label>
        <button v-if="!plan.installed" class="btn btn-ghost btn-sm" type="button" :disabled="!canInstall" @click="requestPrepareInstall">{{ irodoriVoiceCardText('prepare') }}</button>
      </div>
    </details>
    <div v-if="operation?.status === 'running'" class="irodori-progress" role="status">
      <div class="irodori-progress-copy">
        <span>{{ operation.message }}</span>
        <small v-if="progress">{{ progress }}</small>
      </div>
      <button v-if="operation.cancelAllowed" class="btn btn-quiet btn-sm" type="button" :disabled="cancelling" @click="cancel">{{ cancelling ? irodoriVoiceCardText('cancelling') : irodoriVoiceCardText('cancel') }}</button>
    </div>

    <section v-if="candidates.length" class="irodori-profile-section">
      <div class="irodori-section-heading">
        <strong>{{ irodoriVoiceCardText('voices') }}</strong>
        <span class="irodori-profile-count">{{ irodoriVoiceCardText('profileSummary', { enabled: profileStats.enabled, total: profileStats.total }) }}</span>
      </div>
      <ul class="irodori-voices" :aria-label="irodoriVoiceCardText('voices')">
        <li v-for="row in candidates" :key="row.id">
          <div class="irodori-voice-copy">
            <div class="irodori-voice-title">
              <strong>{{ row.label }}</strong>
              <span class="irodori-profile-status" :data-state="row.enabled ? 'enabled' : row.eligible ? 'eligible' : 'blocked'">
                {{ row.enabled ? (row.eligible ? irodoriVoiceCardText('enabled') : irodoriVoiceCardText('needsCheck')) : (row.eligible ? irodoriVoiceCardText('eligible') : irodoriVoiceCardText('ineligible')) }}
              </span>
            </div>
            <details v-if="row.reasonLabel" class="irodori-profile-diagnostics">
              <StudioDisclosureSummary>{{ irodoriVoiceCardText('referenceDiagnostics') }}</StudioDisclosureSummary>
              <small data-disclosure-content>{{ row.reasonLabel }}</small>
            </details>
          </div>
          <button class="btn btn-ghost btn-sm" type="button" :aria-label="irodoriVoiceCardText('toggle', { value: row.enabled ? irodoriVoiceCardText('disable') : irodoriVoiceCardText('enable'), label: row.label })"
            :disabled="disabled || !row.enabled && (!row.eligible || !positiveRuntime)" @click="setProfile(row.id)">
            {{ editing === row.id ? irodoriVoiceCardText('processing') : (row.enabled ? irodoriVoiceCardText('disable') : irodoriVoiceCardText('enableVoice')) }}
          </button>
        </li>
      </ul>
    </section>
    <p v-else-if="setup?.profileCandidatesError" role="alert" class="irodori-feedback is-error">{{ irodoriVoiceCardText('profileReadError') }}</p>
    <p v-else-if="setup" class="irodori-feedback">{{ irodoriVoiceCardText('noLegacy') }}</p>
    <p v-if="issue || installError" role="alert" class="irodori-feedback is-error">{{ issue || installError }}</p>
    <p v-else-if="notice || installNotice" role="status" class="irodori-feedback is-notice">{{ notice || installNotice }}</p>
    <SystemDriveDownloadModal
      v-model:open="systemDrive.open.value"
      :workspace-path="systemDrive.workspacePath.value"
      @switch-workspace="systemDrive.onSwitchWorkspace"
      @continue="systemDrive.onContinueOnSystemDrive"
    />
  </div>
</template>

<style scoped>
.irodori-card, .irodori-group { display: grid; gap: var(--s-2); }
.irodori-card { min-inline-size: 0; }
.irodori-card p { margin: 0; color: var(--text-secondary); }
.irodori-heading, .irodori-actions, .irodori-section-heading, .irodori-voices li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
.irodori-heading { align-items: flex-start; }
.irodori-heading-main { display: grid; gap: var(--s-2); flex: 1 1 16rem; min-inline-size: 0; }
.irodori-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
.irodori-tech-tag { padding: 1px var(--s-2); border: 1px solid var(--border-soft); border-radius: var(--r-pill); color: var(--text-muted); font-family: var(--font-mono); font-size: var(--fs-mono-xs); line-height: var(--lh-label); }
.irodori-capabilities, .irodori-voice-title { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-1); }
.irodori-chip, .irodori-profile-status { display: inline-flex; align-items: center; min-block-size: 1.5rem; padding: 0 var(--s-2); border: 1px solid var(--border-soft); border-radius: var(--r-pill); color: var(--text-secondary); background: var(--bg-base); font-size: var(--fs-label-xs); line-height: 1.2; }
.irodori-chip { cursor: help; }
.irodori-profile-status[data-state='enabled'] { color: var(--success-text); border-color: color-mix(in srgb, var(--success) 38%, var(--border-soft)); }
.irodori-status { display: inline-flex; align-items: center; gap: var(--s-1); flex: 0 1 auto; max-inline-size: 100%; font-size: var(--fs-label); text-align: end; }
.irodori-status small { color: var(--text-secondary); font-size: var(--fs-label-xs); }
.irodori-status-dot { inline-size: .5rem; block-size: .5rem; flex: 0 0 .5rem; border-radius: 50%; background: var(--text-secondary); }
.irodori-status-dot[data-state='ready'] { background: var(--success); }
.irodori-status-dot[data-state='cold'], .irodori-status-dot[data-state='unknown'] { background: transparent; border: 1.5px solid var(--text-muted); }
.irodori-status-dot[data-state='failed'], .irodori-status-dot[data-state='missing-runtime'], .irodori-status-dot[data-state='missing-model'] { background: var(--danger-text); }
.irodori-status-dot[data-state='checking'], .irodori-status-dot[data-state='starting'] { opacity: .55; }
.irodori-scope, .irodori-details, .irodori-voices { border-block-start: 1px solid var(--border-soft); padding-block-start: var(--s-2); }
.irodori-scope-body, .irodori-profile-diagnostics { color: var(--text-secondary); }
.irodori-scope-body p { max-inline-size: 72ch; line-height: 1.55; }
.irodori-details summary small { margin-inline-start: auto; color: var(--text-secondary); font-size: var(--fs-label-xs); font-weight: 400; }
.irodori-hint { font-size: var(--fs-label-xs); }
.irodori-review { display: flex; gap: var(--s-1); align-items: center; }
.irodori-profile-section { display: grid; gap: var(--s-1); }
.irodori-section-heading { justify-content: space-between; }
.irodori-profile-count { color: var(--text-secondary); font-size: var(--fs-label-xs); }
.irodori-voices { margin: 0; padding-inline-start: 0; list-style: none; }
.irodori-voices li { justify-content: space-between; align-items: flex-start; padding-block: var(--s-2); }
.irodori-voice-copy { display: grid; gap: var(--s-1); min-inline-size: 0; }
.irodori-voice-title strong { min-inline-size: 0; overflow-wrap: anywhere; }
.irodori-profile-diagnostics { border-block-start: 0; padding-block-start: 0; }
.irodori-profile-diagnostics small { display: block; padding-block: var(--s-1); line-height: 1.5; }
.irodori-progress { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--s-2); padding-block: var(--s-1); }
.irodori-progress-copy { display: grid; gap: var(--s-1); min-inline-size: 0; }
.irodori-progress-copy span { overflow-wrap: anywhere; }
.irodori-progress-copy small { color: var(--text-secondary); }
.irodori-feedback { padding-block-start: var(--s-1); }
.irodori-feedback.is-error { color: var(--danger-text); }
.irodori-feedback.is-notice { color: var(--text-primary); }
</style>
