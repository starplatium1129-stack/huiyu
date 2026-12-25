<template>
  <details class="preparation">
    <StudioDisclosureSummary>{{ t('manualManagement') }}<span>{{ t('toCheck', { value: models.length - matched }) }}</span></StudioDisclosureSummary>
    <div data-disclosure-content class="preparation-body">
      <label class="route-label" for="setup-comfy-route">{{ t('route') }}</label>
      <StudioSelect id="setup-comfy-route" v-model="route" class="route-select" :label="t('route')" :options="[
        { value: 'desktop', label: t('desktop') },
        { value: 'portable', label: t('portable') },
        { value: 'manual', label: t('manual') },
      ]" />
      <ol v-content-motion:fade="route" class="preparation-steps">
        <li>
          <h3>{{ t('prepare') }}</h3>
          <template v-if="route === 'desktop'">
            <p>{{ t('desktopHint') }}</p>
            <a href="https://docs.comfy.org/installation/desktop/windows" target="_blank" rel="noopener noreferrer">{{ t('desktopDocs') }}</a>
          </template>
          <template v-else-if="route === 'portable'">
            <p>{{ t('portablePrefix') }}<code>python_embeded</code>{{ t('portableSuffix') }}</p>
            <a href="https://docs.comfy.org/installation/comfyui_portable_windows" target="_blank" rel="noopener noreferrer">{{ t('portableDocs') }}</a>
          </template>
          <template v-else>
            <p>{{ t('manualPrefix') }}<code>ComfyUI/main.py</code>{{ t('manualBetween') }}<code>venv</code>{{ t('manualSuffix') }}</p>
            <a href="https://docs.comfy.org/installation/manual_install" target="_blank" rel="noopener noreferrer">{{ t('manualDocs') }}</a>
          </template>
          <div class="preparation-links"><a href="https://docs.comfy.org/installation/system_requirements" target="_blank" rel="noopener noreferrer">{{ t('requirements') }}</a></div>
        </li>
        <li>
          <h3>{{ t('workspaceDirectory') }}</h3>
          <code>{{ snapshot.comfy.path }}</code>
          <p>{{ t('hostRestart', { host: snapshot.comfy.host }) }}</p>
          <button v-if="desktop" class="btn btn-ghost btn-sm" type="button" :disabled="blocked || !!activeId || !!downloadId" @click="$emit('workspace')">{{ t('chooseWorkspace') }}</button>
        </li>
        <li>
          <h3>{{ t('kjDependency') }}</h3>
          <div class="preparation-links">
            <a href="https://github.com/kijai/ComfyUI-KJNodes" target="_blank" rel="noopener noreferrer">{{ t('kjRepo') }}</a>
            <span>{{ snapshot.nodes.state === 'checked' ? (snapshot.nodes.missing.length ? t('missingNodes', { value: snapshot.nodes.missing.join(' · ') }) : t('ready')) : t('checkComfy') }}</span>
          </div>
        </li>
        <li>
          <h3>{{ t('file') }}</h3>
          <p>{{ t('modelTotals', { value: formatBytes(totalBytes), value2: formatBytes(pendingBytes) }) }}</p>
          <div v-if="models[0]?.preparation" class="preparation-links">
            <a :href="models[0].preparation.modelCardUrl" target="_blank" rel="noopener noreferrer">{{ t('modelInfo') }}</a>
            <a :href="models[0].preparation.licenseUrl" target="_blank" rel="noopener noreferrer">{{ t('license') }}</a>
          </div>
          <ul class="preparation-models">
            <li v-for="model in models" :key="model.id">
              <div class="model-heading"><strong>{{ setupModelLabel(model) }}</strong><span :data-state="state(model)">{{ stateLabel(model) }}</span></div>
              <code>{{ model.path }}</code>
              <a v-if="model.preparation?.upstreamLicenseUrl" :href="model.preparation.upstreamLicenseUrl" target="_blank" rel="noopener noreferrer">{{ t('upstreamLicense') }}</a>
              <p v-if="model.preparation">{{ t('expectedSize', { value: formatBytes(model.preparation.expectedBytes) }) }}<span v-if="model.bytes !== null">{{ t('actualSize', { value: formatBytes(model.bytes) }) }}</span></p>
              <div class="verification-actions">
                <button class="btn btn-ghost btn-sm" type="button" :disabled="blocked || !!activeId || !!downloadId || state(model) !== 'bytes-match'" @click="verify(model)">{{ t('verifyHash') }}</button>
                <button v-if="activeId === model.id" class="btn btn-ghost btn-sm" type="button" @click="cancel">{{ t('cancelVerification') }}</button>
              </div>
              <p v-if="activeId === model.id" role="status">{{ t('verificationProgress', { value: formatBytes(bytesRead), value2: formatBytes(expectedBytes), value3: Math.floor(bytesRead / expectedBytes * 100) }) }}</p>
              <p v-if="results[model.id]" :data-verification="results[model.id].state" role="status">{{ results[model.id].message }}</p>
              <p v-if="notices[model.id]" role="status">{{ notices[model.id] }}</p>
            </li>
          </ul>
          <label class="preparation-ack"><input v-model="reviewed" type="checkbox">{{ t('reviewed') }}</label>
          <p v-if="workspacePending" role="status">{{ t('restartWorkspace') }}</p>
          <p v-else-if="workspaceUnconfirmed" role="status">{{ t('workspaceUnconfirmed') }}</p>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="!reviewed || workspaceBlocked" @click="confirmed = true">{{ t('showChecklist') }}</button>
          <div v-if="confirmed && reviewed && !workspaceBlocked" class="download-checklist" role="region" :aria-label="t('modelChecklist')">
            <ol>
              <li v-for="model in models" :key="model.id">
                <template v-if="model.preparation">
                  <strong>{{ setupModelLabel(model) }}</strong>
                  <div class="verification-actions">
                    <StudioProgressDownload
                      :label="setupModelLabel(model)"
                      :size="formatBytes(model.preparation.expectedBytes)"
                      :busy="downloadId === model.id"
                      :phase-label="downloadPhaseLabel"
                      :progress="downloadPercent"
                      :complete="downloadFailed[model.id] === false && !!downloadNotices[model.id]"
                      :disabled="!!activeId || (!!downloadId && downloadId !== model.id)"
                      :retry="!!downloadFailed[model.id]"
                      @download="requestDownload(model)"
                      @cancel="cancelDownload"
                    />
                  </div>
                  <p v-if="downloadId === model.id" role="status">{{ downloadPhaseLabel }} {{ formatBytes(downloadBytes) }} / {{ formatBytes(downloadExpected) }}（{{ Math.floor(downloadBytes / downloadExpected * 100) }}%）</p>
                  <p v-if="downloadNotices[model.id]" role="status">{{ downloadNotices[model.id] }}</p>
                  <a :href="model.preparation.url" target="_blank" rel="noopener noreferrer">{{ t('manualDownload', { value: formatBytes(model.preparation.expectedBytes) }) }}</a>
                  <code>{{ model.path }}</code>
                  <code>SHA-256: {{ model.preparation.sha256 }}</code>
                  <details><StudioDisclosureSummary>{{ t('powershell') }}</StudioDisclosureSummary><code>{{ hashCommand(model.path) }}</code></details>
                </template>
              </li>
            </ol>
            <div class="verification-actions">
              <button class="btn btn-ghost btn-sm" type="button" @click="copyPlan">{{ t('copyChecklist') }}</button>
              <button class="btn btn-ghost btn-sm" type="button" @click="$emit('refresh')">{{ t('recheck') }}</button>
              <span v-if="copyNotice" role="status">{{ copyNotice }}</span>
            </div>
          </div>
        </li>
      </ol>
    </div>
    <SystemDriveDownloadModal
      v-if="desktop"
      v-model:open="systemDriveDialogOpen"
      :workspace-path="snapshot.workspace.path"
      @switch-workspace="onSwitchWorkspaceFromModal"
      @continue="onContinueOnSystemDrive"
    />
  </details>
