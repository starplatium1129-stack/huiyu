<template>
  <section id="control-inference" class="panel-card inference-settings" aria-labelledby="inference-settings-title">
    <header class="inference-heading">
      <h2 id="inference-settings-title" tabindex="-1">{{ videoSetupRequested ? tInferenceSettingsPanel('titleVideo') : tInferenceSettingsPanel('titleNative') }}</h2>
      <div v-if="snapshot" class="inference-status-strip">
        <span class="inference-chip">
          <ArchiveIcon name="gear" />
          {{ engineLabel(videoSetupRequested ? snapshot.active.videoEngine : snapshot.active.engine) }}
        </span>
        <span v-if="!videoSetupRequested && snapshot.active.engine === 'native' && (!sdCppCore?.installed || pythonAccelerationConfigured)" class="inference-chip inference-chip--accent">
          <ArchiveIcon name="lightning" />
          {{ activeAccelerationBadge }}
        </span>
      </div>
    </header>

    <p v-if="!isLocal" class="inference-muted">{{ tInferenceSettingsPanel('localOnlyHint') }}</p>

    <template v-else>
      <p v-if="error" role="alert" class="inference-banner inference-banner--error">
        <ArchiveIcon name="warning" />
        <span>{{ error }}</span>
      </p>
      <button v-if="error && !snapshot" class="btn btn-ghost btn-sm" type="button" :disabled="loading" @click="retrySettings">{{ tInferenceSettingsPanel('retrySettings') }}</button>
      <p v-if="notice" role="status" class="inference-banner">
        <ArchiveIcon name="info" />
        <span>{{ notice }}</span>
      </p>

      <template v-if="snapshot">
        <div v-if="setupFeedbackHidden && (setup.error.value || setup.operationUncertain.value)" class="inference-banner inference-banner--error inference-recovery">
          <ArchiveIcon name="warning" />
          <span role="alert">{{ setup.error.value || tInferenceSettingsPanel('setupUnconfirmed') }}</span>
          <button v-if="setup.operationUncertain.value" class="btn btn-ghost btn-sm" type="button" :disabled="setup.checking.value" @click="setup.reconcile">
            {{ setup.checking.value ? tInferenceSettingsPanel('reconciling') : tInferenceSettingsPanel('continueReconcile') }}
          </button>
        </div>
        <InferenceCoreCard v-if="!videoSetupRequested && !setupProminent" :setup="setup" :core-attempted="coreAttempted"
          :core-progress-at-top="coreProgressAtTop" :feedback-in-core="feedbackInCore"
          @attempt="coreAttempted = true" @manage="openSetupDrawer(true)" />
        <MuseRelayConnection v-if="snapshot.museRelayUrl" :key="snapshot.museRelayUrl" :url="snapshot.museRelayUrl" />

        <section v-if="snapshot.active.remoteServe" class="inference-connection" :aria-label="tInferenceSettingsPanel('remoteDrawAria')">
          <div v-if="snapshot.remoteAddress" class="inference-actions">
            <div class="inference-address">
              <span class="inference-kicker">{{ tInferenceSettingsPanel('remoteAddressLabel') }}</span>
              <code>{{ snapshot.remoteAddress }}</code>
            </div>
            <div class="inference-inline-actions">
              <StudioCopyButton class="btn btn-ghost btn-sm" :label="tInferenceSettingsPanel('copyAddress')"
                :content-key="snapshot.remoteAddress" :action="() => copyText(snapshot?.remoteAddress ?? '')" />
              <StudioCopyButton class="btn btn-quiet btn-sm" :label="tInferenceSettingsPanel('copyKey')"
                :content-key="snapshot.active.remoteKey" :action="() => copyText(snapshot?.active.remoteKey ?? '')" />
            </div>
          </div>
          <template v-else>
            <p role="status">
              {{ !snapshot.remoteListening ? tInferenceSettingsPanel('remoteNotListening')
                : loading ? tInferenceSettingsPanel('loadingRemoteAddr')
                : snapshot.remoteAddress === undefined ? tInferenceSettingsPanel('remoteAddrUnavailable')
                : tInferenceSettingsPanel('remotePortListening', { port: snapshot.active.remotePort }) }}
            </p>
            <div v-if="snapshot.remoteListening && snapshot.remoteAddress === null" class="inference-actions">
              <StudioCopyButton class="btn btn-ghost btn-sm" :label="tInferenceSettingsPanel('copyForwardCmd')"
                :content-key="remoteForwardCommand" :action="() => copyText(remoteForwardCommand)" />
              <button class="btn btn-quiet btn-sm" type="button" :disabled="loading || saving" @click="refresh">{{ tInferenceSettingsPanel('refreshAddr') }}</button>
            </div>
          </template>
        </section>

        <AvailableDrawingModels v-if="showAvailableModels" :active="active" :key="snapshot.active.engine" :provider="snapshot.active.engine" :revision="modelsRevision" @local="openSetupDrawer()" @manage="openSetupDrawer()" />

        <!-- First-time / video / remote-override setup stays prominent at the top -->
        <div v-if="localPreparationVisited && setupProminent" v-show="showLocalSetup" ref="setupLanding" tabindex="-1">
          <AsyncPanel :loader="loadInferenceSetup" :label="tInferenceSettingsPanel('nativePrepLabel')" v-slot="{ component }">
            <component :is="component" :configured="snapshot.configured" :setup="setup" :core-progress-at-top="coreProgressAtTop" @prepared="fillPreparedPaths" />
          </AsyncPanel>
        </div>

        <!-- Primary visible control surface: Speed & Memory (collapsed behind advanced drawer during first-time setup) -->
        <details v-if="!videoSetupRequested && draft.engine === 'native' && setupProminent" class="inference-drawer">
          <StudioDisclosureSummary>
            <span>{{ tInferenceSettingsPanel('advancedEngineTitle') }}</span>
            <span class="inference-summary-meta">{{ tInferenceSettingsPanel('advancedEngineMeta') }}</span>
          </StudioDisclosureSummary>
          <div class="inference-drawer-body" data-disclosure-content>
            <InferenceCoreCard :setup="setup" :core-attempted="coreAttempted"
              :core-progress-at-top="coreProgressAtTop" :feedback-in-core="feedbackInCore"
              @attempt="coreAttempted = true" @manage="openSetupDrawer(true)" />
            <InferencePerformanceForm
              v-model:memory-policy="draft.memoryPolicy" v-model:adapter-memory-policy="draft.adapterMemoryPolicy"
              v-model:acceleration="draft.acceleration" :controls-locked="controlsLocked" :overrides="snapshot.environmentOverrides"
              :show-python-acceleration="!sdCppCore?.installed || pythonAccelerationConfigured"
              :probe="probe" :probing="probing" :loading="loading" :probe-error="probeError"
              @diagnose="runDiagnose" @save="saveSettings" />
          </div>
        </details>
        <InferencePerformanceForm v-else-if="!videoSetupRequested && draft.engine === 'native'"
          v-model:memory-policy="draft.memoryPolicy" v-model:adapter-memory-policy="draft.adapterMemoryPolicy"
          v-model:acceleration="draft.acceleration" :controls-locked="controlsLocked" :overrides="snapshot.environmentOverrides"
          :show-python-acceleration="!sdCppCore?.installed || pythonAccelerationConfigured"
          :probe="probe" :probing="probing" :loading="loading" :probe-error="probeError"
          @diagnose="runDiagnose" @save="saveSettings" />

        <!-- Contextual commit / restart bar: only surfaces when action is needed -->
        <div v-if="dirty || snapshot.restartRequired || blocked || snapshot.environmentOverrides.length" class="inference-commit-bar" role="status">
          <div class="inference-commit-copy">
            <span v-if="blocked">{{ tInferenceSettingsPanel('blockedHint') }}</span>
            <span v-else-if="dirty">{{ tInferenceSettingsPanel('dirtyHint') }}</span>
            <span v-else-if="snapshot.restartRequired">{{ tInferenceSettingsPanel('restartRequiredHint') }}</span>
            <span v-if="snapshot.environmentOverrides.length" class="inference-override-note">
              {{ tInferenceSettingsPanel('envOverrideNote', { items: snapshot.environmentOverrides.join(' · ') }) }}
            </span>
          </div>
          <div class="inference-inline-actions">
            <button v-if="dirty" class="btn btn-quiet btn-sm" type="button" :disabled="saving || restarting" @click="resetDraft">{{ tInferenceSettingsPanel('discard') }}</button>
            <button v-if="dirty" class="btn btn-primary btn-sm" type="button" :disabled="controlsLocked" @click="saveSettings">
              {{ saving ? tInferenceSettingsPanel('saving') : tInferenceSettingsPanel('saveSettings') }}
            </button>
            <button v-else-if="snapshot.restartRequired && desktop?.restartForSetup" class="btn btn-primary btn-sm" type="button"
              :disabled="blocked || loading || setupBusy || restarting" @click="restartSetup">
              <ArchiveIcon name="refresh" />
              {{ restarting ? tInferenceSettingsPanel('restarting') : remoteRestart ? tInferenceSettingsPanel('restartAndCheckRemote') : tInferenceSettingsPanel('restartNow') }}
            </button>
          </div>
        </div>

        <!-- Secondary disclosures -->
        <details v-if="showLocalSetup && !setupProminent" ref="setupDrawer" class="inference-drawer" :open="setupDrawerOpen" @toggle="onSetupDrawerToggle">
          <StudioDisclosureSummary>
            <span>{{ tInferenceSettingsPanel('installModelsTitle') }}</span>
            <span class="inference-summary-meta">{{ tInferenceSettingsPanel('installModelsMeta') }}</span>
          </StudioDisclosureSummary>
          <div class="inference-drawer-body" data-disclosure-content>
            <AsyncPanel v-if="localPreparationVisited" :loader="loadInferenceSetup" :label="tInferenceSettingsPanel('nativePrepLabel')" v-slot="{ component }">
              <component :is="component" :configured="snapshot.configured" :setup="setup" :core-progress-at-top="coreProgressAtTop" @prepared="fillPreparedPaths" />
            </AsyncPanel>
          </div>
        </details>

        <details id="control-remote" ref="remoteDetails" class="inference-drawer" :open="videoSetupRequested">
          <StudioDisclosureSummary>
            <span>{{ videoSetupRequested ? tInferenceSettingsPanel('engineDrawerVideo') : tInferenceSettingsPanel('engineDrawerRemote') }}</span>
            <span class="inference-summary-meta">{{ engineSummaryMeta }}</span>
          </StudioDisclosureSummary>
          <InferenceEngineFields :draft="draft" :controls-locked="controlsLocked" :engine-overridden="isOverridden('engine')"
            :video-setup-requested="videoSetupRequested" :video-return-target="videoReturnTarget"
            :video-paths-locked="blocked || loading || saving || setupBusy" :show-local-preparation="showLocalPreparation"
            :local-preparation-locked="saving || restarting" @edit="Object.assign(draft, $event)" @save="saveSettings"
            @video-paths="openVideoPaths" @local-preparation="openLocalPreparation" />
        </details>

        <InferenceResourceDrawer v-model:open="advancedOpen" :draft="draft" :discovery="discovery" :diagnostics="diagnostics"
          :busy="blocked || loading || saving || setupBusy" :saving="saving" :dirty="dirty" :path-dirty="pathDirty"
          :controls-locked="controlsLocked" :overrides="snapshot.environmentOverrides"
          :adoption-changes="adoptionChanges" :can-adopt-python="canAdoptPython" @edit="Object.assign(draft, $event)"
          @refresh="refresh" @save="saveSettings" @adopt="adoptSettings" @adopt-python="adoptPython" />

        <details class="inference-drawer" :open="diagnosticsOpen" @toggle="diagnosticsOpen = ($event.target as HTMLDetailsElement).open">
          <StudioDisclosureSummary>
            <span>{{ tInferenceSettingsPanel('diagnosticsTitle') }}</span>
            <span v-if="diagnosticsSummaryMeta" class="inference-summary-meta">{{ diagnosticsSummaryMeta }}</span>
          </StudioDisclosureSummary>
          <div class="inference-drawer-body" data-disclosure-content>
            <div class="inference-actions">
              <button class="btn btn-ghost btn-sm" type="button" :disabled="probing" @click="runDiagnose">
                <ArchiveIcon name="health" />
                {{ probing ? tInferenceSettingsPanel('probing') : tInferenceSettingsPanel('probeDeps') }}
              </button>
            </div>
            <p v-if="diagnostics && diagnostics.configuration !== 'valid'" role="alert" class="inference-inline-error">{{ diagnostics.message }}</p>
            <p v-if="probeError" role="alert" class="inference-inline-error">{{ probeError }}</p>
            <div v-if="probe" class="inference-deps-grid" role="status">
              <div class="inference-dep-item" v-for="(version, name) in probe.probe.dependencies" :key="name">
                <span class="inference-dep-name">{{ name }}</span>
                <code class="inference-dep-ver">{{ version }}</code>
              </div>
            </div>
          </div>
        </details>
      </template>

      <p v-else-if="loading" class="inference-muted" role="status">{{ tInferenceSettingsPanel('loadingSettings') }}</p>
    </template>
  </section>
