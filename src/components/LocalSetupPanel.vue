<template>
  <section ref="setupRoot" class="local-setup" aria-labelledby="local-setup-title">
    <div class="setup-heading">
      <div><h2 id="local-setup-title" ref="setupTitle" tabindex="-1">{{ t('heading') }}</h2></div>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="loading || setupBusy || workspaceSaving" @click="refresh"><ArchiveIcon name="refresh" />{{ loading ? t('checking') : t('recheck') }}</button>
    </div>
    <p v-if="!isLocal" class="setup-note">{{ t('localRequired') }}</p>
    <template v-else>
      <p v-if="error" class="setup-error" role="alert">{{ error }}</p>
      <p v-if="workspaceError && !workspaceOpen" class="setup-error" role="alert">{{ workspaceError }}</p>
      <div v-if="workspacePending" class="setup-restart" role="status">
        <ArchiveIcon name="refresh" /><div><h3>{{ t('pathSaved') }}</h3><code>{{ workspaceSavedRoot }}</code></div>
        <button v-if="desktop?.restartForSetup" class="btn btn-primary" type="button" :disabled="blocked || setupBusy || manualBusy || workspaceSaving || restarting" @click="restartForSetup">{{ restarting ? t('restarting') : t('restartContinue') }}</button>
        <span v-else>{{ t('restartHuiyu') }}</span>
      </div>
      <div class="setup-location-card">
        <span class="setup-folder"><ArchiveIcon name="folder" /></span>
        <div>
          <strong>{{ t('location') }}</strong>
          <code>{{ snapshot?.workspace.path || (loading ? t('reading') : t('unset')) }}</code>
          <span v-if="snapshot?.workspace.freeBytes != null">{{ t('freeSpace', { value: formatSetupBytes(snapshot.workspace.freeBytes) }) }}</span>
          <span v-if="workspaceOnCDrive && snapshot?.comfy.installation === 'missing'">{{ t('cDrive') }}</span>
        </div>
        <button v-if="desktop" ref="workspaceButton" class="btn btn-ghost btn-sm" type="button" :disabled="blocked || loading || workspaceLoading || workspaceSaving || setupBusy || manualBusy" @click="chooseWorkspace">{{ workspaceLoading ? t('choosingFolder') : t('changeLocation') }}</button>
      </div>
      <p v-if="!desktop" class="setup-note">{{ t('desktopSettings') }}</p>
      <p v-if="!snapshot && loading" role="status" class="setup-note">{{ t('loadingModels') }} <button class="btn btn-quiet btn-sm" type="button" @click="cancelCheck">{{ t('cancelCheck') }}</button></p>
      <template v-if="snapshot">
        <div v-show="!workspacePending" class="setup-download-step">
          <LocalSetupAutomation :snapshot="snapshot" :focus-mode="focusMode" :status-confirmed="currentCheck" :workspace-blocked="workspacePending || workspaceUnconfirmed" :blocked="blocked || manualBusy || workspaceLoading || workspaceSaving || restarting" :settings-revision="settingsRevision" :can-restart="!!desktop?.restartForSetup" :can-choose-workspace="!!desktop" :restarting="restarting" @refresh="refresh" @download-result="recordDownload($event, false)" @model-selected="selectSetupModel" @phase="setupPhase = $event" @configured="emit('configured')" @restart="restartForSetup" @workspace="chooseWorkspace" />
        </div>
        <details v-if="!setupBusy && focusMode !== 'chat'" class="setup-details">
          <StudioDisclosureSummary>{{ t('manualTitle') }}</StudioDisclosureSummary>
          <div data-disclosure-content>
            <p class="setup-note">{{ basicComplete ? t('basicReady') : nextStep }}</p>
            <LocalSetupPreparation :snapshot="snapshot" :desktop="!!desktop" :blocked="blocked || workspaceLoading || workspaceSaving || restarting" :workspace-pending="workspacePending" :workspace-unconfirmed="workspaceUnconfirmed" @busy="manualBusy = $event" @workspace="openWorkspace" @refresh="refresh" @verification-result="recordVerification" @download-result="recordDownload" />
            <dl class="setup-paths"><dt>{{ t('location') }}</dt><dd>{{ snapshot.workspace.path }}</dd><dt>ComfyUI</dt><dd>{{ snapshot.comfy.path }}</dd><dt>{{ t('serviceAddress') }}</dt><dd>{{ snapshot.comfy.host }}</dd></dl>
          </div>
        </details>
      </template>
      <CompanionWorkspaceSettings v-if="desktop" :open="workspaceOpen" v-model="workspaceDraft" :saving="workspaceSaving" :error="workspaceError" :return-focus-el="workspaceButton" @close="closeWorkspace" @save="saveWorkspace" />
    </template>
  </section>