</template>

<script setup lang="ts">
import { localSetupPreparationText as t } from '@/i18n/localSetupPreparation'
import { localSetupApi } from '../api/localSetupApi.ts'
import { computed, ref, watch, onUnmounted, type Ref } from 'vue'
import StudioSelect from './ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioProgressDownload from '@/components/ui/StudioProgressDownload.vue'
import SystemDriveDownloadModal from '@/components/control/SystemDriveDownloadModal.vue'
import type {
  LocalSetupModel, LocalSetupResponse, LocalSetupVerificationResult, LocalSetupDownloadResult,
} from '../../types/local-setup.ts'
import { modelPreparationState as state, formatSetupBytes as formatBytes, isDefaultSystemAiWorkspace } from '../utils/localSetupPreparation.ts'
import { copyText } from '../utils/clipboard.ts'
import { localizeSetupModel } from '@/i18n/dataDisplay'

const setupModelLabel = (model: LocalSetupModel) => localizeSetupModel(model.id)?.label || model.label

function useLocalSetupVerification(models: Ref<LocalSetupModel[]>) {
  const activeId = ref(''), bytesRead = ref(0), expectedBytes = ref(0)
  const results = ref<Record<string, LocalSetupVerificationResult>>({})
  const notices = ref<Record<string, string>>({})
  let controller: AbortController | null = null
  let disposed = false
  function cancel() {
    const id = activeId.value
    controller?.abort(); controller = null; activeId.value = ''
    if (id) notices.value = { ...notices.value, [id]: t('verificationCancelled') }
  }
  function reset() { cancel(); results.value = {}; notices.value = {}; bytesRead.value = 0; expectedBytes.value = 0 }
  async function verify(model: LocalSetupModel) {
    if (activeId.value || disposed || !model.preparation) return
    const request = new AbortController()
    controller = request; activeId.value = model.id; bytesRead.value = 0; expectedBytes.value = model.preparation.expectedBytes
    notices.value = { ...notices.value, [model.id]: '' }
    // A retry must not clear a known failure before a new result arrives.
    if (results.value[model.id]?.state === 'sha256-match') {
      const next = { ...results.value }; delete next[model.id]; results.value = next
    }
    try {
      const result = await localSetupApi.verifyModel(model.id, { signal: request.signal, onProgress(event) {
        if (!disposed && controller === request && !request.signal.aborted) { bytesRead.value = event.bytesRead; expectedBytes.value = event.expectedBytes }
      } })
      if (!disposed && controller === request && !request.signal.aborted) {
        if (result.path !== model.path || (result.state === 'sha256-match' && (result.bytes !== model.preparation.expectedBytes || result.sha256 !== model.preparation.sha256))) throw new Error(t('verificationMismatch'))
        results.value = { ...results.value, [model.id]: result }
      }
    } catch (cause) {
      if (!disposed && controller === request && !request.signal.aborted) notices.value = { ...notices.value, [model.id]: cause instanceof Error ? cause.message : t('verificationFailed') }
    } finally { if (controller === request) { controller = null; activeId.value = '' } }
  }
  watch(models, reset)
  onUnmounted(() => { disposed = true; cancel() })
  return { activeId, bytesRead, expectedBytes, results, notices, verify, cancel }
}