</template>

<script setup lang="ts">
import './control/inferenceSettingsControls.css'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { videoReturnLocation } from '@/utils/localSetupPreparation'
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import AvailableDrawingModels from '@/components/control/AvailableDrawingModels.vue'
import MuseRelayConnection from '@/components/control/MuseRelayConnection.vue'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { flushProfileWrites } from '@/platform/web/profileStorage'
import { copyText } from '@/utils/clipboard'
import type { PreparedInferencePaths } from '@/api/inferenceSetupApi'
import { useInferenceSettings } from '@/composables/useInferenceSettings'
import { useInferenceSetup } from '@/composables/control/useInferenceSetup'
import InferenceCoreCard from './control/InferenceCoreCard.vue'
import InferenceEngineFields from './control/InferenceEngineFields.vue'
import InferencePerformanceForm from './control/InferencePerformanceForm.vue'
import InferenceResourceDrawer from './control/InferenceResourceDrawer.vue'
import { accelerationShortLabel, inferenceDeviceLabel } from './control/inferenceHardwareLabels'
import { tInferenceSettingsPanel } from '@/i18n/inferenceSettingsPanel'

const loadInferenceSetup = () => import('./InferenceSetupPanel.vue')
const { isLocal, draft, snapshot, diagnostics, discovery, adoptionChanges, adopt, adoptPython, canAdoptPython, loading, saving, error, notice, dirty, refresh, save, resetDraft, probe, probing, probeError, diagnose } = useInferenceSettings()
const props = defineProps<{ active: boolean; blocked: boolean; settingsRevision: number }>()
const route = useRoute()
const videoSetupRequested = computed(() => route.query.videoSetup === '1')
const requestedModel = computed(() => typeof route.query.model === 'string' ? route.query.model : '')
const videoReturnTarget = computed(() => videoReturnLocation(route.query))
const emit = defineEmits<{ busy: [value: boolean]; configured: []; ready: [] }>()
const remoteDetails = ref<HTMLDetailsElement | null>(null)
const desktop = getDesktopCapabilities()
const showLocalPreparation = ref(false), restarting = ref(false)
const setupDrawerOpen = ref(false)
const setupDrawer = ref<HTMLDetailsElement | null>(null), setupLanding = ref<HTMLElement | null>(null)
const setup = useInferenceSetup(computed(() => snapshot.value?.configured ?? draft),
  computed(() => props.blocked || loading.value || saving.value || dirty.value || restarting.value),
  activated, requestedModel, videoSetupRequested)