</template>

<script setup lang="ts">
import { localSetupPanelText as t } from '@/i18n/localSetupPanel'
import { localSetupApi } from '../api/localSetupApi.ts'
import { isLocalStudioHost } from '../platform/desktop/hostApi.ts'
import { getDesktopCapabilities } from '../platform/desktop/capabilities.ts'
import { STARTER_MODEL_SETTING, settingsRepository } from '../storage/settingsRepository'
import { flushProfileWrites } from '../platform/web/profileStorage'
import type { LocalSetupResponse, LocalSetupVerificationResult, LocalSetupDownloadResult } from '../../types/local-setup.ts'
import { computed, nextTick, ref, watch, onMounted, onUnmounted, type Ref } from 'vue'
import ArchiveIcon from './visual/ArchiveIcon.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import LocalSetupPreparation from './LocalSetupPreparation.vue'
import LocalSetupAutomation from './LocalSetupAutomation.vue'
import CompanionWorkspaceSettings from './CompanionWorkspaceSettings.vue'
import { formatSetupBytes, drawingSetupReadiness } from '../utils/localSetupPreparation'

/** Owns first-setup reads, workspace activation and verification evidence. */
function useLocalSetup(blocked: Ref<boolean>) {
  const isLocal = isLocalStudioHost()
  const desktop = isLocal ? getDesktopCapabilities() : undefined
  const snapshot = ref<LocalSetupResponse | null>(null)
  const selectedModel = ref(settingsRepository.get(STARTER_MODEL_SETTING) || 'anima-miaomiao-v1.6')
  function selectSetupModel(modelId:string) {
    if(selectedModel.value===modelId)return
    selectedModel.value=modelId
    // A model change owns a new readiness check; a late previous result is no longer relevant.
    controller?.abort();controller=null;loading.value=false
    void refresh()
  }
  const restarting = ref(false)
  async function restartForSetup() {
    if (!desktop?.restartForSetup || blocked.value || restarting.value || disposed) return
    restarting.value = true
    workspaceError.value = ''
    try {
      await flushProfileWrites()
      if (!disposed && !blocked.value) await desktop.restartForSetup()
    } catch (cause) {
      if (!disposed) workspaceError.value = cause instanceof Error ? cause.message : t('restartFailed')
    } finally { restarting.value = false }
  }
  const verificationFailures = ref<Record<string, string>>({})
  const workspacePending = ref(false)
  const workspaceActiveRoot = ref<string | null>(null)
  const workspaceSavedRoot = ref('')
  const workspaceUnconfirmed = computed(() => !!desktop && workspaceActiveRoot.value !== snapshot.value?.workspace.path)
  let workspaceRead = 0
  const loading = ref(false), error = ref(''), cancelled = ref(false)
  let controller: AbortController | null = null
  let disposed = false
  const recommendedModels = computed(() => snapshot.value?.models.filter(model => model.required) ?? [])
  const failedModels = computed(() => recommendedModels.value.filter(model => verificationFailures.value[model.id] === model.path))
  function recordVerification(result: LocalSetupVerificationResult) {
    const failures = { ...verificationFailures.value }
    if (result.state === 'sha256-match') delete failures[result.modelId]
    else failures[result.modelId] = result.path
    verificationFailures.value = failures
  }
  function recordDownload(result: LocalSetupDownloadResult, refreshAfter = true) {
    if (result.state === 'failed') {
      if (result.code === 'MODEL_CONFLICT') verificationFailures.value = { ...verificationFailures.value, [result.modelId]: result.path }
      return
    }
    const failures = { ...verificationFailures.value }; delete failures[result.modelId]; verificationFailures.value = failures
    if (refreshAfter) void refresh()
  }
  const readiness = computed(() => snapshot.value ? drawingSetupReadiness(snapshot.value, selectedModel.value) : null)
  const currentCheck = computed(() => !loading.value && !error.value && !cancelled.value && !workspacePending.value && !workspaceUnconfirmed.value)
  const basicComplete = computed(() => currentCheck.value && failedModels.value.length === 0 && readiness.value?.complete === true)
  const nextStep = computed(() => {
    const value = snapshot.value
    if (loading.value) return t('checkingHint')
    if (error.value || cancelled.value) return t('unconfirmedHint')
    if (!value) return t('checkHint')
    if (workspacePending.value) return t('restartHint')
    if (workspaceUnconfirmed.value) return t('confirmHint')
    if (failedModels.value.length) return t('failedModels', { value: failedModels.value.map(model => model.label).join('、') })
    return readiness.value!.nextStep
  })
  async function refresh() {
    if (!isLocal || loading.value || disposed) return
    const request = new AbortController()
    controller = request
    loading.value = true; error.value = ''; cancelled.value = false
    // Keep the download owner mounted; a new snapshot still resets read-only verification.
    if (snapshot.value) snapshot.value = { ...snapshot.value }
    if (desktop) void readWorkspaceBinding()
    try {
      const result = await localSetupApi.getStatus({ signal: request.signal, modelId: selectedModel.value })
      if (!disposed && controller === request && !request.signal.aborted) snapshot.value = result
    } catch (cause) {
      if (!disposed && controller === request && !request.signal.aborted) error.value = cause instanceof Error ? cause.message : t('readFailed')
    } finally {
      if (!disposed && controller === request) { loading.value = false; controller = null }
    }
  }
  function cancelCheck() {
    ++workspaceRead
    controller?.abort(); controller = null; loading.value = false; error.value = ''; cancelled.value = true
  }

  const workspaceButton = ref<HTMLElement | null>(null)
  const workspaceOpen = ref(false), workspaceDraft = ref(''), workspaceLoading = ref(false), workspaceSaving = ref(false)
  const workspaceError = ref('')
  async function readWorkspaceBinding() {
    if (!desktop || disposed || workspaceSaving.value) return
    const read = ++workspaceRead
    workspaceError.value = ''
    try {
      const result = await desktop.getWorkspace()
      if (!disposed && read === workspaceRead) { workspaceSavedRoot.value = result.root; workspaceActiveRoot.value = result.activeRoot; workspacePending.value = result.restartRequired }
    } catch (cause) {
      if (!disposed && read === workspaceRead) { workspaceActiveRoot.value = null; workspaceError.value = cause instanceof Error ? cause.message : t('readWorkspace') }
    }
  }
  async function openWorkspace() {
    if (!desktop || blocked.value || workspaceLoading.value || workspaceSaving.value || disposed) return
    workspaceLoading.value = true; workspaceError.value = ''
    ++workspaceRead
    try {
      const result = await desktop.getWorkspace()
      if (!disposed) {
        workspaceDraft.value = result.root
        workspaceSavedRoot.value = result.root
        workspacePending.value = result.restartRequired
        workspaceActiveRoot.value = result.activeRoot
        workspaceOpen.value = true
      }
    } catch (cause) {
      if (!disposed) workspaceError.value = cause instanceof Error ? cause.message : t('workspaceFailed')
    } finally { if (!disposed) workspaceLoading.value = false }
  }
  function closeWorkspace() { if (!workspaceSaving.value) workspaceOpen.value = false }
  async function chooseWorkspace() {
    if (!desktop || blocked.value || workspaceLoading.value || workspaceSaving.value || disposed) return
    workspaceLoading.value = true; workspaceError.value = ''
    ++workspaceRead
    try {
      const binding = await desktop.getWorkspace()
      if (disposed) return
      const root = await desktop.pickWorkspace(binding.root)
      if (disposed || blocked.value || root === null) return
      workspaceSaving.value = true
      await applyWorkspace(root)
    } catch (cause) {
      if (!disposed) workspaceError.value = cause instanceof Error ? cause.message : t('chooseFailed')
    } finally { if (!disposed) { workspaceLoading.value = false; workspaceSaving.value = false } }
  }
  async function applyWorkspace(root: string) {
    ++workspaceRead
    const result = await desktop!.setWorkspace(root.trim())
    if (disposed) return
    workspaceDraft.value = result.root
    workspaceSavedRoot.value = result.root
    workspacePending.value = result.restartRequired
    workspaceActiveRoot.value = result.activeRoot
    workspaceOpen.value = false
  }
  async function saveWorkspace() {
    if (!desktop || blocked.value || workspaceSaving.value || !workspaceOpen.value || disposed) return
    workspaceSaving.value = true; workspaceError.value = ''
    ++workspaceRead
    try {
      await applyWorkspace(workspaceDraft.value)
    } catch (cause) {
      if (!disposed) workspaceError.value = cause instanceof Error ? cause.message : t('saveFailed')
    } finally { if (!disposed) workspaceSaving.value = false }
  }
  function workspaceChanged() {
    workspaceActiveRoot.value = null
    workspacePending.value = true
    controller?.abort(); controller = null; loading.value = false
    void refresh()
  }
  onMounted(() => {
    if (desktop) window.addEventListener('huiyu:ai-workspace-changed', workspaceChanged)
    void refresh()
  })
  onUnmounted(() => {
    disposed = true; controller?.abort(); controller = null
    window.removeEventListener('huiyu:ai-workspace-changed', workspaceChanged)
  })

  return { isLocal, desktop, snapshot, loading, error, nextStep, basicComplete, currentCheck,
    workspaceButton, workspaceOpen, workspaceDraft, workspaceSavedRoot, workspaceLoading, workspaceSaving, restarting,
    workspaceError, workspacePending, workspaceUnconfirmed,
    refresh, cancelCheck, selectSetupModel, recordDownload, recordVerification,
    openWorkspace, chooseWorkspace, closeWorkspace, saveWorkspace, restartForSetup }
}

