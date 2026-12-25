<template>
  <section ref="panel" class="panel-card interrogate-setup" aria-labelledby="interrogate-setup-title">
    <div class="interrogate-heading">
      <div class="interrogate-title-row">
        <h2 id="interrogate-setup-title" ref="title" class="panel-heading" tabindex="-1">{{ tInterrogateSetupPanel('title') }}</h2>
        <span class="interrogate-tech-tag">PixAI · ONNX</span>
        <span class="interrogate-state-pill" :data-ready="ready" role="status" aria-live="polite">
          {{ ready ? tInterrogateSetupPanel('readyLabel') : checking ? tInterrogateSetupPanel('checking') : running ? tInterrogateSetupPanel('preparingBtn') : tInterrogateSetupPanel('prepareNow') }}
        </span>
      </div>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="checking || submitting" @click="refresh"><ArchiveIcon name="refresh" />{{ checking ? tInterrogateSetupPanel('checking') : tInterrogateSetupPanel('recheck') }}</button>
    </div>
    <div class="interrogate-status" :data-ready="ready" role="status" aria-live="polite">
      <ArchiveIcon :name="ready ? 'success' : 'info'" />
      <span>{{ ready ? runtimeStatus : checking ? tInterrogateSetupPanel('checkingEnv') : running ? tInterrogateSetupPanel('preparingStatus') : readiness.status.value.message }}</span>
    </div>
    <template v-if="plan">
      <p v-if="workspacePending" class="interrogate-warning" role="status">{{ tInterrogateSetupPanel('workspacePendingBefore') }}<RouterLink :to="{ query: $route.query, hash: '#control-setup' }">{{ tInterrogateSetupPanel('workspacePendingLink') }}</RouterLink>{{ tInterrogateSetupPanel('workspacePendingAfter') }}</p>
      <ul v-if="!plan.supported && plan.reasons.length" class="interrogate-reasons"><li v-for="reason in plan.reasons" :key="reason">{{ reason }}</li></ul>
      <p v-else-if="!plan.supported" class="interrogate-warning">{{ tInterrogateSetupPanel('unsupportedFallback') }}</p>
      <template v-if="!ready">
        <dl class="interrogate-budget">
          <div><dt>{{ tInterrogateSetupPanel('maxDownload') }}</dt><dd>{{ formatSetupBytes(plan.downloadBytes) }}</dd></div>
          <div><dt>{{ tInterrogateSetupPanel('requiredSpace') }}</dt><dd>{{ formatSetupBytes(plan.requiredBytes) }}</dd></div>
          <div><dt>{{ tInterrogateSetupPanel('freeSpace') }}</dt><dd>{{ plan.freeBytes === null ? tInterrogateSetupPanel('unknown') : formatSetupBytes(plan.freeBytes) }}</dd></div>
          <div><dt>{{ tInterrogateSetupPanel('runtimeDevice') }}</dt><dd>{{ tInterrogateSetupPanel('deviceAutoSwitch') }}</dd></div>
        </dl>
        <p v-if="plan.supported && !enoughSpace" class="interrogate-warning" role="status">{{ tInterrogateSetupPanel('insufficientSpace') }}</p>
        <p class="interrogate-hint">{{ tInterrogateSetupPanel('onnxHint') }}</p>
      </template>
      <details class="interrogate-details">
        <StudioDisclosureSummary>{{ tInterrogateSetupPanel('locationsTitle') }}</StudioDisclosureSummary>
        <div class="interrogate-detail-content">
          <dl class="interrogate-paths">
            <dt>{{ tInterrogateSetupPanel('workspaceLabel') }}</dt><dd><code>{{ stripWindowsVerbatimPrefix(plan.workspacePath) }}</code></dd>
            <dt>{{ plan.runtime.label }}</dt><dd>{{ plan.runtime.installed ? tInterrogateSetupPanel('installed') : formatSetupBytes(plan.runtime.downloadBytes) }}</dd>
            <dt>{{ plan.model.label }}</dt><dd>{{ plan.model.installed ? tInterrogateSetupPanel('readyLabel') : formatSetupBytes(plan.model.downloadBytes) }}</dd>
            <template v-for="item in paths" :key="item.label"><dt>{{ item.label }}</dt><dd><code>{{ item.path }}</code></dd></template>
            <dt>{{ tInterrogateSetupPanel('modelRevision') }}</dt><dd><code>{{ plan.model.revision }}</code></dd>
          </dl>
          <ul class="interrogate-sources"><li v-for="source in plan.sources" :key="source.url"><a :href="source.url" target="_blank" rel="noopener noreferrer" :aria-label="tInterrogateSetupPanel('sourceAria', { label: source.label })">{{ source.label }}</a><a v-if="source.licenseUrl" :href="source.licenseUrl" target="_blank" rel="noopener noreferrer" :aria-label="tInterrogateSetupPanel('licenseAria', { label: source.label })">{{ tInterrogateSetupPanel('license') }}</a></li></ul>
          <small>{{ tInterrogateSetupPanel('mirrorHint') }}</small>
        </div>
      </details>
    </template>
    <SetupTransferProgress v-if="running" :title="operation?.stages[operation.stageIndex] || tInterrogateSetupPanel('defaultStageTitle')"
      :phase="setupTransferPhase(operation)" :received="operation?.downloadedBytes" :total="operation?.totalBytes"
      :current-file="operation?.currentFile" :message="cancelling ? tInterrogateSetupPanel('cancelAccepted') : operation?.message">
      <p v-if="operation?.cancelAllowed === false" class="interrogate-hint">{{ operation.phase === 'activating' ? tInterrogateSetupPanel('activatingHint') : tInterrogateSetupPanel('installerHint') }}</p>
    </SetupTransferProgress>
    <p v-if="otherBusy" role="status">{{ tInterrogateSetupPanel('otherBusy') }}</p>
    <p v-if="error" class="interrogate-error" role="alert">{{ error }}</p>
    <p v-if="message && !running" role="status">{{ message }}</p>
    <div ref="actions" class="interrogate-actions" tabindex="-1" role="group" :aria-label="tInterrogateSetupPanel('actionsAria')">
      <button v-if="retryAvailable" class="btn btn-primary" type="button" :disabled="busy || checking || otherBusy || workspacePending" @click="retry"><ArchiveIcon name="download" />{{ checking || submitting ? tInterrogateSetupPanel('reconciling') : tInterrogateSetupPanel('retryDownload') }}</button>
      <button v-else-if="!ready && plan" class="btn btn-primary" type="button" :disabled="!canPrepare" @click="requestPrepare"><ArchiveIcon name="download" />{{ busy ? tInterrogateSetupPanel('preparingBtn') : tInterrogateSetupPanel('prepareNow') }}</button>
      <button v-if="running" class="btn btn-quiet" type="button" :disabled="!canCancel" @click="cancel">{{ cancelling ? tInterrogateSetupPanel('cancelling') : tInterrogateSetupPanel('cancelPrep') }}</button>
      <small v-if="running">{{ tInterrogateSetupPanel('canLeaveHint') }}</small>
    </div>
    <SystemDriveDownloadModal
      v-model:open="systemDrive.open.value"
      :workspace-path="systemDrive.workspacePath.value"
      @switch-workspace="systemDrive.onSwitchWorkspace"
      @continue="systemDrive.onContinueOnSystemDrive"
    />
  </section>