const { sdCppCore, coreOperation } = setup
const setupWorking = computed(() => setup.busy.value || setup.inspecting.value || setup.activating.value || setup.restarting.value || setup.workspaceSaving.value)
const setupBusy = computed(() => setupWorking.value || setup.checking.value || setup.operationUncertain.value)
const modelsRevision = ref(0), coreAttempted = ref(false)
const controlsLocked = computed(() => props.blocked || loading.value || saving.value || setupBusy.value || restarting.value)
const isOverridden = (key: string) => snapshot.value?.environmentOverrides.includes(key) ?? false
const pythonAccelerationConfigured = computed(() => Boolean(snapshot.value && (
  snapshot.value.configured.acceleration !== 'auto' || snapshot.value.active.acceleration !== 'auto' || isOverridden('acceleration')
)))
const remoteRestart = computed(() => snapshot.value?.restartRequired && snapshot.value.configured.engine === 'remote')
const showLocalSetup = computed(() => !!snapshot.value && (videoSetupRequested.value || draft.engine !== 'remote' || showLocalPreparation.value))
const setupNeedsAttention = computed(() =>
  videoSetupRequested.value
  || route.hash === '#control-image-resources'
  || typeof route.query.resource === 'string'
  || typeof route.query.model === 'string'
  || diagnostics.value?.configuration === 'invalid'
  || (diagnostics.value ? (!diagnostics.value.files.modelsRoot || !diagnostics.value.files.python && !sdCppCore.value?.installed) : false),
)
const setupProminent = computed(() =>
  setupNeedsAttention.value
  || draft.engine !== 'native',
)
const coreProgressAtTop = computed(() => !videoSetupRequested.value
  && (coreAttempted.value || !showLocalSetup.value || !setupProminent.value && !setupDrawerOpen.value))
