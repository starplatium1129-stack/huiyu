<template>
  <section ref="panel" class="panel-card interrogate-setup" aria-labelledby="interrogate-setup-title">
    <div class="interrogate-heading">
      <div><h2 id="interrogate-setup-title" ref="title" class="panel-heading" tabindex="-1">{{ tInterrogateSetupPanel('title') }}</h2></div>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="checking || submitting" @click="refresh">{{ checking ? tInterrogateSetupPanel('checking') : tInterrogateSetupPanel('recheck') }}</button>
    </div>
    <div class="interrogate-status" :data-ready="ready" role="status" aria-live="polite">
      <ArchiveIcon :name="ready ? 'success' : 'info'" />
      <span>{{ ready ? runtimeStatus : checking ? tInterrogateSetupPanel('checkingEnv') : running ? tInterrogateSetupPanel('preparingStatus') : readiness.status.value.message }}</span>
    </div>
    <template v-if="plan">
      <div class="interrogate-location"><span>{{ tInterrogateSetupPanel('workspaceLabel') }}</span><code>{{ plan.workspacePath }}</code></div>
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
      :current-file="operation?.currentFile" :message="cancelState === 'accepted' ? tInterrogateSetupPanel('cancelAccepted') : operation?.message">
      <p v-if="operation?.cancelAllowed === false" class="interrogate-hint">{{ operation.phase === 'activating' ? tInterrogateSetupPanel('activatingHint') : tInterrogateSetupPanel('installerHint') }}</p>
    </SetupTransferProgress>
    <p v-if="otherBusy" role="status">{{ tInterrogateSetupPanel('otherBusy') }}</p>
    <p v-if="error" class="interrogate-error" role="alert">{{ error }}</p>
    <p v-if="message && !running" role="status">{{ message }}</p>
    <div ref="actions" class="interrogate-actions" tabindex="-1" role="group" :aria-label="tInterrogateSetupPanel('actionsAria')">
      <button v-if="operationUncertain" class="btn btn-primary" type="button" :disabled="submitting || checking" @click="reconcile">{{ tInterrogateSetupPanel('continueReconcile') }}</button>
      <button v-else-if="retryAvailable" class="btn btn-primary" type="button" :disabled="busy || checking || otherBusy || workspacePending" @click="retry"><ArchiveIcon name="download" />{{ checking || submitting ? tInterrogateSetupPanel('reconciling') : tInterrogateSetupPanel('retryDownload') }}</button>
      <button v-else-if="!ready && plan" class="btn btn-primary" type="button" :disabled="!canPrepare" @click="prepare()"><ArchiveIcon name="download" />{{ busy ? tInterrogateSetupPanel('preparingBtn') : tInterrogateSetupPanel('prepareNow') }}</button>
      <button v-if="running" class="btn btn-quiet" type="button" :disabled="!canCancel" @click="cancel">{{ cancelState === 'pending' || cancelState === 'accepted' ? tInterrogateSetupPanel('cancelling') : tInterrogateSetupPanel('cancelPrep') }}</button>
      <small v-if="running">{{ tInterrogateSetupPanel('canLeaveHint') }}</small>
    </div>
  </section>
</template>

<script setup lang="ts">
import { ApiClientError } from '@/api/client'
import { interrogateSetupApi, isInterrogateSetupOperation, type InterrogateSetupInput, type InterrogateSetupOperation, type InterrogateSetupPlan } from '@/api/inferenceSetupApi'
import type { ControlOperationView } from '@/types/api'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { useInterrogateReadiness } from '../composables/useInterrogateReadiness'
import { computed, onBeforeUpdate, onMounted, onUpdated, ref, onScopeDispose, shallowRef } from 'vue'
import { useRoute } from 'vue-router'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import SetupTransferProgress from '@/components/control/SetupTransferProgress.vue'
import { setupTransferPhase, formatSetupBytes } from '@/utils/localSetupPreparation'
import { tInterrogateSetupPanel } from '@/i18n/interrogateSetupPanel'