</template>

<script setup lang="ts">
import { interrogateSetupApi, isInterrogateSetupOperation, type InterrogateSetupOperation, type InterrogateSetupPlan } from '@/api/inferenceSetupApi'
import { waitLocalSetupOperation } from '@/api/localSetupOperation'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { useInterrogateReadiness } from '../composables/useInterrogateReadiness'
import { computed, onBeforeUpdate, onMounted, onUpdated, ref, onScopeDispose, shallowRef } from 'vue'
import { useRoute } from 'vue-router'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import SetupTransferProgress from '@/components/control/SetupTransferProgress.vue'
import SystemDriveDownloadModal from '@/components/control/SystemDriveDownloadModal.vue'
import { useSystemDriveGuard } from '@/composables/control/useSystemDriveGuard'
import { setupTransferPhase, formatSetupBytes, stripWindowsVerbatimPrefix } from '@/utils/localSetupPreparation'
import { tInterrogateSetupPanel } from '@/i18n/interrogateSetupPanel'

const systemDrive = useSystemDriveGuard()

function useInterrogateSetup() {
  const readiness = useInterrogateReadiness()
  const plan = shallowRef<InterrogateSetupPlan | null>(null)
  const operation = shallowRef<InterrogateSetupOperation | null>(null)
  const checking = ref(false), submitting = ref(false), cancelling = ref(false)
  const otherBusy = ref(false), workspacePending = ref(false)
  const message = ref(''), error = ref('')
  const running = computed(() => operation.value?.status === 'running')
  const ready = computed(() => !!plan.value?.ready && readiness.available.value)
  const busy = computed(() => submitting.value || running.value)
  const retryAvailable = computed(() => !ready.value && !running.value && (!!error.value || operation.value?.status === 'failed'))
  const enoughSpace = computed(() => plan.value?.freeBytes !== null && plan.value?.freeBytes !== undefined && plan.value.freeBytes >= plan.value.requiredBytes)
  const canPrepare = computed(() => !!plan.value?.supported && enoughSpace.value && !ready.value && !workspacePending.value && !busy.value && !checking.value && !otherBusy.value)
  const canCancel = computed(() => running.value && operation.value?.cancelAllowed === true && !cancelling.value)
  const desktop = getDesktopCapabilities(), life = new AbortController()
  let disposed = false, observing = false, planVersion = 0
  const causeText = (cause: unknown) => cause instanceof Error ? cause.message : tInterrogateSetupPanel('errActionFailed')

  async function refreshPlan() {
    if (disposed || !isLocalStudioHost()) return
    checking.value = true
    const version = ++planVersion
    try {
      const [next, binding] = await Promise.all([interrogateSetupApi.getPlan(life.signal), desktop?.getWorkspace()])
      if (disposed || version !== planVersion) return
      workspacePending.value = !!binding?.restartRequired
      plan.value = next
      await readiness.refresh(life.signal)
    } catch (cause) {
      if (!disposed && version === planVersion) { plan.value = null; error.value = tInterrogateSetupPanel('errReadPlanFailed', { cause: causeText(cause) }) }
    } finally { if (!disposed && version === planVersion) checking.value = false }
  }

  async function follow(initial: InterrogateSetupOperation) {
    if (disposed || observing) return
    observing = true
    operation.value = { ...initial, stages: [...initial.stages] }
    otherBusy.value = false
    try {
      if (initial.status === 'running') {
        await waitLocalSetupOperation({ ok: true, operation: initial }, {
          signal: life.signal, observeOnly: true, timeoutMs: 4 * 3600 * 1000,
          onOperation: next => {
            if (isInterrogateSetupOperation(next)) operation.value = { ...next, stages: [...next.stages] }
          },
        })
      }
      if (!disposed && operation.value?.status === 'completed') {
        error.value = ''
        message.value = tInterrogateSetupPanel('msgPrepDoneChecking')
      }
    } catch (cause) {
      if (!disposed) {
        error.value = causeText(cause)
        if (operation.value?.status === 'failed') message.value = tInterrogateSetupPanel('msgRetryKept')
      }
    } finally {
      observing = false
      cancelling.value = false
      if (!disposed) {
        await refreshPlan()
        if (!disposed && operation.value?.status === 'completed') {
          message.value = tInterrogateSetupPanel(ready.value ? 'msgReadyNoRestart' : 'msgBackendDoneRecheck')
        }
      }
    }
  }

  async function checkOperation() {
    if (disposed || submitting.value || observing || !isLocalStudioHost()) return
    try {
      const result = await interrogateSetupApi.getOperation(life.signal)
      if (disposed || submitting.value) return
      const current = result.operation
      if (current?.status === 'running' && isInterrogateSetupOperation(current) && current.workspacePath === plan.value?.workspacePath) {
        await follow(current)
      } else {
        otherBusy.value = current?.status === 'running'
      }
    } catch (cause) {
      if (!disposed) error.value = causeText(cause)
    }
  }

  async function refresh() {
    if (disposed || submitting.value || checking.value) return
    error.value = ''
    await refreshPlan()
    if (!disposed) await checkOperation()
  }

  async function initialize() {
    if (!isLocalStudioHost()) { error.value = tInterrogateSetupPanel('errLocalOnly'); return }
    await refresh()
  }

  async function retry() {
    if (!retryAvailable.value || busy.value || checking.value || otherBusy.value || workspacePending.value || disposed) return
    await refresh()
    if (!disposed && canPrepare.value) await prepare()
  }

  async function prepare() {
    if (!canPrepare.value || !plan.value || disposed) return
    submitting.value = true; error.value = ''; message.value = ''; cancelling.value = false
    try {
      const result = await interrogateSetupApi.prepare({
        workspacePath: plan.value.workspacePath, planId: plan.value.planId, reviewed: true,
      }, life.signal)
      submitting.value = false
      if (!disposed) await follow(result.operation)
    } catch (cause) {
      if (!disposed) error.value = causeText(cause)
    } finally {
      if (!disposed) submitting.value = false
    }
  }

  async function cancel() {
    if (!canCancel.value || !operation.value || disposed) return
    const id = operation.value.id
    cancelling.value = true
    try {
      await interrogateSetupApi.cancel(id, life.signal)
      if (!disposed && operation.value?.id === id) message.value = tInterrogateSetupPanel('cancelAccepted')
    } catch (cause) {
      if (!disposed) { cancelling.value = false; error.value = tInterrogateSetupPanel('errCancelUnconfirmed', { cause: causeText(cause) }) }
    }
  }

  function workspaceChanged() { workspacePending.value = true; planVersion++; void refresh() }
  window.addEventListener('huiyu:ai-workspace-changed', workspaceChanged)
  onScopeDispose(() => {
    disposed = true; planVersion++; life.abort()
    window.removeEventListener('huiyu:ai-workspace-changed', workspaceChanged)
  })
  return { plan, operation, readiness, checking, submitting, running, busy, ready, enoughSpace, canPrepare, canCancel, retryAvailable, retry,
    otherBusy, workspacePending, cancelling, error, message, initialize, refresh, prepare, cancel }
}