// Recovery also runs before the model drawer is opened, including on remote
// setups. Keep its error and retry reachable without mounting the hidden panel.
const feedbackInCore = computed(() => !!coreOperation.value || coreAttempted.value && !setup.operation.value || !setup.plan.value)
const setupFeedbackHidden = computed(() => !feedbackInCore.value &&
  (!showLocalSetup.value || !setupProminent.value && !setupDrawerOpen.value))
const showAvailableModels = computed(() => {
  const current = snapshot.value
  if (!current || current.restartRequired || dirty.value || videoSetupRequested.value) return false
  return current.active.engine === 'native' || current.active.engine === 'remote' && !showLocalPreparation.value
})
const localPreparationVisited = ref(false)
watch([showLocalSetup, setupProminent, setupDrawerOpen], ([visible, prominent, open]) => {
  if (visible && (prominent || open)) localPreparationVisited.value = true
}, { immediate: true })
const zeroPythonFilterRequested = ref(false)
async function openSetupDrawer(zeroPython = false) {
  showLocalPreparation.value = true
  setupDrawerOpen.value = true
  if (zeroPython) zeroPythonFilterRequested.value = true
  await nextTick()
  const target = setupDrawer.value?.querySelector('summary') ?? setupLanding.value
  target?.scrollIntoView({ block: 'start', behavior: 'instant' })
  target?.focus({ preventScroll: true })
}
watch([zeroPythonFilterRequested, setup.locked, setup.plan], ([requested, locked, plan]) => {
  if (!requested || locked || !plan) return
  zeroPythonFilterRequested.value = false
  void setup.selectModelMode(true)
})
watch(() => !!snapshot.value, ready => { if (ready && isLocal) void setup.recheck() })
let appliedModelQuery: string | null = null
watch([requestedModel, videoSetupRequested, setup.locked, setup.plan], ([requested, video, locked, plan]) => {
  const value = video && !plan?.models.some(model => model.family === 'video' && model.id === requested)
    ? (setup.selectedModel.value?.family === 'video' ? '' : plan?.models.find(model => model.family === 'video')?.id) : requested
  if (!value) { appliedModelQuery = null; return }
  if (!locked && plan?.models.some(model => model.id === value) && value !== appliedModelQuery) {
    appliedModelQuery = value
    if (setup.modelId.value !== value) void setup.selectModel(value)
  }
})
watch(setup.operation, operation => {
  if (operation?.status === 'running' && !coreOperation.value) {
    showLocalPreparation.value = true
    setupDrawerOpen.value = true
    coreAttempted.value = false
  }
})
function onSetupDrawerToggle(event: Event) {
  setupDrawerOpen.value = (event.target as HTMLDetailsElement).open
}
const remoteForwardCommand = computed(() => {
  const port = snapshot.value?.active.remotePort
  return port ? `tailscale serve --bg --tcp=${port} tcp://127.0.0.1:${port}` : ''
})
watch([setupWorking, saving, restarting], values => emit('busy', values.some(Boolean)), { immediate: true })