function useInterrogateSetup() {
  const readiness = useInterrogateReadiness()
  const plan = shallowRef<InterrogateSetupPlan | null>(null)
  const operation = shallowRef<InterrogateSetupOperation | null>(null)
  const checking = ref(false), submitting = ref(false), operationUncertain = ref(false)
  const operationChecked = ref(false), otherBusy = ref(false), workspacePending = ref(false)
  const message = ref(''), error = ref('')
  const cancelState = ref<'idle' | 'pending' | 'accepted' | 'failed'>('idle')
  const running = computed(() => operation.value?.status === 'running')
  const ready = computed(() => !!plan.value?.ready && readiness.available.value)
  const busy = computed(() => submitting.value || running.value)
  const retryAvailable = computed(() => !ready.value && !running.value && !operationUncertain.value
    && (!!error.value || operation.value?.status === 'failed'))
  const enoughSpace = computed(() => plan.value?.freeBytes !== null && plan.value?.freeBytes !== undefined && plan.value.freeBytes >= plan.value.requiredBytes)
  const canSubmit = computed(() => operationChecked.value && !workspacePending.value
    && !busy.value && !checking.value && !otherBusy.value && !operationUncertain.value)
  const canPrepare = computed(() => !!plan.value?.supported && enoughSpace.value && !ready.value && canSubmit.value)
  const canCancel = computed(() => running.value && operation.value?.cancelAllowed === true
    && cancelState.value !== 'pending' && cancelState.value !== 'accepted')
  const desktop = getDesktopCapabilities(), life = new AbortController()
  let disposed = false, polling = false, planVersion = 0, operationVersion = 0, settledId = '', readFailure = ''
  let pending: { input: InterrogateSetupInput; previousId: string | null } | null = null
  let planRead: Promise<void> | null = null
  let timer: ReturnType<typeof setTimeout> | undefined, wake: (() => void) | undefined
  const causeText = (cause: unknown) => cause instanceof Error ? cause.message : tInterrogateSetupPanel('errActionFailed')
  const matchesPlan = (value: InterrogateSetupOperation) => !!plan.value && value.workspacePath === plan.value.workspacePath && value.planId === plan.value.planId

  async function refreshPlan() {
    if (disposed || !isLocalStudioHost()) return
    if (planRead) { await planRead; return refreshPlan() }
    checking.value = true
    const version = ++planVersion
    const read = (async () => { try {
      const [next, binding] = await Promise.all([interrogateSetupApi.getPlan(life.signal), desktop?.getWorkspace()])
      if (disposed || version !== planVersion) return
      workspacePending.value = !!binding && (binding.restartRequired || binding.activeRoot !== next.workspacePath)
      plan.value = next
      await readiness.refresh(life.signal)
    } catch (cause) {
      if (!disposed && version === planVersion) { plan.value = null; error.value = tInterrogateSetupPanel('errReadPlanFailed', { cause: causeText(cause) }) }
    } finally { if (!disposed && version === planVersion) checking.value = false } })()
    planRead = read
    try { await read } finally { if (planRead === read) planRead = null; if (!disposed) checking.value = false }
  }

  // A receipt is recovered only by its exact ID or by the submitted plan and
  // workspace with a different ID from the pre-submit operation. Never repost.
  function receive(value: ControlOperationView | null): boolean {
    const own = isInterrogateSetupOperation(value) && matchesPlan(value) ? value : null
    if (pending || running.value) {
      const matches = own && (operation.value?.status === 'running' ? own.id === operation.value.id
        : !!pending && own.id !== pending.previousId && own.workspacePath === pending.input.workspacePath && own.planId === pending.input.planId)
      if (!matches) {
        if (operation.value?.status === 'running' && value?.id !== operation.value.id) {
          // The runtime only replaces a terminal operation. Its old result may
          // already be gone; release observation without inventing success.
          pending = null; operation.value = null; operationUncertain.value = false
          otherBusy.value = value?.status === 'running'; operationChecked.value = true
          error.value = ''; message.value = tInterrogateSetupPanel('msgOldOpEnded')
          return true
        }
        const upgradeConfirmed = !pending?.input.upgradeToOnnx || plan.value?.runtime.id.includes('webgpu')
        if (ready.value && upgradeConfirmed) {
          pending = null; operation.value = null; operationUncertain.value = false
          otherBusy.value = value?.status === 'running'; operationChecked.value = true
          error.value = ''; message.value = tInterrogateSetupPanel('msgAlreadyReady')
          return false
        }
        throw new Error(tInterrogateSetupPanel('errStatusUnconfirmed'))
      }
    } else if (!own) {
      otherBusy.value = value?.status === 'running'
      operationChecked.value = true
      return false
    }
    if (!own) return false
    if (operationUncertain.value) error.value = ''
    operation.value = { ...own, stages: [...own.stages] }
    otherBusy.value = false; operationChecked.value = true; operationUncertain.value = false
    if (own.status === 'running' || own.id === settledId) return false
    settledId = own.id; pending = null
    if (own.status === 'failed') {
      error.value = own.error || own.message
      message.value = tInterrogateSetupPanel('msgRetryKept')
    } else { error.value = ''; message.value = tInterrogateSetupPanel('msgPrepDoneChecking') }
    return true
  }

  async function reconcile() {
    if (disposed || submitting.value || !isLocalStudioHost()) return
    if (!plan.value) {
      if (checking.value) return
      await refreshPlan()
      if (disposed || !plan.value) return
    }
    const version = ++operationVersion
    try {
      const result = await interrogateSetupApi.getOperation(life.signal)
      if (disposed || submitting.value || version !== operationVersion) return
      if (error.value === readFailure) error.value = ''
      readFailure = ''
      const wasOtherBusy = otherBusy.value
      const finished = receive(result.operation)
      if (finished || wasOtherBusy && !otherBusy.value) {
        await refreshPlan()
        if (disposed) return
        if (operation.value?.status === 'completed') message.value = tInterrogateSetupPanel(ready.value ? 'msgReadyNoRestart' : 'msgBackendDoneRecheck')
      }
    } catch (cause) {
      if (disposed || version !== operationVersion) return
      operationChecked.value = false
      if (pending || running.value) operationUncertain.value = true
      error.value = readFailure = causeText(cause)
    }
  }

  async function poll() {
    if (polling || disposed || !isLocalStudioHost()) return
    polling = true
    try {
      while (!disposed) {
        await new Promise<void>(resolve => { wake = resolve; timer = setTimeout(resolve, 1500) })
        timer = undefined; wake = undefined
        if (!disposed && !submitting.value && plan.value) await reconcile()
      }
    } finally { polling = false }
  }
  async function refresh() {
    if (disposed || submitting.value || checking.value) return
    error.value = ''
    await refreshPlan()
    if (!disposed) await reconcile()
  }
  async function initialize() {
    if (!isLocalStudioHost()) { error.value = tInterrogateSetupPanel('errLocalOnly'); return }
    await refresh()
    if (!disposed) void poll()
  }
  async function retry() {
    if (!retryAvailable.value || busy.value || checking.value || otherBusy.value || workspacePending.value || disposed) return
    // Refresh the plan and recover any accepted operation before a new POST.
    await refresh()
    if (!disposed && canPrepare.value) await prepare()
  }
  async function prepare() {
    if (!canPrepare.value || !plan.value || disposed) return
    submitting.value = true; operationVersion++; error.value = ''; message.value = ''; cancelState.value = 'idle'
    let posted = false
    const input: InterrogateSetupInput = {
      workspacePath: plan.value.workspacePath, planId: plan.value.planId, reviewed: true,
    }
    try {
      const binding = await desktop?.getWorkspace()
      if (disposed) return
      if (binding && (binding.restartRequired || binding.activeRoot !== input.workspacePath)) {
        workspacePending.value = true
        throw new Error(tInterrogateSetupPanel('errWorkspaceChanged'))
      }
      const before = await interrogateSetupApi.getOperation(life.signal)
      if (disposed) return
      if (before.operation?.status === 'running') {
        receive(before.operation)
        message.value = tInterrogateSetupPanel(otherBusy.value ? 'msgOtherBusyWait' : 'msgResumedProgress')
        return
      }
      pending = { input, previousId: before.operation?.id ?? null }; operation.value = null; posted = true
      const result = await interrogateSetupApi.prepare(input, life.signal)
      if (!disposed) {
        receive(result.operation)
        if (result.operation.status !== 'running') {
          await refreshPlan()
          if (!disposed && result.operation.status === 'completed') message.value = tInterrogateSetupPanel(ready.value ? 'msgReadyNoRestart' : 'msgBackendDoneRecheck')
        }
      }
    } catch (cause) {
      if (disposed) return
      if (posted && !(cause instanceof ApiClientError && cause.kind === 'http' && cause.status < 500)) {
        operationUncertain.value = true
        error.value = tInterrogateSetupPanel('errSubmitUnconfirmed')
      } else { pending = null; error.value = causeText(cause) }
    } finally {
      if (!disposed) { submitting.value = false; operationVersion++; await reconcile() }
    }
  }
  async function cancel() {
    if (!canCancel.value || !operation.value || disposed) return
    const id = operation.value.id
    cancelState.value = 'pending'
    try {
      await interrogateSetupApi.cancel(id, life.signal)
      if (!disposed && operation.value?.id === id) { cancelState.value = 'accepted'; message.value = tInterrogateSetupPanel('cancelAccepted') }
    } catch (cause) {
      if (!disposed) { cancelState.value = 'failed'; error.value = tInterrogateSetupPanel('errCancelUnconfirmed', { cause: causeText(cause) }) }
    } finally { if (!disposed) await reconcile() }
  }
  function workspaceChanged() { workspacePending.value = true; planVersion++; void refreshPlan().then(reconcile) }
  window.addEventListener('huiyu:ai-workspace-changed', workspaceChanged)
  onScopeDispose(() => {
    disposed = true; planVersion++; operationVersion++; life.abort(); clearTimeout(timer); wake?.()
    window.removeEventListener('huiyu:ai-workspace-changed', workspaceChanged)
    // Detach HTTP/polling only. The accepted installation belongs to the runtime.
  })
  return { plan, operation, readiness, checking, submitting, running, busy, ready, enoughSpace, canPrepare, canCancel, retryAvailable, retry,
    otherBusy, workspacePending, operationUncertain, cancelState, error, message, initialize, refresh, reconcile, prepare, cancel }
}