function useLocalSetupDownload(workspace: Ref<string>, ready: Ref<boolean>, onResult: (result: LocalSetupDownloadResult) => void) {
  const activeId = ref(''), bytesRead = ref(0), expectedBytes = ref(0), phase = ref('downloading')
  const notices = ref<Record<string, string>>({}), failed = ref<Record<string, boolean>>({})
  const progressMessage = ref('')
  let controller: AbortController | null = null, disposed = false
  function cancel() {
    const id = activeId.value
    controller?.abort(); controller = null; activeId.value = ''; progressMessage.value = ''
    if (id) { notices.value = { ...notices.value, [id]: t('downloadCancelled') }; failed.value = { ...failed.value, [id]: true } }
  }
  async function download(model: LocalSetupModel) {
    if (disposed || activeId.value || !ready.value || !model.preparation) return
    const request = new AbortController(), confirmedWorkspace = workspace.value
    controller = request; activeId.value = model.id; bytesRead.value = 0; expectedBytes.value = model.preparation.expectedBytes; phase.value = 'checking'; progressMessage.value = ''
    notices.value = { ...notices.value, [model.id]: '' }
    try {
      const result = await localSetupApi.downloadModel(model.id, { workspacePath: confirmedWorkspace, signal: request.signal, onProgress(event) {
        if (!disposed && controller === request && !request.signal.aborted) { bytesRead.value = event.bytesRead; expectedBytes.value = event.expectedBytes; phase.value = event.phase; progressMessage.value = event.message ?? '' }
      } })
      if (disposed || controller !== request || request.signal.aborted) return
      if (result.path !== model.path || workspace.value !== confirmedWorkspace) throw new Error(t('workspaceMismatch'))
      if (result.state === 'failed') { onResult(result); throw new Error(result.message) }
      if (result.bytes !== model.preparation.expectedBytes || result.sha256 !== model.preparation.sha256) throw new Error(t('integrityMismatch'))
      notices.value = { ...notices.value, [model.id]: result.message }; failed.value = { ...failed.value, [model.id]: false }
      controller = null; activeId.value = ''
      onResult(result)
    } catch (cause) {
      if (!disposed && controller === request && !request.signal.aborted) {
        notices.value = { ...notices.value, [model.id]: cause instanceof Error ? cause.message : t('downloadFailed') }
        failed.value = { ...failed.value, [model.id]: true }
      }
    } finally { if (controller === request) { controller = null; activeId.value = '' } }
  }
  watch(workspace, () => { cancel(); notices.value = {}; failed.value = {} })
  watch(ready, value => { if (!value) cancel() })
  onUnmounted(() => { disposed = true; cancel() })
  return { activeId, bytesRead, expectedBytes, phase, progressMessage, notices, failed, download, cancel }
}