let openedRemote = ''
watch([() => route.hash, remoteDetails, snapshot], ([hash, details, settings]) => {
  if (hash !== '#control-remote') {
    openedRemote = ''
    return
  }
  if (!details || !settings || openedRemote === route.fullPath) return
  openedRemote = route.fullPath
  details.open = true
  showLocalPreparation.value = false
  if (!dirty.value && !setupWorking.value && !settings.environmentOverrides.includes('engine')) {
    if (settings.configured.remoteServe) draft.remoteKey = ''
    draft.engine = 'remote'
  }
}, { immediate: true })
watch([remoteDetails, remoteRestart], ([details, pending]) => { if (details && pending) details.open = true })

function openLocalPreparation() {
  const configured = snapshot.value?.configured
  if (configured && draft.engine === 'remote' && configured.engine !== 'remote' && !remoteRestart.value) {
    Object.assign(draft, { engine: configured.engine, remoteServe: configured.remoteServe, remoteUrl: configured.remoteUrl, remoteKey: configured.remoteKey })
  }
  showLocalPreparation.value = true
}

async function restartSetup() {
  if (!desktop?.restartForSetup || props.blocked || setupBusy.value || restarting.value || !snapshot.value?.restartRequired || dirty.value) return
  restarting.value = true; error.value = ''
  try {
    await flushProfileWrites()
    await desktop.restartForSetup()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : tInferenceSettingsPanel('restartIncomplete')
  } finally { restarting.value = false }
}

