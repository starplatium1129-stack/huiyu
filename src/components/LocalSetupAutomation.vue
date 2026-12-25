<template>
  <div ref="automationRoot" class="setup-automation">
    <p v-if="automation.error.value" ref="errorEl" tabindex="-1" class="setup-error" role="alert">{{ automation.error.value }}</p>
    <p v-else-if="automation.recoveryNotice.value && !automation.busy.value" class="setup-note" role="status">{{ automation.recoveryNotice.value }}</p>
    <div v-if="automation.operationUncertain.value" class="setup-blocker" role="status"><ArchiveIcon name="info" /><span>{{ t('unconfirmedProgress') }}</span><button class="btn btn-primary btn-sm" type="button" @click="automation.retryOperation">{{ t('resumeCheck') }}</button></div>
    <template v-if="automation.completed.value">
      <div class="setup-finished" role="status">
        <span class="setup-finished-mark"><ArchiveIcon name="success" /></span>
        <h3>{{ automation.engineRestartRequired.value ? t('readyOnRestart') : t('resourcesReady') }}</h3>
        <div class="setup-finished-items"><span v-if="automation.drawing.value"><ArchiveIcon name="model" />{{ selectedImage?.label }}</span><span v-if="selectedChat"><ArchiveIcon name="chat" />{{ selectedChat.label }}</span></div>
        <div class="setup-buttons">
          <button v-if="automation.engineRestartRequired.value && canRestart" class="btn btn-primary" type="button" :disabled="restarting || blocked" @click="emit('restart')"><ArchiveIcon name="refresh" />{{ restarting ? t('restarting') : t('restartDrawing') }}</button>
          <span v-else-if="automation.engineRestartRequired.value">{{ t('restartRequired') }}</span>
          <RouterLink v-else-if="automation.drawing.value" class="btn btn-primary" :to="firstDrawingRoute(automation.modelId.value, 'anima')"><ArchiveIcon name="spark" />{{ t('firstImage') }}</RouterLink>
          <RouterLink v-if="automation.chatId.value && !automation.engineRestartRequired.value" class="btn btn-ghost" to="/chat"><ArchiveIcon name="chat" />{{ t('openChat') }}</RouterLink>
        </div>
        <small v-if="automation.engineRestartRequired.value && canRestart">{{ t('restartHelp') }}</small>
      </div>
    </template>
    <template v-else-if="automation.busy.value">
      <ol class="setup-pipeline" :aria-label="t('setupProgress')">
        <li v-for="(item, index) in progressSteps" :key="item.id" :data-current="automation.stage.value === item.id" :data-done="index < stageIndex" :aria-current="automation.stage.value === item.id ? 'step' : undefined"><span><ArchiveIcon v-if="index < stageIndex" name="success" /><template v-else>{{ index + 1 }}</template></span><strong>{{ item.label }}</strong></li>
      </ol>
      <section v-if="downloadRows.length" class="setup-downloads" :aria-labelledby="downloadHeading">
        <div class="setup-manifest-heading">
          <h3 :id="downloadHeading">{{ automation.stage.value === 'environment' ? t('runtimeFiles') : t('modelDownloads') }}</h3>
          <span role="status">{{ t('filesReady', { downloadedFiles, length: downloadRows.length }) }}</span>
        </div>
        <div class="setup-transfer-total">
          <div class="setup-transfer-file">
            <strong :id="downloadTotalLabel">{{ t('batchProgress') }}</strong>
            <strong aria-hidden="true">{{ batchProgress.percent }}%</strong>
          </div>
          <progress :max="batchProgress.total" :value="batchProgress.received" :aria-labelledby="downloadTotalLabel" />
          <div class="setup-transfer-metrics">
            <span>{{ formatBytes(batchProgress.received) }} / {{ formatBytes(batchProgress.total) }}</span>
            <span v-if="batchProgress.speed">{{ t('speed', { value: formatBytes(Math.round(batchProgress.speed)) }) }}<span v-if="batchProgress.eta"> {{ t('remainingTime', { eta: batchProgress.eta }) }}</span></span>
          </div>
        </div>
        <ul class="setup-transfer-list">
          <li v-for="row in downloadRows" :key="row.model.id">
            <div class="setup-transfer-file">
              <strong>{{ packageName(row.model) }}</strong>
              <span>{{ downloadPhases[row.phase] }}</span>
            </div>
            <template v-if="['checking', 'connecting', 'downloading', 'retrying', 'verifying'].includes(row.phase)">
              <progress :max="row.expectedBytes" :value="row.bytesRead" :aria-label="`${packageName(row.model)} · ${downloadPhases[row.phase]}`" />
              <div class="setup-transfer-metrics">
                <span>{{ formatBytes(row.bytesRead) }} / {{ formatBytes(row.expectedBytes) }}</span>
                <span v-if="row.phase === 'downloading' && row.bytesPerSecond">{{ t('speed', { value: formatBytes(Math.round(row.bytesPerSecond)) }) }}</span>
              </div>
            </template>
            <small v-if="row.source || row.message" class="setup-transfer-detail">{{ [row.source, row.message].filter(Boolean).join(' · ') }}</small>
          </li>
        </ul>
      </section>
      <SetupTransferProgress v-else :title="progressSteps[stageIndex]?.label || t('checkingSetup')"
        :phase="automation.stage.value ?? 'preparing'" :completed-files="automation.workProgress.value?.done"
        :total-files="automation.workProgress.value?.total" :message="automation.message.value" />
      <div class="setup-buttons">
        <button class="btn btn-ghost" type="button" :disabled="automation.recoveryPending.value || ['pending', 'accepted'].includes(automation.cancelState.value)" @click="automation.cancel">{{ cancelLabel }}</button>
      </div>
    </template>
    <template v-else>
      <div class="setup-choice-grid">
        <div class="setup-choices">
          <div v-if="focusMode !== 'chat' && automation.chatModels.value.length" class="setup-quick-chat-bar">
            <span>{{ t('chatOnlyPrompt') }}</span>
            <button class="btn btn-quiet btn-sm" type="button" @click="automation.enterChatSetup">{{ t('chatOnly') }}</button>
          </div>
          <article v-if="focusMode !== 'chat'" class="setup-choice" :data-selected="automation.drawing.value">
            <label class="setup-choice-toggle"><input v-model="automation.drawing.value" type="checkbox" /><ArchiveIcon name="image" /><strong>{{ t('aiDrawing') }}</strong><span class="setup-optional">{{ t('recommended') }}</span></label>
            <div class="setup-choice-body">
              <label for="setup-image-model" class="setup-field-label">{{ t('drawingModel') }}</label>
              <StudioSelect id="setup-image-model" v-model="automation.modelId.value" :label="t('drawingModel')" :options="imageOptions" :disabled="!automation.drawing.value" />
              <small v-if="selectedImage">{{ formatBytes(selectedImage.preparation!.expectedBytes) }} · ComfyUI</small>
              <label v-if="automation.drawing.value" class="setup-addon"><input v-model="automation.loras.value" type="checkbox" /><span><strong>{{ t('characterPack') }}</strong></span></label>
            </div>
          </article>
          <article id="setup-chat-options" class="setup-choice" :data-selected="chatEnabled">
            <label class="setup-choice-toggle"><input v-model="chatEnabled" type="checkbox" /><ArchiveIcon name="chat" /><strong>{{ t('localChat') }}</strong><span class="setup-optional">{{ t('optional') }}</span></label>
            <div v-if="chatEnabled" class="setup-choice-body">
              <StudioSelect id="setup-chat-model" v-model="automation.chatId.value" :label="t('chatModel')" :options="chatOptions" />
              <small>{{ automation.recommendation.value.label }}</small>
            </div>
          </article>
          <details v-if="automation.drawing.value && snapshot.comfy.installation === 'present'"><StudioDisclosureSummary>{{ t('repairRuntime') }}</StudioDisclosureSummary><div data-disclosure-content><label class="setup-addon"><input v-model="automation.rebuildComfy.value" type="checkbox" /><span><strong>{{ t('extractAgain') }}</strong><small>{{ t('keepModels') }}</small></span></label></div></details>
          <div v-if="automation.drawing.value && automation.externalEnvironment.value" class="setup-existing">
            <ArchiveIcon name="info" /><strong>{{ t('comfyFound') }}</strong>
            <div class="setup-buttons"><button class="btn btn-ghost btn-sm" type="button" @click="emit('refresh')">{{ t('recheck') }}</button><button v-if="canChooseWorkspace" class="btn btn-quiet btn-sm" type="button" @click="emit('workspace')">{{ t('changeWorkspace') }}</button></div>
          </div>
          <div v-else-if="automation.drawing.value && (snapshot.comfy.installation !== 'present' || automation.rebuildComfy.value)" class="setup-runtime">
            <span :id="comfyRuntimeLabel" class="setup-field-label">{{ t('windowsRuntime') }}</span>
            <div class="setup-runtime-segments studio-segments studio-segments--compact" role="group" :aria-labelledby="comfyRuntimeLabel">
              <AnimatedSelection />
              <button v-for="opt in comfyRuntimeOptions" :key="opt.value" type="button" :aria-pressed="automation.environment.value === opt.value" @click="automation.environment.value = opt.value">
                <span>{{ opt.label }}</span>
                <small>{{ opt.sub }}</small>
              </button>
            </div>
            <small v-if="automation.comfyDriverNote.value" class="setup-driver-note" role="status">{{ automation.comfyDriverNote.value }}</small>
            <small v-else-if="automation.environment.value === 'comfy-amd'">{{ t('amdDriver') }}</small>
            <small v-else>{{ t('intelUnsupported') }}</small>
          </div>
          <div v-if="automation.chatId.value && snapshot.chat?.runtimePresent" class="setup-existing" role="status">
            <ArchiveIcon name="info" /><strong>{{ t('reuseLlama') }}</strong>
            <small>{{ t('keepRuntime') }}</small>
          </div>
          <div v-else-if="automation.chatId.value" class="setup-runtime">
            <span :id="llamaRuntimeLabel" class="setup-field-label">{{ t('chatRuntime') }}</span>
            <div class="setup-runtime-segments setup-runtime-segments--2 studio-segments studio-segments--compact" role="group" :aria-labelledby="llamaRuntimeLabel">
              <AnimatedSelection />
              <button v-for="opt in llamaRuntimeOptions" :key="opt.value" type="button" :aria-pressed="automation.llamaEnvironment.value === opt.value" @click="automation.llamaEnvironment.value = opt.value">
                <span>{{ opt.label }}</span>
                <small>{{ opt.sub }}</small>
              </button>
            </div>
          </div>
        </div>
        <div class="setup-manifest">
          <div class="setup-manifest-heading"><h3>{{ t('downloads') }}</h3><strong>{{ formatBytes(automation.downloadBytes.value) }}</strong></div>
          <p v-if="!automation.hasSelection.value" class="setup-manifest-intro">{{ t('chooseDrawingChat') }}</p>
          <ul class="setup-packages">
            <li v-for="model in automation.plan.value" :key="model.id"><ArchiveIcon :name="packagePresent(model) ? 'success' : model.kind === 'runtime' ? 'gear' : model.kind === 'chat' ? 'chat' : 'model'" /><div><strong>{{ packageName(model) }}</strong><span>{{ packagePresent(model) ? t('verifyExisting') : formatBytes(model.preparation!.expectedBytes) }}</span></div><a :href="model.preparation!.licenseUrl" target="_blank" rel="noopener noreferrer" :aria-label="t('licenseNewWindow', { label: model.label })">{{ t('license') }}</a></li>
          </ul>
          <div v-if="automation.hasSelection.value && automation.workspaceFreeBytes.value != null && automation.workspaceFreeBytes.value > 0" class="setup-capacity">
            <meter
              class="setup-capacity-meter"
              :data-tone="!automation.spaceEnough.value ? 'danger' : capacityRatio > 0.75 ? 'warning' : 'ok'"
              min="0"
              :max="automation.workspaceFreeBytes.value"
              :value="Math.min(automation.estimatedRequiredBytes.value, automation.workspaceFreeBytes.value)"
              :aria-label="t('spaceDetails', { value: formatBytes(automation.estimatedRequiredBytes.value), value2: formatBytes(automation.workspaceFreeBytes.value) })"
            />
          </div>
          <div class="setup-manifest-note">
            <ArchiveIcon name="folder" />
            <span>
              <template v-if="automation.hasSelection.value">
                {{ t('spaceRequired', { value: formatBytes(automation.estimatedRequiredBytes.value) }) }}
                <template v-if="automation.workspaceFreeBytes.value != null"> {{ t('spaceFree', { value: formatBytes(automation.workspaceFreeBytes.value) }) }}</template>
                ·
              </template>
              {{ t('resumable') }}
            </span>
          </div>
        </div>
      </div>
      <div class="setup-submit">
        <p v-if="blocked" class="setup-submit-blocker" role="status">{{ t('operationRunning') }}</p>
        <div v-if="automation.serviceMustStop.value" class="setup-submit-blocker" role="status"><ArchiveIcon name="warning" /><span>{{ t('stopComfy') }}</span><RouterLink class="btn btn-ghost btn-sm" :to="{ query: $route.query, hash: '#control-service-comfy' }">{{ t('openService') }}</RouterLink><button class="btn btn-ghost btn-sm" type="button" @click="emit('refresh')">{{ t('stoppedRecheck') }}</button></div>
        <div v-if="workspaceBlocked || !statusConfirmed || automation.environmentRequired.value || !automation.hasSelection.value || !automation.spaceEnough.value" class="setup-submit-blocker" role="status"><ArchiveIcon name="info" /><span>{{ workspaceBlocked ? t('pickWorkspace') : !statusConfirmed ? t('checkingSetupStatus') : !automation.hasSelection.value ? t('selectFeature') : !automation.spaceEnough.value ? t('workspaceSpace') : t('selectDrawingRuntime') }}</span><button v-if="!statusConfirmed && !workspaceBlocked" class="btn btn-ghost btn-sm" type="button" @click="emit('refresh')">{{ t('recheck') }}</button></div>
        <label class="setup-review"><input v-model="automation.reviewed.value" type="checkbox" :disabled="!automation.hasSelection.value" /><span>{{ t('agreeDownload') }}<a v-if="automation.hasSelection.value" :href="automation.drawing.value ? selectedImage?.preparation?.licenseUrl : selectedChat?.preparation?.licenseUrl" target="_blank" rel="noopener noreferrer">{{ t('usageLicense') }}</a></span></label>
        <div class="setup-buttons"><button class="btn btn-primary" type="button" :disabled="!canRun" :aria-describedby="runBlockerHint ? runBlockerId : undefined" @click="requestRun"><ArchiveIcon name="download" />{{ automation.error.value ? t('resumeSetup') : t('downloadSetup') }}</button><button v-if="automation.canStartExisting.value" class="btn btn-ghost" type="button" :disabled="blocked || !statusConfirmed || workspaceBlocked" @click="automation.startExisting">{{ t('useExisting') }}</button></div>
        <p v-if="runBlockerHint" :id="runBlockerId" class="setup-submit-hint" role="status">{{ runBlockerHint }}</p>
      </div>
    </template>
    <SystemDriveDownloadModal
      v-if="canChooseWorkspace"
      v-model:open="systemDriveDialogOpen"
      :workspace-path="snapshot.workspace.path"
      @switch-workspace="emit('workspace')"
      @continue="confirmSystemDriveRun"
    />
  </div>