const props = defineProps<{ snapshot: LocalSetupResponse; desktop: boolean; blocked: boolean; workspacePending?: boolean; workspaceUnconfirmed?: boolean }>()
const emit = defineEmits<{ busy: [value: boolean]; workspace: []; refresh: []; 'verification-result': [result: LocalSetupVerificationResult]; 'download-result': [result: LocalSetupDownloadResult] }>()
const route = ref(props.snapshot.comfy.layout === 'portable' ? 'portable' : props.snapshot.comfy.layout === 'venv' ? 'manual' : 'desktop')
const reviewed = ref(false), confirmed = ref(false), copyNotice = ref('')
const models = computed(() => props.snapshot.models.filter(model => model.required))
const { activeId, bytesRead, expectedBytes, results, notices, verify, cancel } = useLocalSetupVerification(models)
const workspaceBlocked = computed(() => props.blocked || props.workspacePending || props.workspaceUnconfirmed)
const downloadReady = computed(() => reviewed.value && confirmed.value && !workspaceBlocked.value && !activeId.value)
const { activeId: downloadId, bytesRead: downloadBytes, expectedBytes: downloadExpected, phase: downloadPhase,
  notices: downloadNotices, failed: downloadFailed, download, cancel: cancelDownload } = useLocalSetupDownload(
  computed(() => props.snapshot.workspace.path), downloadReady, result => emit('download-result', result))
const systemDriveDialogOpen = ref(false)
const systemDriveConfirmedPath = ref('')
const pendingDownloadModel = ref<LocalSetupModel | null>(null)
function requestDownload(model: LocalSetupModel) {
  const path = props.snapshot.workspace.path
  if (props.desktop && isDefaultSystemAiWorkspace(path) && systemDriveConfirmedPath.value !== path) {
    pendingDownloadModel.value = model
    systemDriveDialogOpen.value = true
    return
  }
  void download(model)
}
function onSwitchWorkspaceFromModal() {
  pendingDownloadModel.value = null
  emit('workspace')
}
function onContinueOnSystemDrive() {
  systemDriveConfirmedPath.value = props.snapshot.workspace.path
  const model = pendingDownloadModel.value
  pendingDownloadModel.value = null
  if (model) void download(model)
}
const downloadPhaseLabel = computed(() => ({
  checking: t('checkingFiles'), connecting: t('connecting'), downloading: t('download'),
  retrying: t('retrying'), verifying: t('verifying'),
})[downloadPhase.value] ?? t('processing'))
watch([activeId, downloadId], values => emit('busy', values.some(Boolean)), { immediate: true })
const downloadPercent = computed(() => Math.max(0, Math.min(100, Math.floor(downloadBytes.value / (downloadExpected.value || 1) * 100))))
watch(results, values => { for (const result of Object.values(values)) emit('verification-result', result) })
const matched = computed(() => models.value.filter(model => state(model) === 'bytes-match').length)
const totalBytes = computed(() => models.value.reduce((sum, model) => sum + (model.preparation?.expectedBytes ?? 0), 0))
const pendingBytes = computed(() => models.value.filter(model => state(model) !== 'bytes-match').reduce((sum, model) => sum + (model.preparation?.expectedBytes ?? 0), 0))
function stateLabel(model: LocalSetupModel): string {
  if (results.value[model.id]?.state === 'sha256-match') return t('hashMatched')
  if (results.value[model.id]) return t('integrityFailed')
  return ({ missing: t('missing'), unknown: t('unknown'), 'size-mismatch': t('sizeMismatch'), 'bytes-match': t('sizeMatched') })[state(model)]
}
function hashCommand(path: string): string { return `Get-FileHash -LiteralPath '${path.replaceAll("'", "''")}' -Algorithm SHA256` }
const planIdentity = computed(() => JSON.stringify([route.value, props.snapshot.workspace.path,
  props.snapshot.comfy.path, props.snapshot.comfy.host, props.snapshot.comfy.layout,
  models.value.map(model => [model.id, model.path, model.preparation?.url, model.preparation?.revision,
    model.preparation?.expectedBytes, model.preparation?.sha256, model.preparation?.modelCardUrl,
    model.preparation?.licenseUrl, model.preparation?.upstreamLicenseUrl])]))