watch(() => props.settingsRevision, () => { void refresh() })
async function saveSettings() {
  if (props.blocked || setupBusy.value) return
  await save()
  if (!error.value) emit('configured')
}
async function adoptSettings() {
  if (props.blocked || setupBusy.value) return
  await adopt()
  if (!error.value) emit('configured')
}
function activated() { modelsRevision.value++; void refresh(); emit('configured') }
async function runDiagnose() {
  await diagnose()
}

const advancedOpen = ref(false)
const diagnosticsOpen = ref(false)
async function openVideoPaths() {
  advancedOpen.value = true
  await nextTick()
  const field = document.querySelector<HTMLElement>('#inference-modelsRoot:not(:disabled), #inference-adapter-python:not(:disabled)')
  field?.scrollIntoView({ block: 'center', behavior: 'instant' })
  field?.focus({ preventScroll: true })
}
const pathDirty = computed(() => !!snapshot.value && (['modelsRoot', 'lorasRoot', 'python', 'adapterPython', 'worker'] as const).some(key => draft[key] !== snapshot.value!.configured[key]))
watch(pathDirty, changed => { if (changed) advancedOpen.value = true })
watch([() => diagnostics.value?.configuration === 'invalid', probeError], ([invalid, failure]) => {
  if (invalid || failure) diagnosticsOpen.value = true
})

function retrySettings(event: MouseEvent) {
  (event.currentTarget as HTMLElement).closest('section')?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true })
  void refresh()
}
function fillPreparedPaths(paths: PreparedInferencePaths) {
  for (const key of ['python', 'worker', 'modelsRoot', 'lorasRoot'] as const) draft[key] = paths[key]
  advancedOpen.value = true
  notice.value = tInferenceSettingsPanel('preparedPathsFilled')
}