</template>

<script setup lang="ts">
import { localSetupAutomationText as t } from '@/i18n/localSetupAutomation'
import { computed, nextTick, ref, toRef, useId, watch } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import type { LocalSetupResponse, LocalSetupDownloadResult, LocalSetupModel } from '../../types/local-setup'
import StudioSelect from './ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import SetupTransferProgress from '@/components/control/SetupTransferProgress.vue'
import SystemDriveDownloadModal from '@/components/control/SystemDriveDownloadModal.vue'
import AnimatedSelection from './visual/AnimatedSelection.vue'
import ArchiveIcon from './visual/ArchiveIcon.vue'
import { useLocalSetupAutomation } from '../composables/control/useLocalSetupAutomation'
import {
  firstDrawingRoute, formatSetupBytes as formatBytes, isDefaultSystemAiWorkspace, modelPreparationState,
} from '@/utils/localSetupPreparation'
const props = defineProps<{ snapshot: LocalSetupResponse; focusMode?: 'chat' | 'comfy'; workspaceBlocked: boolean; blocked: boolean; settingsRevision: number; statusConfirmed: boolean; canRestart: boolean; canChooseWorkspace: boolean; restarting: boolean }>()
const emit = defineEmits<{ refresh: []; configured: []; 'download-result': [result: LocalSetupDownloadResult]; 'model-selected': [modelId: string]; phase: [value: 'selection' | 'preparing' | 'ready']; restart: []; workspace: [] }>()
const automation = useLocalSetupAutomation(toRef(props, 'snapshot'), computed(() => props.blocked || props.workspaceBlocked), result => emit('download-result', result), () => emit('refresh'), toRef(props, 'statusConfirmed'), () => emit('configured'))
const route = useRoute()
watch(() => props.settingsRevision, () => {
  if (!automation.busy.value) { automation.completed.value = false; automation.engineRestartRequired.value = false }
})
watch(() => props.focusMode, mode => {
  if (mode === 'chat' && !automation.busy.value) automation.enterChatSetup()
}, { immediate: true })
watch(() => route.fullPath, async () => {
  if (route.path !== '/control' || route.hash !== '#setup-chat-options') return
  automation.enterChatSetup()
  await nextTick()
  const target = document.getElementById('setup-chat-options')
  if (target?.getClientRects().length) target.scrollIntoView({ block: 'start', behavior: 'instant' })
}, { immediate: true })
const errorEl = ref<HTMLElement | null>(null)
const automationRoot = ref<HTMLElement | null>(null)
watch(automation.error, async value => {
  const origin = document.activeElement
  if (!value || !(origin instanceof HTMLElement) || !automationRoot.value?.contains(origin)) return
  await nextTick()
  if (automation.error.value === value && errorEl.value?.isConnected && (document.activeElement === document.body
    || document.activeElement === origin && !origin.getClientRects().length)) errorEl.value.focus({ preventScroll: true })
})
watch(automation.modelId, model => emit('model-selected', model), { immediate: true })
watch([automation.busy, automation.completed], () => emit('phase', automation.busy.value ? 'preparing' : automation.completed.value ? 'ready' : 'selection'), { immediate: true })
const recommendationMarker = '\u63a8\u8350' // i18n-ignore: backend label substring marker check, not rendered UI text
const imageOptions = computed(() => automation.imageModels.value.toSorted((a, b) => Number(b.id === props.snapshot.recommendedModel) - Number(a.id === props.snapshot.recommendedModel))
  .map(model => ({ value: model.id, label: model.id === props.snapshot.recommendedModel && !model.label.includes(recommendationMarker) ? t('recommendedModel', { label: model.label }) : model.label })))