// Completion refreshes file status; consent remains valid for the same paths, sources and licenses.
watch(planIdentity, () => {
  reviewed.value = false; confirmed.value = false; copyNotice.value = ''
})
watch(reviewed, () => { confirmed.value = false; copyNotice.value = '' })
watch(workspaceBlocked, () => { reviewed.value = false; confirmed.value = false })
async function copyPlan() {
  const plan = [t('planTitle'), t('planRoute', { route: route.value }), t('planWorkspace', { path: props.snapshot.workspace.path }), t('planComfy', { path: props.snapshot.comfy.path }), t('planHost', { host: props.snapshot.comfy.host }), t('planInstance'), ...models.value.map(model => t('planModel', { label: model.label, path: model.path, expectedBytes: model.preparation?.expectedBytes ?? 0, url: model.preparation?.url ?? '', licenseUrl: model.preparation?.licenseUrl ?? '', modelCardUrl: model.preparation?.modelCardUrl ?? '', value: model.preparation?.upstreamLicenseUrl ?? t('authorLicense'), sha256: model.preparation?.sha256 ?? '', value2: hashCommand(model.path) })), t('planTest')].join('\n\n')
  copyNotice.value = await copyText(plan) ? t('copiedPlan') : t('copyFailed')
}
</script>

<style scoped>
.preparation { margin-top:var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-md); padding:var(--s-3); background:var(--bg-deep); overflow-wrap:anywhere; }
.preparation summary { cursor:pointer; font-size:var(--fs-label); }
.preparation summary > span { color:var(--text-secondary); margin-left:var(--s-3); }
.preparation-body, .preparation p { color:var(--text-secondary); font-size:var(--fs-label); line-height:var(--lh-body); }
.preparation p { margin:var(--s-2) 0; }
.preparation h3 { color:var(--text-primary); font-size:var(--fs-label); margin:0; }
.preparation code { display:block; overflow-wrap:anywhere; color:var(--text-secondary); font-size:var(--fs-label-xs); }
.preparation a { color:var(--accent); text-underline-offset:3px; }
.route-label { display:block; color:var(--text-primary); margin:var(--s-3) 0 var(--s-2); }
.route-select { width:100%; }
.preparation-steps { padding-left:var(--s-5); display:grid; gap:var(--s-4); margin:var(--s-4) 0 0; }
.verification-actions, .preparation-links, .model-heading { display:flex; flex-wrap:wrap; gap:var(--s-2) var(--s-3); }
.preparation-models { display:grid; gap:var(--s-3); list-style:none; padding:0; margin:var(--s-3) 0; }
.model-heading strong { color:var(--text-primary); }
.model-heading span[data-state="size-mismatch"] { color:var(--warning-text); }
.preparation-ack { display:flex; align-items:flex-start; gap:var(--s-2); margin:var(--s-3) 0; color:var(--text-primary); cursor:pointer; }
.preparation-ack input { margin-top:4px; flex-shrink:0; }
.download-checklist { margin-top:var(--s-3); padding-top:var(--s-3); border-top:1px solid var(--border-soft); }
.download-checklist ol { display:grid; gap:var(--s-4); padding-left:var(--s-5); }
.download-checklist li > a { display:block; margin:var(--s-2) 0; }
.download-checklist details { margin:var(--s-2) 0; }
.preparation p[data-verification="sha256-match"] { color:var(--success-text); }
.preparation p[data-verification="hash-mismatch"], .preparation p[data-verification="changed"] { color:var(--warning-text); }
.preparation button:disabled { color:var(--text-disabled); opacity:1; cursor:not-allowed; }
.preparation :is(a, button, summary, select, input):focus-visible { outline:none; box-shadow:var(--focus-shadow); }
</style>
