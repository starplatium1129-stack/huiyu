<template>
  <!-- 桌面常驻侧栏；窄窗口独立吸附于整个编辑区，保留尺寸、生成与停止。 -->
  <div ref="generationBar" class="gen-bar" data-fluid-glass="regular" data-liquid-only v-glass-optics :data-docked="docked || undefined" role="group" :aria-label="t('creationAction')">
    <div v-if="showSize" class="gen-bar-size">
      <GenerationSizePicker compact v-bind="{ engine, size, animaSizes, customSize }" :busy="busy && !cancelling" @update:size="$emit('update:size', $event)" />
    </div>
    <div class="gen-bar-actions">
      <StudioTooltip :anchor="actionDisabled" :content="actionTooltip">
        <button
          :data-testid="engine === 'sd' ? 'sd-generate' : 'anima-generate'"
          class="btn generation-action"
          :data-state="status"
          type="button"
          :aria-label="actionLabel"
          :aria-disabled="cancellationPending || undefined"
          :aria-busy="cancellationPending || undefined"
          :disabled="actionDisabled"
          @click="activate"
          @keydown="ignoreHeldActivation"
        >
          <span class="generation-action-icon" aria-hidden="true" :class="{ 'is-completing': completing }"
            @animationend.self="completing = false" @animationcancel.self="completing = false">
            <Transition name="gen-icon">
              <ArchiveIcon :key="action.icon" :name="action.icon" class="generation-icon-glyph" />
            </Transition>
            <Transition name="gen-spinner">
              <span v-if="cancellationPending" class="generation-stop-spinner" />
            </Transition>
          </span>
          <span class="generation-action-caption" data-press-content aria-hidden="true">
            <Transition :name="captionTransition">
              <span :key="action.text" class="generation-action-label">{{ action.text }}</span>
            </Transition>
          </span>
          <Transition name="gen-percent">
            <strong v-if="showProgress && progressValue !== null" class="generation-percent" aria-hidden="true"><StudioRollingNumber :value="progressValue" suffix="%" decorative /></strong>
          </Transition>
          <span class="generation-track" :data-visible="showProgress || undefined" aria-hidden="true">
            <span v-if="showProgress && progressValue === null" class="generation-track-sweep" />
            <span v-else-if="showProgress" class="generation-track-fill" :style="{ '--generation-progress': (progressValue ?? 0) / 100 }" />
          </span>
        </button>
      </StudioTooltip>
    </div>
    <div class="gen-bar-meta">
      <div class="gen-bar-status">
        <Transition name="gen-status" mode="out-in">
          <span :key="status" role="status"><ArchiveIcon :name="statusIcon" />{{ statusSummary }}</span>
        </Transition>
        <button v-if="cancelling" class="btn btn-quiet gen-bar-recovery" type="button" @click="openGenerationTasks">{{ t('showTasks') }}</button>
        <button v-else-if="presentation.needsReview && !presentation.resultRead" class="btn btn-quiet gen-bar-recovery" type="button" @click="$emit('cancel')">{{ t('cancelOriginal') }}</button>
        <RouterLink v-if="!checkingModel && !online && !busy" class="gen-bar-recovery" :to="{ path: '/control', query: { engine: engine === 'moss' || engine === 'qwen' ? 'native' : engine, model: setupModel } }">{{ setupModel ? t('prepareModel') : t('checkDrawing') }}</RouterLink>
        <RouterLink v-else-if="missingCharacter && !busy" class="gen-bar-recovery" :to="{ path: '/control', hash: '#control-image-resources' }">{{ t('prepareCharacter') }}</RouterLink>
      </div>
      <small v-if="!showSize">{{ size.replace('x', ' × ') }}</small>
    </div>
    <span v-if="online && blockedReason && !busy" class="gen-bar-blocked" role="status">{{ blockedReason }}</span>
    <progress v-if="showProgress" class="sr-only" :value="progressValue ?? undefined" max="100" :aria-label="t('drawingProgress')" />
  </div>