const { plan, operation, readiness, checking, submitting, running, busy, ready, enoughSpace, canPrepare, canCancel,
  otherBusy, workspacePending, cancelling, error, message, initialize, refresh, prepare, cancel, retryAvailable, retry } = useInterrogateSetup()
function requestPrepare() {
  void systemDrive.guard(() => prepare(), {
    workspacePath: plan.value?.workspacePath,
    needsDownload: (plan.value?.downloadBytes ?? 0) > 0,
  })
}
const runtimeStatus = computed(() => {
  const id = plan.value?.runtime.id
  if (id?.includes('webgpu')) return tInterrogateSetupPanel('runtimeReadyWebgpu')
  if (id?.includes('1.24.4')) return tInterrogateSetupPanel('runtimeReadyCpu')
  return tInterrogateSetupPanel('runtimeReadyDefault')
})
const paths = computed(() => plan.value ? [
  { label: tInterrogateSetupPanel('pathRuntimeRoot'), path: plan.value.paths.runtimeRoot },
  { label: tInterrogateSetupPanel('pathModelRoot'), path: plan.value.paths.modelRoot },
  { label: tInterrogateSetupPanel('pathDepsRoot'), path: plan.value.paths.depsRoot },
  { label: tInterrogateSetupPanel('pathCacheRoot'), path: plan.value.paths.cacheRoot },
] : [])
const route = useRoute()
const panel = ref<HTMLElement | null>(null), title = ref<HTMLElement | null>(null), actions = ref<HTMLElement | null>(null)
let focusOrigin: HTMLButtonElement | null = null
let focusHost: HTMLElement | null = null
function visible(element: HTMLElement | null) {
  if (!element?.isConnected || element.closest('[hidden], [inert], [aria-hidden="true"]') || getComputedStyle(element).visibility === 'hidden') return false
  const bounds = element.getBoundingClientRect()
  return bounds.width > 0 && bounds.height > 0 && bounds.bottom > 0 && bounds.top < innerHeight
}
onBeforeUpdate(() => {
  const active = document.activeElement
  focusOrigin = active instanceof HTMLButtonElement && panel.value?.contains(active) && visible(active) ? active : null
  focusHost = focusOrigin?.closest<HTMLElement>('.interrogate-actions') ?? title.value
})
onUpdated(() => {
  const origin = focusOrigin, host = focusHost
  focusOrigin = null; focusHost = null
  if (!origin || origin.isConnected && !origin.disabled || route.path !== '/control' || !document.hasFocus() || !visible(panel.value)) return
  if (document.activeElement !== document.body && document.activeElement !== origin) return
  if ([...document.querySelectorAll<HTMLElement>('dialog:modal, [aria-modal="true"]')].some(element =>
    element.getClientRects().length && !element.closest('[hidden], [aria-hidden="true"]') && getComputedStyle(element).visibility !== 'hidden')) return
  ;[host, actions.value, title.value].find(visible)?.focus({ preventScroll: true })
})
onMounted(() => { void initialize() })
</script>