const props = defineProps<{ blocked: boolean; settingsRevision: number; focusMode?: 'chat' | 'comfy' }>()
const emit = defineEmits<{ busy: [value: boolean]; configured: []; ready: [] }>()
const setupRoot = ref<HTMLElement | null>(null), setupTitle = ref<HTMLElement | null>(null)
const setupPhase = ref<'selection' | 'preparing' | 'ready'>('selection')
const manualBusy = ref(false)
const setupBusy = computed(() => setupPhase.value === 'preparing')
watch(setupPhase, async () => {
  const origin = document.activeElement
  if (!(origin instanceof HTMLElement) || !setupRoot.value?.contains(origin)) return
  await nextTick()
  // Only hand off focus when the user's control was removed by a real task phase.
  if (!setupRoot.value?.getClientRects().length || origin.isConnected && origin.getClientRects().length) return
  if (document.activeElement !== document.body && document.activeElement !== origin) return
  const target = setupRoot.value.querySelector<HTMLElement>('.setup-finished .btn') ?? setupTitle.value
  target?.focus({ preventScroll: true })
})
const { isLocal, desktop, snapshot, loading, error, nextStep, basicComplete, currentCheck,
  workspaceButton, workspaceOpen, workspaceDraft, workspaceSavedRoot, workspaceLoading, workspaceSaving, workspaceError, workspacePending, workspaceUnconfirmed, restarting,
  refresh, cancelCheck, selectSetupModel, recordDownload, recordVerification,
  openWorkspace, chooseWorkspace, closeWorkspace, saveWorkspace, restartForSetup } = useLocalSetup(computed(() => props.blocked || setupBusy.value || manualBusy.value))
