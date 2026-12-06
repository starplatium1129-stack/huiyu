<template>
  <section ref="panel" class="panel-card interrogate-setup" aria-labelledby="interrogate-setup-title">
    <div class="interrogate-heading">
      <div><h2 id="interrogate-setup-title" ref="title" class="panel-heading" tabindex="-1">图片反推 · PixAI</h2></div>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="checking || submitting" @click="refresh">{{ checking ? '检查中…' : '重新检查' }}</button>
    </div>
    <div class="interrogate-status" :data-ready="ready" role="status" aria-live="polite">
      <ArchiveIcon :name="ready ? 'success' : 'info'" />
      <span>{{ ready ? runtimeStatus : checking ? '正在检查环境…' : running ? '正在准备图片反推…' : readiness.status.value.message }}</span>
    </div>
    <template v-if="plan">
      <div class="interrogate-location"><span>AI 工作区</span><code>{{ plan.workspacePath }}</code></div>
      <p v-if="workspacePending" class="interrogate-warning" role="status">AI 工作区已更改，请先在<RouterLink :to="{ query: $route.query, hash: '#control-setup' }">首次配置</RouterLink>完成目录切换后再检查。</p>
      <ul v-if="!plan.supported && plan.reasons.length" class="interrogate-reasons"><li v-for="reason in plan.reasons" :key="reason">{{ reason }}</li></ul>
      <p v-else-if="!plan.supported" class="interrogate-warning">当前环境暂不支持自动准备，请检查工作区与设备。</p>
      <template v-if="!ready && !onnxUpgrade">
        <dl class="interrogate-budget">
          <div><dt>最多下载</dt><dd>{{ formatSetupBytes(plan.downloadBytes) }}</dd></div>
          <div><dt>所需空间</dt><dd>{{ formatSetupBytes(plan.requiredBytes) }}</dd></div>
          <div><dt>可用空间</dt><dd>{{ plan.freeBytes === null ? '未知' : formatSetupBytes(plan.freeBytes) }}</dd></div>
          <div><dt>运行设备</dt><dd>GPU (WebGPU) / CPU 自动切换</dd></div>
        </dl>
        <p v-if="plan.supported && !enoughSpace" class="interrogate-warning" role="status">空间不足，请释放空间或更换可写目录。</p>
        <p class="interrogate-hint">ONNX Runtime WebGPU（DX12）· 无需 Python、CUDA 或重启</p>
      </template>
      <section v-if="onnxUpgrade" class="interrogate-upgrade" aria-labelledby="interrogate-upgrade-title">
        <h3 id="interrogate-upgrade-title">可升级到免 Python GPU 反推（ONNX Runtime WebGPU DX12）</h3>
        <dl class="interrogate-budget">
          <div><dt>最多下载</dt><dd>{{ formatSetupBytes(onnxUpgrade.downloadBytes) }}</dd></div>
          <div><dt>所需空间</dt><dd>{{ formatSetupBytes(onnxUpgrade.requiredBytes) }}</dd></div>
          <div><dt>可用空间</dt><dd>{{ onnxUpgrade.freeBytes === null ? '未知' : formatSetupBytes(onnxUpgrade.freeBytes) }}</dd></div>
        </dl>
        <p id="interrogate-upgrade-hint" class="interrogate-hint">{{ onnxUpgrade.supported ? '无需 Python 或重启 · ' : '' }}保留原有 Python 目录不删除</p>
        <ul v-if="onnxUpgrade.reasons.length" class="interrogate-reasons"><li v-for="reason in onnxUpgrade.reasons" :key="reason">{{ reason }}</li></ul>
        <ul class="interrogate-sources"><li v-for="source in onnxUpgrade.sources" :key="source.url"><a :href="source.url" target="_blank" rel="noopener noreferrer">{{ source.label }}</a><a v-if="source.licenseUrl" :href="source.licenseUrl" target="_blank" rel="noopener noreferrer" :aria-label="`${source.label}许可，在新窗口打开`">许可</a></li></ul>
        <div class="interrogate-actions">
          <button class="btn btn-primary" type="button" :disabled="!canUpgrade" aria-describedby="interrogate-upgrade-hint" @click="prepare(true)">
            <ArchiveIcon name="download" />{{ busy ? '正在准备…' : '一键升级到免 Python GPU' }}
          </button>
        </div>
      </section>
      <details class="interrogate-details">
        <StudioDisclosureSummary>下载位置与来源</StudioDisclosureSummary>
        <div class="interrogate-detail-content">
          <dl class="interrogate-paths">
            <dt>{{ plan.runtime.label }}</dt><dd>{{ plan.runtime.installed ? '已安装' : formatSetupBytes(plan.runtime.downloadBytes) }}</dd>
            <dt>{{ plan.model.label }}</dt><dd>{{ plan.model.installed ? '已就绪' : formatSetupBytes(plan.model.downloadBytes) }}</dd>
            <template v-for="item in paths" :key="item.label"><dt>{{ item.label }}</dt><dd><code>{{ item.path }}</code></dd></template>
            <dt>模型版本</dt><dd><code>{{ plan.model.revision }}</code></dd>
          </dl>
          <ul class="interrogate-sources"><li v-for="source in plan.sources" :key="source.url"><a :href="source.url" target="_blank" rel="noopener noreferrer" :aria-label="`${source.label}来源，在新窗口打开`">{{ source.label }}</a><a v-if="source.licenseUrl" :href="source.licenseUrl" target="_blank" rel="noopener noreferrer" :aria-label="`${source.label}许可，在新窗口打开`">许可</a></li></ul>
          <small>优先国内镜像 · 断流自动重试并支持续传</small>
        </div>
      </details>
    </template>
    <SetupTransferProgress v-if="running" :title="operation?.stages[operation.stageIndex] || '正在准备图片反推'"
      :phase="setupTransferPhase(operation)" :received="operation?.downloadedBytes" :total="operation?.totalBytes"
      :current-file="operation?.currentFile" :message="cancelState === 'accepted' ? '已请求取消，等待后台结束。' : operation?.message">
      <p v-if="operation?.cancelAllowed === false" class="interrogate-hint">{{ operation.phase === 'activating' ? '正在保存并启用反推配置，请等待完成。' : '正在完成系统安装步骤，请在 Windows 安装器中继续或取消。' }}</p>
    </SetupTransferProgress>
    <p v-if="otherBusy" role="status">控制室另有操作正在进行，结束后即可准备图片反推。</p>
    <p v-if="error" class="interrogate-error" role="alert">{{ error }}</p>
    <p v-if="message && !running" role="status">{{ message }}</p>
    <div ref="actions" class="interrogate-actions" tabindex="-1" role="group" aria-label="图片反推操作">
      <button v-if="operationUncertain" class="btn btn-primary" type="button" :disabled="submitting || checking" @click="reconcile">继续核对进度</button>
      <button v-else-if="retryAvailable" class="btn btn-primary" type="button" :disabled="busy || checking || otherBusy || workspacePending" @click="retry"><ArchiveIcon name="download" />{{ checking || submitting ? '正在核对…' : '重试并继续下载' }}</button>
      <button v-else-if="!ready && plan && !onnxUpgrade" class="btn btn-primary" type="button" :disabled="!canPrepare" @click="prepare()"><ArchiveIcon name="download" />{{ busy ? '正在准备…' : '一键准备' }}</button>
      <button v-if="running" class="btn btn-quiet" type="button" :disabled="!canCancel" @click="cancel">{{ cancelState === 'pending' || cancelState === 'accepted' ? '正在取消…' : '取消准备' }}</button>
      <small v-if="running">可以离开此页，后台会继续准备。</small>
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
  const onnxUpgrade = computed(() => plan.value?.onnxUpgradeAvailable ? plan.value.onnxUpgrade : undefined)
  const retryAvailable = computed(() => !onnxUpgrade.value && !ready.value && !running.value && !operationUncertain.value
    && (!!error.value || operation.value?.status === 'failed'))
  const enoughSpace = computed(() => plan.value?.freeBytes !== null && plan.value?.freeBytes !== undefined && plan.value.freeBytes >= plan.value.requiredBytes)
  const canSubmit = computed(() => operationChecked.value && !workspacePending.value
    && !busy.value && !checking.value && !otherBusy.value && !operationUncertain.value)
  const canPrepare = computed(() => !!plan.value?.supported && enoughSpace.value && !ready.value && canSubmit.value)
  const canUpgrade = computed(() => {
    const target = onnxUpgrade.value
    return !!target?.supported && target.freeBytes !== null && target.freeBytes >= target.requiredBytes && canSubmit.value
  })
  const canCancel = computed(() => running.value && operation.value?.cancelAllowed === true
    && cancelState.value !== 'pending' && cancelState.value !== 'accepted')
  const desktop = getDesktopCapabilities(), life = new AbortController()
  let disposed = false, polling = false, planVersion = 0, operationVersion = 0, settledId = '', readFailure = ''
  let pending: { input: InterrogateSetupInput; previousId: string | null } | null = null
  let planRead: Promise<void> | null = null
  let timer: ReturnType<typeof setTimeout> | undefined, wake: (() => void) | undefined
  const causeText = (cause: unknown) => cause instanceof Error ? cause.message : '操作未完成，请重新检查'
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
      if (!disposed && version === planVersion) { plan.value = null; error.value = '读取反推准备计划失败：' + causeText(cause) }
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
          error.value = ''; message.value = '原准备操作已结束，结果未保留；正在重新检查组件。'
          return true
        }
        const upgradeConfirmed = !pending?.input.upgradeToOnnx || plan.value?.runtime.id.includes('webgpu')
        if (ready.value && upgradeConfirmed) {
          pending = null; operation.value = null; operationUncertain.value = false
          otherBusy.value = value?.status === 'running'; operationChecked.value = true
          error.value = ''; message.value = '反推已就绪，可以直接使用。'
          return false
        }
        throw new Error('尚未确认本次准备的后台状态，请继续核对进度；不会重复提交。')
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
      message.value = '已完成文件与下载进度保留，点击重试可继续准备。'
    } else { error.value = ''; message.value = '准备完成，正在检查反推是否就绪。' }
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
        if (operation.value?.status === 'completed') message.value = ready.value ? '反推已准备好，可以直接使用，无需重启。' : '后台准备已结束，请重新检查反推状态。'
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
    if (!isLocalStudioHost()) { error.value = '请在本机控制室准备图片反推。'; return }
    await refresh()
    if (!disposed) void poll()
  }
  async function retry() {
    if (!retryAvailable.value || busy.value || checking.value || otherBusy.value || workspacePending.value || disposed) return
    // Refresh the plan and recover any accepted operation before a new POST.
    await refresh()
    if (!disposed && canPrepare.value) await prepare()
  }
  async function prepare(upgradeToOnnx = false) {
    if (!(upgradeToOnnx ? canUpgrade.value : canPrepare.value) || !plan.value || disposed) return
    submitting.value = true; operationVersion++; error.value = ''; message.value = ''; cancelState.value = 'idle'
    let posted = false
    const input: InterrogateSetupInput = {
      workspacePath: plan.value.workspacePath, planId: plan.value.planId, reviewed: true,
      ...(upgradeToOnnx ? { upgradeToOnnx: true } : {}),
    }
    try {
      const binding = await desktop?.getWorkspace()
      if (disposed) return
      if (binding && (binding.restartRequired || binding.activeRoot !== input.workspacePath)) {
        workspacePending.value = true
        throw new Error('AI 工作区已改变，请先在首次配置中完成目录切换，再重新检查。')
      }
      const before = await interrogateSetupApi.getOperation(life.signal)
      if (disposed) return
      if (before.operation?.status === 'running') {
        receive(before.operation)
        message.value = otherBusy.value ? '控制室另有操作正在进行，请等待结束。' : '已恢复后台准备进度。'
        return
      }
      pending = { input, previousId: before.operation?.id ?? null }; operation.value = null; posted = true
      const result = await interrogateSetupApi.prepare(input, life.signal)
      if (!disposed) {
        receive(result.operation)
        if (result.operation.status !== 'running') {
          await refreshPlan()
          if (!disposed && result.operation.status === 'completed') message.value = ready.value ? '反推已准备好，可以直接使用，无需重启。' : '后台准备已结束，请重新检查反推状态。'
        }
      }
    } catch (cause) {
      if (disposed) return
      if (posted && !(cause instanceof ApiClientError && cause.kind === 'http' && cause.status < 500)) {
        operationUncertain.value = true
        error.value = '接收结果尚未确认，正在核对后台进度；请勿重复提交。'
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
      if (!disposed && operation.value?.id === id) { cancelState.value = 'accepted'; message.value = '已请求取消，等待后台结束。' }
    } catch (cause) {
      if (!disposed) { cancelState.value = 'failed'; error.value = '取消尚未确认：' + causeText(cause) }
    } finally { if (!disposed) await reconcile() }
  }
  function workspaceChanged() { workspacePending.value = true; planVersion++; void refreshPlan().then(reconcile) }
  window.addEventListener('huiyu:ai-workspace-changed', workspaceChanged)
  onScopeDispose(() => {
    disposed = true; planVersion++; operationVersion++; life.abort(); clearTimeout(timer); wake?.()
    window.removeEventListener('huiyu:ai-workspace-changed', workspaceChanged)
    // Detach HTTP/polling only. The accepted installation belongs to the runtime.
  })
  return { plan, operation, readiness, checking, submitting, running, busy, ready, enoughSpace, canPrepare, canCancel, onnxUpgrade, canUpgrade, retryAvailable, retry,
    otherBusy, workspacePending, operationUncertain, cancelState, error, message, initialize, refresh, reconcile, prepare, cancel }
}