</template>

<script setup lang="ts">
import { drawingText as t } from '@/i18n/drawing'
import { computed, onActivated, onDeactivated, ref, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { suppressAccidentalStop } from '@/utils/drawingFeedback'
import { prefersReducedMotion } from '@/utils/motionPreference'
import type { AnimaSizeLimits } from '@/types/anima'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioRollingNumber from '@/components/ui/StudioRollingNumber.vue'
import GenerationSizePicker from './GenerationSizePicker.vue'
import { RouterLink } from 'vue-router'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'
import { openGenerationTasks, type GenerationPresentation } from '@/composables/prompt/promptPanelBindings'
// 主行动同步加载；组件统一管理停靠与独立两种内部布局。
import '@/assets/css/director/components/GenerationActionBar.css'

const props = defineProps<{
  engine: string
  busy: boolean
  presentation: GenerationPresentation
  online: boolean
  checkingModel?: boolean
  connected?: boolean
  provider?: 'native' | 'comfy'
  readinessText?: string
  setupModel?: string
  size: string
  animaSizes: string[]
  customSize?: AnimaSizeLimits
  showSize: boolean
  docked: boolean
  hasResult: boolean
  error?: string
  stopped?: boolean
  /**
   * 提交前校验的原因（2026-08-30 UX 审计 P1）。非空即禁用生成按钮，并把原因
   * 常驻在按钮旁。
   *
   * 之所以用「原因字符串」而不是布尔量：禁用一个按钮却不说是为什么，用户只会
   * 以为软件坏了。宿主算原因、本组件只负责展示，校验规则因此只有一处。
   */
  blockedReason?: string
}>()

const actions = {
  idle: { key: 'generate', icon: 'spark' },
  preparing: { key: 'cancelPreparation', icon: 'stop' },
  drawing: { key: 'stopGeneration', icon: 'stop' },
  cancelling: { key: 'stopping', icon: 'stop' },
  'retry-stop': { key: 'retryStop', icon: 'refresh' },
  stopped: { key: 'generate', icon: 'spark' },
  success: { key: 'continueGeneration', icon: 'success' },
  error: { key: 'retryGenerate', icon: 'refresh' },
  review: { key: 'recheckRequest', icon: 'info' },
  reading: { key: 'readResult', icon: 'image' },
  'retry-result': { key: 'retryResult', icon: 'refresh' },
} as const
const cancelling = computed(() => props.presentation.phase === 'cancelling')
const cancellationPending = computed(() => cancelling.value && !props.presentation.canRetryCancellation)
const status = computed<keyof typeof actions>(() => {
  if (cancelling.value) return cancellationPending.value ? 'cancelling' : 'retry-stop'
  if (props.presentation.resultRead === 'reading') return 'reading'
  if (props.presentation.resultRead === 'retry') return 'retry-result'
  if (props.presentation.needsReview) return 'review'
  if (props.busy) return props.presentation.phase === 'preparing' ? 'preparing' : 'drawing'
  if (props.stopped || props.presentation.phase === 'cancelled') return 'stopped'
  if (props.error) return 'error'
  return props.presentation.completed && props.hasResult ? 'success' : 'idle'
})
const action = computed(() => ({ icon: actions[status.value].icon, text: t(actions[status.value].key) }))
const actionLabel = computed(() => status.value === 'success' ? t('continueImage') : action.value.text)
const actionDisabled = computed(() => status.value === 'reading' || !props.busy && !cancelling.value && !props.presentation.needsReview && (!props.online || !!props.blockedReason))
const missingCharacter = computed(() => props.blockedReason?.startsWith('缺少角色 LoRA'))
const statusSummary = computed(() => cancelling.value ? props.presentation.message || t('waitStop')
  : (status.value === 'reading' || status.value === 'retry-result' || status.value === 'review') ? props.presentation.message || t('reviewTask')
  : props.busy ? props.presentation.message || t('inProgress') : status.value === 'stopped' ? props.presentation.message || t('stopped')
  : props.checkingModel ? t('checkingModel')
  : !props.online ? props.provider === 'native' ? t('checkNative') : t('serviceDisconnected')
  : props.error ? t('failedDraw') : status.value === 'success' ? t('completedDraw')
  : props.blockedReason ? t('needsSettings') : props.connected === false ? t('startupOnGenerate') : t('ready'))
const statusIcon = computed(() => {
  if (status.value === 'retry-stop' || status.value === 'retry-result' || status.value === 'review') return 'warning'
  if (cancelling.value || status.value === 'stopped') return 'stop'
  if (props.busy) return 'spark'
  return props.error || !props.online || props.blockedReason ? 'warning' : 'success'
})
const actionTooltip = computed(() => {
  if (cancelling.value) return props.presentation.message || action.value.text
  if (status.value === 'reading' || status.value === 'retry-result') return props.presentation.message
  if (status.value === 'review') return t('inspectExisting')
  if (props.busy) return ''
  if (!props.online) return props.readinessText || t('checkSetupPending')
  return props.blockedReason || (props.connected === false ? props.readinessText : '') || t('generateScene')
})
const showProgress = computed(() => status.value === 'preparing' || status.value === 'drawing')
const progressValue = computed(() => props.presentation.progress === null ? null : Math.round(props.presentation.progress * 100))
let lastGenerate = -Infinity
function ignoreHeldActivation(event: KeyboardEvent) {
  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
}
function activate(event: MouseEvent) {
  if (cancellationPending.value) return
  if (status.value === 'reading') return
  if (status.value === 'review' || status.value === 'retry-result') props.presentation.review()
  else if (cancelling.value || props.busy) {
    if (!cancelling.value && suppressAccidentalStop(event.detail, event.timeStamp - lastGenerate)) return
    emit('cancel')
  } else {
    lastGenerate = event.timeStamp
    emit('generate')
  }
}

const emit = defineEmits<{
  'update:size': [value: string]
  resize: [height: number]
  generate: []
  cancel: []
}>()
// Wrapped status/recovery text changes the sticky space too. Pause the observer
// with the retained workspace; scrolling itself never updates reactive layout.
const generationBar = ref<HTMLElement | null>(null)
const sizeActive = ref(true)
const completing = ref(false)
const captionTransition = ref<'gen-caption-up' | 'gen-caption-down'>('gen-caption-up')
const ACTIVE_STATUSES = new Set<keyof typeof actions>(['preparing', 'drawing', 'cancelling', 'retry-stop', 'reading'])
// Only a live completion gets the checkmark motion. Restoring an existing
// result or reactivating a cached workspace must not announce it again.
watch(status, (next, previous) => {
  const enteringActive = ACTIVE_STATUSES.has(next) && !ACTIVE_STATUSES.has(previous)
  const returningToRest = !ACTIVE_STATUSES.has(next) && ACTIVE_STATUSES.has(previous)
  if (enteringActive) captionTransition.value = 'gen-caption-up'
  else if (returningToRest) captionTransition.value = 'gen-caption-down'
  else captionTransition.value = 'gen-caption-up'
  completing.value = next === 'success' && (previous === 'drawing' || previous === 'reading' || previous === 'preparing')
    && sizeActive.value && !document.hidden && !prefersReducedMotion()
}, { flush: 'sync' })
useResizeObserver(() => sizeActive.value ? generationBar.value : null, ([entry]) => {
  if (entry && sizeActive.value) emit('resize', entry.borderBoxSize[0].blockSize)
}, { box: 'border-box' })
onActivated(() => { sizeActive.value = true })
onDeactivated(() => { sizeActive.value = false; completing.value = false })
</script>