const selectedImage = computed(() => automation.imageModels.value.find(model => model.id === automation.modelId.value))
const selectedChat = computed(() => automation.chatModels.value.find(model => model.id === automation.chatId.value))
const chatOptions = computed(() => automation.chatModels.value.map(model => ({ value: model.id, label: model.label + ' · ' + formatBytes(model.preparation!.expectedBytes) })))
const chatEnabled = computed({ get: () => !!automation.chatId.value, set: (enabled: boolean) => { automation.chatId.value = enabled ? automation.recommendation.value.modelId || automation.chatModels.value[0]?.id || '' : '' } })
const comfyRuntimeLabel = useId()
const llamaRuntimeLabel = useId()
const comfyRuntimeOptions = computed(() => [
  { value: 'comfy-nvidia', label: 'NVIDIA', sub: 'CUDA 13.0' },
  { value: 'comfy-cu126', label: t('olderNvidia'), sub: 'CUDA 12.6' },
  { value: 'comfy-amd', label: 'AMD', sub: t('experimental') },
] as const)
const llamaRuntimeOptions = computed(() => [
  { value: 'llama-cuda', label: 'NVIDIA CUDA', sub: t('defaultValue') },
  { value: 'llama-vulkan', label: 'Vulkan', sub: t('advanced') },
] as const)
const capacityRatio = computed(() => {
  const free = automation.workspaceFreeBytes.value ?? 0
  return free > 0 ? automation.estimatedRequiredBytes.value / free : 1
})
const canRun = computed(() => !props.blocked && props.statusConfirmed && !props.workspaceBlocked && !automation.environmentRequired.value && !automation.serviceMustStop.value && automation.spaceEnough.value && automation.reviewed.value && automation.hasSelection.value)
const systemDriveDialogOpen = ref(false)
const systemDriveConfirmedPath = ref('')
function requestRun() {
  const path = props.snapshot.workspace.path
  if (props.canChooseWorkspace && automation.downloadBytes.value > 0 && isDefaultSystemAiWorkspace(path) && systemDriveConfirmedPath.value !== path) {
    systemDriveDialogOpen.value = true
    return
  }
  void automation.run()
}
function confirmSystemDriveRun() {
  systemDriveConfirmedPath.value = props.snapshot.workspace.path
  void automation.run()
}
const runBlockerId = useId()
const runBlockerHint = computed(() => {
  if (canRun.value) return ''
  if (props.blocked) return t('waitForSetup')
  if (props.workspaceBlocked) return t('validWorkspace')
  if (!props.statusConfirmed) return t('checkingStatus')
  if (!automation.hasSelection.value) return t('chooseFeature')
  if (!automation.spaceEnough.value) return t('freeSpaceHint')
  if (automation.environmentRequired.value) return t('chooseCompatible')
  if (automation.serviceMustStop.value) return t('stopComfyHint')
  if (!automation.reviewed.value) return t('licenseHint')
  return ''
})
const progressSteps = computed(() => [{ id: 'environment', label: t('installRuntime') }, { id: 'models', label: t('downloadModels') }, { id: 'service', label: automation.drawing.value ? t('startService') : t('startChat') }, { id: 'validation', label: t('settings') }])
const stageIndex = computed(() => progressSteps.value.findIndex(item => item.id === automation.stage.value))
const downloadHeading = useId()
const downloadTotalLabel = useId()
const downloadRows = automation.download.rows
const downloadedFiles = computed(() => downloadRows.value.filter(row => row.phase === 'ready').length)
function formatRemainingTime(seconds: number) {
  if (seconds <= 0) return ''
  if (seconds < 60) return t('seconds', { value: Math.ceil(seconds) })
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) return t('durationMinutes', { minutes })
  return t('durationHours', { value: Math.floor(minutes / 60), value2: minutes % 60 })
}
const batchProgress = computed(() => {
  let total = 0
  let received = 0
  let speed = 0
  for (const row of downloadRows.value) {
    total += row.expectedBytes
    if (row.phase === 'verifying' || row.phase === 'ready') received += row.expectedBytes
    else if (row.phase !== 'checking') received += row.bytesRead
    if (row.phase === 'downloading') speed += row.bytesPerSecond || 0
  }
  const seconds = speed > 0 ? (total - received) / speed : 0
  return { total, received, speed, eta: formatRemainingTime(seconds), percent: Math.floor(received / (total || 1) * 100) }
})
const cancelLabel = computed(() => ({
  idle: downloadRows.value.length ? t('stopDownload') : t('cancel'),
  pending: t('cancelPending'), accepted: t('waitingStep'), failed: t('retryCancellation'),
})[automation.cancelState.value])
const downloadPhases = computed(() => ({
  queued: t('queued'), checking: t('checkExisting'), connecting: t('connect'), downloading: t('downloading'),
  retrying: t('retry'), verifying: t('verifyHash'), ready: t('ready'), failed: t('preparationFailed'),
}))
const packagePresent = (model: LocalSetupModel) => modelPreparationState(model) === 'bytes-match'
function packageName(model: LocalSetupModel) { return model.id === 'qwen-encoder' ? t('textEncoder') : model.id === 'qwen-vae' ? t('imageDecoder') : model.id.startsWith('runtime-comfy') ? t('comfyRuntime') : model.id === 'runtime-kjnodes' ? t('requiredNodes') : model.id === 'runtime-anima-teacache' ? t('accelerationNodes') : model.label }
</script>