const { plan, operation, readiness, checking, submitting, running, busy, ready, enoughSpace, canPrepare, canCancel,
  otherBusy, workspacePending, operationUncertain, cancelState, error, message, initialize, refresh, reconcile, prepare, cancel, retryAvailable, retry } = useInterrogateSetup()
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
.interrogate-heading .panel-heading { margin:0 0 var(--s-2); }
.interrogate-actions { min-height:var(--control-height); }
.interrogate-heading p, .interrogate-setup p { margin:0; color:var(--text-secondary); line-height:var(--lh-loose); overflow-wrap:anywhere; }
.interrogate-status { display:flex; align-items:flex-start; gap:var(--s-2); color:var(--text-secondary); }
.interrogate-status > :first-child { width:18px; height:18px; flex-shrink:0; margin-top:3px; }
.interrogate-status[data-ready="true"] { color:var(--success-text); }
.interrogate-location { display:grid; gap:var(--s-1); }
.interrogate-location > span, .interrogate-budget dt, .interrogate-paths dt, .interrogate-setup small { color:var(--text-secondary); font-size:var(--fs-label-sm); }
.interrogate-setup code { font-family:var(--font-mono); font-size:var(--fs-label-sm); overflow-wrap:anywhere; }
.interrogate-budget { display:flex; flex-wrap:wrap; gap:var(--s-5); margin:0; }
.interrogate-budget dd { margin:var(--s-1) 0 0; color:var(--text-primary); font-variant-numeric:tabular-nums; }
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