watch(() => draft.engine, engine => { if (engine !== 'native') draft.remoteServe = false })

const activeAccelerationBadge = computed(() => {
  const active = snapshot.value?.active.acceleration
  if (!active) return ''
  if (active === 'auto') {
    const resolved = probe.value?.probe.acceleration
    if (resolved && resolved !== 'auto') return tInferenceSettingsPanel('accelAutoResolved', { label: accelerationShortLabel(resolved) })
  }
  return accelerationShortLabel(active)
})

const engineLabel = (engine: string) => engine === 'native' ? tInferenceSettingsPanel('engineNative') : engine === 'remote' ? tInferenceSettingsPanel('engineRemote') : tInferenceSettingsPanel('engineComfy')

const engineSummaryMeta = computed(() => {
  const active = snapshot.value?.active
  if (!active) return ''
  const parts = [engineLabel(active.engine)]
  if (active.remoteServe) parts.push(tInferenceSettingsPanel('remoteServeOn'))
  return parts.join(' · ')
})

const diagnosticsSummaryMeta = computed(() => {
  if (probe.value) return probe.value.probe.deviceName || inferenceDeviceLabel(probe.value)
  if (diagnostics.value?.configuration === 'invalid') return tInferenceSettingsPanel('diagnosticsNeedsCheck')
  return ''
})

onMounted(async () => { await refresh(); emit('ready') })
</script>

<style scoped>
.inference-settings { color: var(--text-primary); container-type: inline-size; }
.inference-heading { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-3); padding-bottom: var(--s-4); border-bottom: 1px solid var(--border-soft); }
.inference-heading h2 { margin: 0; font-size: var(--fs-title-sm); }
.inference-status-strip { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
.inference-chip--accent { color: var(--text-primary); border-color: var(--border-strong); }
.inference-muted { color: var(--text-secondary); margin: var(--s-3) 0 0; }
.inference-banner {
  display: flex; align-items: center; gap: var(--s-2);
  margin: var(--s-3) 0 0; padding: var(--s-3);
  border: 1px solid var(--border-soft); border-radius: var(--r-md);
  background: var(--bg-elevated); color: var(--text-secondary); font-size: var(--fs-label-sm);
}
.inference-banner--error { color: var(--text-primary); border-color: var(--border-strong); }
.inference-recovery { flex-wrap: wrap; }
.inference-recovery span { flex: 1 1 14rem; overflow-wrap: anywhere; }

.inference-commit-bar {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-3);
  margin-block-start: var(--s-3); padding: var(--s-3) var(--s-4);
  border: 1px solid var(--border-strong); border-radius: var(--r-md);
  background: var(--bg-elevated);
}
.inference-commit-copy { display: grid; gap: 2px; font-size: var(--fs-label-sm); color: var(--text-primary); }
.inference-override-note { font-size: var(--fs-label-xs); color: var(--text-secondary); }

.inference-connection { margin-block-start: var(--s-3); padding: var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-md); background: var(--bg-elevated); }
.inference-connection p { margin: 0; color: var(--text-secondary); }
.inference-connection p + .inference-actions { margin-block-start: var(--s-2); }
.inference-kicker { font-size: var(--fs-label-xs); color: var(--text-secondary); }

.inference-deps-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr)); gap: var(--s-2); }
.inference-dep-item {
  display: flex; align-items: center; justify-content: space-between; gap: var(--s-2);
  padding: var(--s-1) var(--s-2); border-radius: var(--r-sm);
  border: 1px solid var(--border-soft); background: var(--bg-elevated);
  font-size: var(--fs-label-xs); min-inline-size: 0;
}
.inference-dep-name { color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.inference-dep-ver { font-family: var(--font-mono); color: var(--text-primary); flex-shrink: 0; font-variant-numeric: tabular-nums; }

summary { cursor: pointer; min-height: var(--control-height); align-content: center; color: var(--text-primary); }
.inference-settings .btn { flex-shrink: 0; white-space: nowrap; }
</style>
