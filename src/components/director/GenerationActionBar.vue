<template>
  <!-- 桌面常驻侧栏；窄窗口独立吸附于整个编辑区，保留尺寸、生成与停止。 -->
  <div ref="generationBar" class="gen-bar" data-fluid-glass="regular" data-liquid-only v-glass-optics :data-docked="docked || undefined" role="group" aria-label="出图尺寸与生成">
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
            <ArchiveIcon :name="action.icon" />
            <span v-if="cancellationPending" class="generation-stop-spinner" />
          </span>
          <span class="generation-action-caption" data-press-content aria-hidden="true">
            <span>{{ action.text }}</span>
          </span>
          <strong v-if="showProgress && progressValue !== null" class="generation-percent" aria-hidden="true">{{ progressValue }}%</strong>
          <span class="generation-track" :data-visible="showProgress || undefined" aria-hidden="true">
            <span v-if="showProgress && progressValue === null" class="generation-track-sweep" />
            <span v-else-if="showProgress" class="generation-track-fill" :style="{ '--generation-progress': (progressValue ?? 0) / 100 }" />
          </span>
        </button>
      </StudioTooltip>
    </div>
    <div class="gen-bar-meta">
      <div class="gen-bar-status">
        <span role="status"><ArchiveIcon :name="statusIcon" />{{ statusSummary }}</span>
        <button v-if="cancelling" class="btn btn-quiet gen-bar-recovery" type="button" @click="openGenerationTasks">查看任务</button>
        <button v-else-if="presentation.needsReview && !presentation.resultRead" class="btn btn-quiet gen-bar-recovery" type="button" @click="$emit('cancel')">取消原请求</button>
        <RouterLink v-if="!checkingModel && !online && !busy" class="gen-bar-recovery" :to="{ path: '/control', query: { engine: engine === 'moss' || engine === 'qwen' ? 'native' : engine, model: setupModel } }">{{ setupModel ? '准备所选模型' : '检查绘图配置' }}</RouterLink>
        <RouterLink v-else-if="missingCharacter && !busy" class="gen-bar-recovery" :to="{ path: '/control', hash: '#control-image-resources' }">准备角色包</RouterLink>
      </div>
      <small v-if="!showSize">{{ size.replace('x', ' × ') }}</small>
    </div>
    <span v-if="online && blockedReason && !busy" class="gen-bar-blocked" role="status">{{ blockedReason }}</span>
    <progress v-if="showProgress" class="sr-only" :value="progressValue ?? undefined" max="100" aria-label="当前绘制进度" />
  </div>
</template>

<script setup lang="ts">
import { computed, onActivated, onDeactivated, ref, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { suppressAccidentalStop } from '@/utils/drawingFeedback'
import { prefersReducedMotion } from '@/utils/motionPreference'
import type { AnimaSizeLimits } from '@/types/anima'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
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
  idle: { text: '生成图片', icon: 'spark' },
  preparing: { text: '取消准备', icon: 'stop' },
  drawing: { text: '停止生成', icon: 'stop' },
  cancelling: { text: '正在停止…', icon: 'stop' },
  'retry-stop': { text: '重试停止', icon: 'refresh' },
  stopped: { text: '生成图片', icon: 'spark' },
  success: { text: '继续生成', icon: 'success' },
  error: { text: '重试生成', icon: 'refresh' },
  review: { text: '重新查询', icon: 'info' },
  reading: { text: '读取成片…', icon: 'image' },
  'retry-result': { text: '重新读取成片', icon: 'refresh' },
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
const action = computed(() => actions[status.value])
const actionLabel = computed(() => status.value === 'success' ? '继续生成图片' : action.value.text)
const actionDisabled = computed(() => status.value === 'reading' || !props.busy && !cancelling.value && !props.presentation.needsReview && (!props.online || !!props.blockedReason))
const missingCharacter = computed(() => props.blockedReason?.startsWith('缺少角色 LoRA'))
const statusSummary = computed(() => cancelling.value ? props.presentation.message || '正在等待停止确认…'
  : (status.value === 'reading' || status.value === 'retry-result' || status.value === 'review') ? props.presentation.message || '任务状态待确认'
  : props.busy ? props.presentation.message || '正在绘制…' : status.value === 'stopped' ? props.presentation.message || '已停止生成'
  : props.checkingModel ? '正在检查绘图模型…'
  : !props.online ? props.provider === 'native' ? '原生配置待检查' : '服务未连接'
  : props.error ? '绘制未完成' : status.value === 'success' ? '绘制完成'
  : props.blockedReason ? '待补充设置' : props.connected === false ? '生成时启动服务' : '准备就绪')
const statusIcon = computed(() => {
  if (status.value === 'retry-stop' || status.value === 'retry-result' || status.value === 'review') return 'warning'
  if (cancelling.value || status.value === 'stopped') return 'stop'
  if (props.busy) return 'spark'
  return props.error || !props.online || props.blockedReason ? 'warning' : 'success'
})
const actionTooltip = computed(() => {
  if (cancelling.value) return props.presentation.message || action.value.text
  if (status.value === 'reading' || status.value === 'retry-result') return props.presentation.message
  if (status.value === 'review') return '核对现有任务与已保存结果'
  if (props.busy) return ''
  if (!props.online) return props.readinessText || '绘图配置待检查'
  return props.blockedReason || (props.connected === false ? props.readinessText : '') || '生成当前画面'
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
// Only a live completion gets the checkmark motion. Restoring an existing
// result or reactivating a cached workspace must not announce it again.
watch(status, (next, previous) => {
  completing.value = next === 'success' && (previous === 'drawing' || previous === 'reading' || previous === 'preparing')
    && sizeActive.value && !document.hidden && !prefersReducedMotion()
})
useResizeObserver(() => sizeActive.value ? generationBar.value : null, ([entry]) => {
  if (entry && sizeActive.value) emit('resize', entry.borderBoxSize[0].blockSize)
}, { box: 'border-box' })
onActivated(() => { sizeActive.value = true })
onDeactivated(() => { sizeActive.value = false; completing.value = false })
</script>