<style scoped>
.interrogate-setup { display:grid; gap:var(--s-4); margin-bottom:var(--s-5); color:var(--text-primary); min-width:0; }
.interrogate-heading, .interrogate-actions { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-3); }
.interrogate-heading { justify-content:space-between; }
.interrogate-title-row { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); }
.interrogate-heading .panel-heading { margin:0; }
.interrogate-tech-tag { padding:1px var(--s-2); border-radius:var(--r-pill); border:1px solid var(--border-soft); background:var(--bg-base); color:var(--text-muted); font-family:var(--font-mono); font-size:var(--fs-mono-xs); }
.interrogate-state-pill { display:inline-flex; align-items:center; gap:var(--s-1); padding:2px var(--s-2); border-radius:var(--r-pill); border:1px solid var(--border-soft); background:var(--bg-base); color:var(--text-secondary); font-size:var(--fs-label-xs); font-weight:500; }
.interrogate-state-pill::before { content:""; inline-size:6px; block-size:6px; border-radius:var(--r-pill); border:1.5px solid currentColor; flex:none; }
.interrogate-state-pill[data-ready="true"] { border-color:color-mix(in srgb, var(--success) 38%, transparent); background:color-mix(in srgb, var(--success) 12%, var(--bg-surface)); color:var(--success-text); font-weight:600; }
.interrogate-state-pill[data-ready="true"]::before { border:0; background:currentColor; }
.interrogate-actions { min-height:var(--control-height); }
.interrogate-heading p, .interrogate-setup p { margin:0; color:var(--text-secondary); line-height:var(--lh-loose); overflow-wrap:anywhere; }
.interrogate-status { display:flex; align-items:center; gap:var(--s-2); padding:var(--s-3) var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); color:var(--text-secondary); font-size:var(--fs-label-sm); }
.interrogate-status > :first-child { width:18px; height:18px; flex-shrink:0; }
.interrogate-status[data-ready="true"] { border-color:color-mix(in srgb, var(--success) 34%, var(--border-soft)); color:var(--success-text); }
.interrogate-budget dt, .interrogate-paths dt, .interrogate-setup small { color:var(--text-secondary); font-size:var(--fs-label-xs); }
.interrogate-setup code { font-family:var(--font-mono); font-size:var(--fs-label-xs); overflow-wrap:anywhere; }
.interrogate-budget { display:grid; grid-template-columns:repeat(auto-fit, minmax(140px, 1fr)); gap:var(--s-3); margin:0; }
.interrogate-budget > div { padding:var(--s-3) var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); }
.interrogate-budget dd { margin:var(--s-1) 0 0; color:var(--text-primary); font-size:var(--fs-body-sm); font-weight:600; font-variant-numeric:tabular-nums; }
.interrogate-reasons { margin:0; padding-left:var(--s-5); color:var(--text-secondary); line-height:var(--lh-loose); }
.interrogate-setup .interrogate-warning, .interrogate-setup .interrogate-error { color:var(--danger-text); }
.interrogate-setup .interrogate-hint { font-size:var(--fs-label-sm); }
.interrogate-details { border-top:1px solid var(--border-soft); padding-top:var(--s-2); }
.interrogate-detail-content { display:grid; gap:var(--s-3); padding-top:var(--s-3); }
.interrogate-paths { display:grid; grid-template-columns:auto minmax(0,1fr); gap:var(--s-2) var(--s-4); margin:0; }
.interrogate-paths dd { margin:0; }
.interrogate-sources { display:flex; flex-wrap:wrap; gap:var(--s-2) var(--s-4); list-style:none; margin:0; padding:0; }
.interrogate-sources li { display:flex; gap:var(--s-2); }
.interrogate-setup :is(button,a,#interrogate-setup-title,.interrogate-actions):focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.interrogate-setup button:disabled { color:var(--text-disabled); opacity:1; }
@media (forced-colors:active) { .interrogate-setup :is(button,a,#interrogate-setup-title,.interrogate-actions):focus-visible { outline:2px solid Highlight; outline-offset:2px; } }
</style>