const { plan, operation, readiness, checking, submitting, running, busy, ready, enoughSpace, canPrepare, canCancel,
  onnxUpgrade, canUpgrade, otherBusy, workspacePending, operationUncertain, cancelState, error, message, initialize, refresh, reconcile, prepare, cancel, retryAvailable, retry } = useInterrogateSetup()
const runtimeStatus = computed(() => {
  const id = plan.value?.runtime.id
  if (plan.value?.legacyPythonActive || id === 'pixai-python') return '已就绪 · 旧版 Python 环境'
  if (id?.includes('webgpu')) return '已就绪 · 免 Python GPU（WebGPU ONNX）· 首次使用时加载'
  if (id?.includes('1.24.4')) return '已就绪 · 免 Python CPU（旧版 ONNX 1.24.4）'
  return '已就绪 · 首次使用时加载'
})
const paths = computed(() => plan.value ? [
  { label: '运行库', path: plan.value.paths.runtimeRoot }, { label: '反推模型', path: plan.value.paths.modelRoot },
  { label: '模型依赖', path: plan.value.paths.depsRoot }, { label: '下载缓存', path: plan.value.paths.cacheRoot },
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
.interrogate-upgrade { display:grid; gap:var(--s-3); padding:var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-elevated); }
.interrogate-upgrade h3 { margin:0; font-size:var(--fs-label); color:var(--text-primary); }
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