const workspaceOnCDrive = computed(() => /^c:[\\/]/i.test((snapshot.value?.workspace.path ?? '').trim()))
watch([setupBusy, manualBusy, workspaceLoading, workspaceSaving, restarting], values => emit('busy', values.some(Boolean)), { immediate: true })
watch(loading, (value, previous) => { if (previous && !value) emit('ready') })
watch(() => props.settingsRevision, () => { void refresh() })
</script>

<style scoped>
.local-setup { display:grid; gap:var(--s-4); color:var(--text-primary); overflow-wrap:anywhere; container-type:inline-size; }
.setup-heading { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-3); }
.local-setup h2, .local-setup h3, .local-setup p { margin:0; }
.local-setup h3 { font-size:var(--fs-title-xs); }
.setup-download-step { min-width:0; }
.setup-location-card { display:flex; align-items:center; gap:var(--s-3); padding:var(--s-4); background:var(--bg-base); border:1px solid var(--border-soft); border-radius:var(--r-md); }
.setup-folder { display:grid; place-items:center; flex-shrink:0; width:40px; height:40px; border-radius:var(--r-md); background:var(--bg-surface); color:var(--accent); }
.setup-folder .archive-icon { width:22px; height:22px; }
.setup-location-card > div { display:grid; gap:var(--s-1); min-width:0; flex:1; }
.setup-location-card code { font-size:var(--fs-label); }
.setup-location-card span:not(.setup-folder), .setup-note { color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:var(--lh-body); }
.setup-error { color:var(--danger-text); line-height:var(--lh-body); }
.setup-restart { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-4); padding:var(--s-4); background:var(--accent-soft); border-radius:var(--r-lg); }
.setup-restart > div { flex:1; min-width:0; }
.setup-restart code { display:block; margin-top:var(--s-2); }
.setup-details { border-top:1px solid var(--border-soft); padding-top:var(--s-2); }
.setup-paths { display:grid; gap:var(--s-2); font-size:var(--fs-label-sm); }
.setup-paths dt { color:var(--text-secondary); }
.setup-paths dd { margin:0 0 var(--s-2); }
.local-setup .btn { flex-shrink:0; }
.local-setup button:disabled { color:var(--text-disabled); opacity:1; cursor:not-allowed; }
.local-setup :is(button,a,summary,#local-setup-title):focus-visible { outline:none; box-shadow:var(--focus-shadow); }
@container(max-width:640px) { .setup-location-card { flex-wrap:wrap; } .setup-location-card > .btn { margin-left:52px; } }
@media(forced-colors:active) { #local-setup-title:focus-visible { outline:2px solid Highlight; } }
</style>