<style scoped>
.setup-automation { display:grid; gap:var(--s-4); }
.setup-automation h3, .setup-automation p { margin:0; }
.setup-choice-grid { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:var(--s-5); align-items:start; }
.setup-choices { display:grid; gap:var(--s-3); }
.setup-quick-chat-bar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); padding:var(--s-2) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-surface); font-size:var(--fs-label-sm); color:var(--text-secondary); }
.setup-driver-note { color:var(--warning-text); line-height:var(--lh-body); }
.setup-submit-hint { flex-basis:100%; font-size:var(--fs-label-sm); color:var(--text-secondary); line-height:var(--lh-body); }
.setup-choice { border:1px solid var(--border-strong); border-radius:var(--r-lg); background:var(--bg-deep); overflow:hidden; }
.setup-choice-toggle { display:flex; align-items:center; gap:var(--s-3); padding:var(--s-4); cursor:pointer; min-height:48px; }
.setup-choice[data-selected="true"] .setup-choice-toggle { background:var(--bg-elevated); }
.setup-choice-toggle > .archive-icon { width:22px; height:22px; color:var(--accent); }
.setup-choice-toggle strong { flex:1; }
.setup-optional, .setup-choice-body small { color:var(--text-secondary); font-size:var(--fs-label-sm); }
.setup-choice-body { display:grid; gap:var(--s-3); padding:var(--s-4); }
.setup-field-label { font-size:var(--fs-label-sm); font-weight:500; }
.setup-choice { scroll-margin-top:100px; }
.setup-addon { display:flex; align-items:flex-start; gap:var(--s-2); border-top:1px solid var(--border-soft); padding-top:var(--s-3); cursor:pointer; }
.setup-addon span { display:grid; gap:var(--s-1); }
.setup-addon strong { font-size:var(--fs-label); font-weight:500; }
.setup-runtime { display:grid; gap:var(--s-2); font-size:var(--fs-label-sm); }
.setup-runtime .setup-runtime-segments.studio-segments[role] { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); width:100%; }
.setup-runtime .setup-runtime-segments--2.studio-segments[role] { grid-template-columns:repeat(2,minmax(0,1fr)); }
.setup-runtime-segments button { display:grid; justify-items:center; align-content:center; gap:1px; padding:var(--s-1) var(--s-2); }
.setup-runtime-segments button small { color:var(--text-muted); font-size:var(--fs-label-xs); font-weight:400; line-height:var(--lh-tight); }
.setup-runtime-segments button[aria-pressed='true'] small { color:var(--text-secondary); }
.setup-runtime > small { color:var(--text-secondary); line-height:var(--lh-body); }
.setup-runtime > details { border-top:1px solid var(--border-soft); padding-top:var(--s-2); }
.setup-capacity { margin-block-start:var(--s-3); }
.setup-capacity-meter { display:block; inline-size:100%; block-size:6px; appearance:none; border:0 solid; border-radius:var(--r-pill); overflow:clip; background:var(--bg-surface); --meter-fill:var(--accent); }
.setup-capacity-meter[data-tone='warning'] { --meter-fill:var(--warning-text); }
.setup-capacity-meter[data-tone='danger'] { --meter-fill:var(--danger-text); }
.setup-capacity-meter::-webkit-meter-bar { background:transparent; border:0; }
.setup-capacity-meter::-webkit-meter-optimum-value { background:var(--meter-fill); border-radius:var(--r-pill); }
.setup-capacity-meter::-moz-meter-bar { background:var(--meter-fill); border-radius:var(--r-pill); }
.setup-manifest { border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-deep); padding:var(--s-4); }
.setup-downloads { min-width:0; padding:var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-elevated); }
.setup-downloads .setup-manifest-heading > span { color:var(--text-secondary); font-size:var(--fs-label-sm); font-variant-numeric:tabular-nums; }
.setup-transfer-total { display:grid; gap:var(--s-2); margin-block-start:var(--s-3); padding:var(--s-3); border-radius:var(--r-md); background:var(--bg-surface); }
.setup-transfer-total strong { font-variant-numeric:tabular-nums; }
.setup-transfer-list { display:grid; gap:var(--s-3); list-style:none; margin:var(--s-3) 0 0; padding:0; }
.setup-transfer-list li { display:grid; gap:var(--s-2); min-width:0; padding-block-end:var(--s-3); border-block-end:1px solid var(--border-soft); }
.setup-transfer-list li:last-child { padding-block-end:0; border-block-end:0; }
.setup-transfer-total progress, .setup-transfer-list progress { inline-size:100%; }
.setup-transfer-file, .setup-transfer-metrics { display:flex; flex-wrap:wrap; align-items:baseline; justify-content:space-between; gap:var(--s-1) var(--s-3); }
.setup-transfer-file strong { overflow-wrap:anywhere; }
.setup-transfer-file span, .setup-transfer-metrics, .setup-transfer-detail { color:var(--text-secondary); font-size:var(--fs-label-sm); font-variant-numeric:tabular-nums; }
.setup-transfer-detail { overflow-wrap:anywhere; }
.setup-manifest-heading { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--s-2); padding-bottom:var(--s-3); border-bottom:1px solid var(--border-soft); }
.setup-manifest-heading h3 { font-size:var(--fs-label); }
.setup-manifest-heading > strong { color:var(--accent); font-size:var(--fs-title-xs); font-variant-numeric:tabular-nums; min-inline-size:8ch; text-align:end; }
.setup-automation .setup-manifest-intro { margin-top:var(--s-3); color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:var(--lh-body); }
.setup-packages { display:grid; gap:var(--s-3); list-style:none; padding:var(--s-4) 0; margin:0; }
.setup-packages li { display:flex; align-items:center; gap:var(--s-3); min-width:0; }
.setup-packages .archive-icon { color:var(--text-secondary); width:20px; height:20px; }
.setup-packages li > div { display:grid; gap:var(--s-1); flex:1; min-width:0; }
.setup-packages strong { font-size:var(--fs-label-sm); font-weight:500; }
.setup-packages span, .setup-packages a { font-size:var(--fs-label-xs); color:var(--text-secondary); }
.setup-packages a { text-underline-offset:3px; flex-shrink:0; }
.setup-manifest-note { display:flex; align-items:center; gap:var(--s-2); padding-top:var(--s-3); border-top:1px solid var(--border-soft); color:var(--text-secondary); font-size:var(--fs-label-sm); }
.setup-buttons { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); }
.setup-buttons .btn { flex-shrink:0; min-height:44px; }
.setup-submit { position:sticky; bottom:var(--s-3); z-index:2; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-3); padding:var(--s-3) var(--s-4); border:1px solid var(--border-strong); border-radius:var(--r-lg); background:var(--bg-surface); box-shadow:var(--shadow-lg); }
.setup-submit-blocker { display:flex; align-items:center; gap:var(--s-2); flex-basis:100%; font-size:var(--fs-label-sm); }
.setup-submit-blocker > span { flex:1; }
.setup-review { display:flex; align-items:flex-start; gap:var(--s-2); font-size:var(--fs-label-sm); color:var(--text-secondary); line-height:var(--lh-body); }
.setup-review a { color:var(--text-primary); text-underline-offset:3px; }
.setup-automation input[type="checkbox"] { width:18px; height:18px; flex-shrink:0; accent-color:var(--accent); cursor:pointer; }
.setup-blocker, .setup-existing { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); font-size:var(--fs-label-sm); }
.setup-blocker > span { flex:1; }
.setup-existing small, .setup-existing .setup-buttons { flex-basis:100%; }
.setup-existing small { color:var(--text-secondary); line-height:var(--lh-body); }
.setup-note { color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:var(--lh-body); }
.setup-error { padding:var(--s-3); border:1px solid var(--danger-text); border-radius:var(--r-md); color:var(--danger-text); overflow-wrap:anywhere; line-height:var(--lh-body); }
.setup-pipeline { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:var(--s-2); margin:0; padding:0; list-style:none; }
.setup-pipeline li { display:grid; justify-items:center; gap:var(--s-2); padding:var(--s-3); color:var(--text-secondary); font-size:var(--fs-label-sm); }
.setup-pipeline li > span { display:grid; place-items:center; width:32px; height:32px; border:1px solid var(--border-strong); border-radius:var(--r-pill); }
.setup-pipeline li[data-current="true"] { color:var(--accent); background:var(--accent-soft); border-radius:var(--r-md); }
.setup-pipeline li[data-done="true"] { color:var(--success-text); }
.setup-finished { display:grid; justify-items:center; gap:var(--s-4); padding:var(--s-5); text-align:center; background:var(--bg-deep); border-radius:var(--r-lg); }
.setup-finished-mark { display:grid; place-items:center; width:64px; height:64px; border:1px solid var(--success-text); border-radius:var(--r-pill); color:var(--success-text); }
.setup-finished-mark .archive-icon { width:32px; height:32px; --icon-stroke:var(--icon-stroke-lg); }
.setup-finished-items { display:grid; gap:var(--s-2); color:var(--text-secondary); font-size:var(--fs-label); }
.setup-finished-items span { display:flex; align-items:center; justify-content:center; gap:var(--s-2); }
.setup-finished small { color:var(--text-secondary); }
.setup-automation button:disabled { color:var(--text-disabled); opacity:1; cursor:not-allowed; }
.setup-automation :is(button,input,a,summary):focus-visible { outline:none; box-shadow:var(--focus-shadow); }
@container(max-width:720px) { .setup-choice-grid { grid-template-columns:minmax(0,1fr); } }
</style>
