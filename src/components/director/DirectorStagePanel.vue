<template>
  <!-- stage-slot：col-center 的画布槽位锚点（layout.css 以它固定中栏排序首位） -->
  <div class="stage-slot">
    <div class="canvas-heading">
      <div>
        <ArchiveIcon name="image" />
        <strong>{{ shownPreview ? t('samplePreview') : generation.needsReview ? t('checkTask') : activeDrawing ? t('sketching') : displayResultUrl ? t('result') : sceneTitle || t('canvasShort') }}</strong>
        <span v-if="sceneTitle && !displayResultUrl && !shownPreview && !stageStatus">{{ t('sceneReference') }}</span>
        <Transition name="stage-feedback">
          <p v-if="stageStatus" class="stage-generation-feedback" :data-stopping="stopping || undefined"
            :role="generationBusy ? undefined : 'status'" :aria-hidden="generationBusy || undefined">
            <ArchiveIcon :name="stopping ? 'stop' : generationBusy ? 'spark' : 'image'" />
            <span>{{ stageStatus }}</span>
          </p>
        </Transition>
      </div>
      <button v-if="sceneTitle || displayResultUrl" class="btn btn-quiet btn-sm" type="button" @click="$emit('exploreScenes')"><ArchiveIcon name="scene" />{{ t('changeScene') }}</button>
    </div>
    <Transition name="stage-beam">
      <BorderBeam v-if="showActivity && !showDraftingStage && texturesEnabled" class="canvas-generation-beam"
        :duration="8.8" :border-width="1.1" color-variant="dual" :glow="true" border-radius="var(--r-xl)" />
    </Transition>
    <div ref="canvasViewport" class="stage-viewport" data-route-arrive tabindex="-1" role="group" :aria-label="t('canvas')">
    <!-- 图片显现只由新生成结果驱动，画布与工具保持静止。 -->
    <Transition name="stage-swap">
      <section
        v-if="!displayResultUrl || generationBusy || showResultWait || failedResultUrl === displayResultUrl"
        class="stage-placeholder"
      :class="{
        'is-generating': holdingDraftingPlaceholder,
        'is-awaiting-result': showResultWait,
        'is-error': !activeDrawing && !generation.needsReview && (!!generationError || Boolean(displayResultUrl && failedResultUrl === displayResultUrl)),
        'is-paused': generationStopped,
      }"
      :aria-label="t('resultMonitor')"
    >
      <CornerFrame v-if="!holdingDraftingPlaceholder" variant="editorial" />
      <div class="stage-message">
        <div class="stage-content" :class="{ 'is-covered': coveringResult }">
        <template v-if="!holdingDraftingPlaceholder">
        <DirectorSceneReference :size="canvasSize" />
        <div v-if="displayResultUrl && failedResultUrl === displayResultUrl" class="stage-idle" role="alert">
          <div class="stage-placeholder-title">{{ t('resultLoadFailed') }}</div>
          <div class="stage-placeholder-copy">{{ t('resultStillSaved') }}</div>
          <div class="stage-quick-actions"><button class="btn btn-primary" type="button" @click="retryResultImage">{{ t('reloadResult') }}</button></div>
        </div>
        <div v-else-if="generation.needsReview" class="stage-idle" role="status">
          <div class="stage-placeholder-title">{{ generation.resultRead === 'retry' ? t('resultNotShown') : t('verifyTaskAndResult') }}</div>
          <div class="stage-placeholder-copy">{{ generation.message }}</div>
          <div class="stage-quick-actions">
            <button class="btn btn-primary" type="button" @click="generation.review">{{ generation.resultRead === 'retry' ? t('retryResult') : t('recheckOriginal') }}</button>
            <button v-if="hasStashedResult" class="btn btn-ghost" type="button" @click="$emit('restoreStashed')">{{ t('restorePrevious') }}</button>
          </div>
        </div>
        <div v-else-if="generationError" class="stage-idle" role="alert">
          <div class="stage-placeholder-title">{{ t('interrupted') }}</div>
          <div class="stage-quick-actions">
            <button class="btn btn-primary" type="button" @click="$emit('openRecovery')">{{ t('recoveryOptions') }}</button>
            <!-- F2：本次失败不毁掉上一张未入册成片——它还在暂存里，一键找回 -->
            <button v-if="hasStashedResult" class="btn btn-ghost" type="button" @click="$emit('restoreStashed')">
              {{ t('restorePrevious') }}
            </button>
          </div>
          <details class="stage-error-detail">
            <summary>{{ t('errorDetails') }}</summary>
            <p>{{ generationError }}</p>
          </details>
        </div>
        <div v-else-if="generationStopped" class="stage-idle">
          <div class="stage-placeholder-title">{{ t('stopped') }}</div>
          <div class="stage-quick-actions">
            <button class="btn btn-primary" type="button" @click="$emit('generate')">{{ t('regenerate') }}</button>
            <button v-if="hasStashedResult" class="btn btn-ghost" type="button" @click="$emit('restoreStashed')">
              {{ t('restorePrevious') }}
            </button>
          </div>
        </div>
        <div v-else class="stage-idle stage-idle-guide">
          <AtelierEmptyArt :variant="themeStyle === 'terraria' ? 'auto' : 'illustration'" :character="emptyCharacterId" class="atelier-canvas-illustration" />
          <div class="stage-idle-copy-slot">
            <Transition name="stage-copy-swap">
              <div :key="`${emptyStageTitle}:${emptyStageQuote}`" class="stage-idle-copy-frame">
                <div class="stage-placeholder-title">{{ emptyStageTitle }}</div>
                <p class="stage-character-quote">{{ t('quoteWrap', { text: emptyStageQuote }) }}</p>
              </div>
            </Transition>
          </div>
          <div class="stage-placeholder-copy">
            {{ t('chooseOrDescribe') }}
          </div>
          <div class="stage-quick-actions">
            <button class="btn btn-primary studio-press-ripple" type="button" @click.capture="pressRipple" @click="$emit('exploreScenes')"><ArchiveIcon name="scene" /><span class="studio-control-label">{{ t('chooseScene') }}</span></button>
            <button class="btn btn-quiet" type="button" @click="$emit('editDescription')"><ArchiveIcon name="spark" /><span class="studio-control-label">{{ t('writeDescription') }}</span></button>
          </div>
        </div>
        </template>
        </div>
      </div>
    </section>
    </Transition>

    <Transition
      name="stage-preview-reveal"
      :css="!skipPreviewLeaveTransition"
      @after-leave="onPreviewAfterLeave"
      @leave-cancelled="onPreviewAfterLeave"
    >
      <SamplerPreviewCanvas
        v-if="showDraftingStage"
        ref="samplerPreviewRef"
        :src="shownPreview"
        :aspect="previewAspect"
        :progress="stageProgress"
        :waiting="waitingForResult"
        :status="stageStatus"
        :animate="texturesEnabled"
        :theme-key="emptyCharacterId"
      />
    </Transition>

    <!-- Result image -->
    <div v-if="displayResultUrl" class="result-image-wrap archive-canvas" :class="{ 'is-error': failedResultUrl === displayResultUrl }">
      <div class="result-artwork" :style="{ '--result-aspect': resultAspect }" :class="{ 'can-tilt': restingResult }"
        @pointerenter="tilt.enter" @pointermove="tilt.move" @pointerleave="tilt.reset" @pointercancel="tilt.reset">
        <ImageCompareSlider
          v-if="inpaintCompareActive && inpaintOriginalUrl"
          :before-src="inpaintOriginalUrl"
          :after-src="displayResultUrl"
          :before-label="t('beforeInpaint')"
          :after-label="t('afterInpaint')"
        />
        <div v-else ref="artPlane" class="result-art-plane">
        <img
          :key="`${displayResultUrl}:${imageRetry}`"
          ref="resultImage"
          class="cg-image-target result-image"
          :class="{ 'is-decoding': loadedResultUrl !== displayResultUrl, 'is-arriving': resultArriving }"
          :src="resolveRuntimeUrl(displayResultUrl)"
          :crossorigin="runtimeResourceCors()"
          decoding="async"
          :alt="t('currentGeneratedImage')"
          @load="decodeResult"
          @error="onResultImageError"
          @animationend.self="resultArriving = false"
          @animationcancel.self="resultArriving = false"
        />
        <span
          v-if="resultArriving && themeStyle === 'atelier'"
          class="anime-cel-sheen anime-cel-sheen--overlay result-arrival-sheen"
          aria-hidden="true"
        />
        <span
          v-else-if="resultArriving && themeStyle === 'manga'"
          class="fx-focus-lines is-bursting result-arrival-focus"
          aria-hidden="true"
        />
        <span
          v-else-if="resultArriving && themeStyle === 'terraria'"
          class="result-arrival-pixel-glint"
          aria-hidden="true"
        />
        </div>
      </div>
    </div>
    </div>
    <DirectorResultTools
      v-if="displayResultUrl || generationBusy || waitingForResult"
      v-bind="{ generationBusy, hasPrevResult, resultArchived, savingResult, resultTemporary, capturingScene }"
      :has-result="Boolean(displayResultUrl)"
      :can-save-scene="canSaveScene"
      :size="resultSize"
      :tilt-enabled="tiltEnabled"
      :tilt-available="canAnimate && !!loadedResultUrl && !inpaintCompareActive"
      @saveScene="$emit('saveScene')" @saveResult="$emit('saveResult')" @openCompare="$emit('openCompare')"
      @clearResult="$emit('clearResult')" @toggle-tilt="toggleTilt"
    />
    <!-- 供两态共用的上传入口 -->
    <input ref="interrogateInputRef" hidden type="file" accept="image/*" @change="onInterrogateFile" />
  </div>
</template>

<script setup lang="ts">
import '@/assets/css/director/generation-fx.css'
import { drawingImageToolsText as panelText } from '@/i18n/drawingImageTools'
import { drawingText as t } from '@/i18n/drawing'
import { computed, nextTick, onBeforeUnmount, onDeactivated, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { discardDesktopFiles, pendingInterrogateFile, takeDesktopFiles } from '@/composables/useDesktopFileDrop'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AtelierEmptyArt from '@/components/visual/AtelierEmptyArt.vue'
import CornerFrame from '@/components/visual/CornerFrame.vue'
import ImageCompareSlider from '@/components/visual/ImageCompareSlider.vue'
import { useDesktopPreferences } from '@/composables/useDesktopInteraction'
import BorderBeam from '@/components/visual/BorderBeam.vue'
import DirectorSceneReference from './DirectorSceneReference.vue'
import DirectorResultTools from './DirectorResultTools.vue'
import SamplerPreviewCanvas from './SamplerPreviewCanvas.vue'
import { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import { useCanvasClearMotion } from '@/composables/useCanvasMotion'
import { useArtworkTilt } from '@/composables/useArtworkTilt'
import { useVisualActivity } from '@/composables/useVisualActivity'
import { usePressRipple } from '@/composables/usePressRipple'
import type { GenerationPresentation } from '@/composables/prompt/promptPanelBindings'
import { resolveRuntimeUrl, runtimeResourceCors } from '@/platform/runtimeUrl'
import { createDrawingPreviewQueue, DRAWING_RESULT_WAIT_DELAY_MS } from '@/utils/drawingFeedback'
import { flushDeferredPreviewDispose } from '@/utils/samplerPreviewCanvas'
import { isShmPreviewToken } from '@/utils/webviewShmProtocol'
import { useInterrogate } from '@/composables/useInterrogate'
import type { InterrogateResult, InterrogateSubjectMode, InterrogateTarget } from '@/composables/useInterrogate'
import { localizeCharacterName } from '@/i18n/dataDisplay'

const props = defineProps<{
  sceneTitle?: string
  captureInterrogateTarget: (url?: string) => InterrogateTarget
  interrogateMode: InterrogateResult['mode']
  interrogateAssist: boolean
  interrogateSubjectMode?: InterrogateSubjectMode
  interrogateLayout?: boolean
  displayResultUrl: string
  resultRevealUrl?: string
  canvasSize?: string
  generationBusy: boolean
  generationError: string | null
  generationStopped: boolean
  generation: GenerationPresentation
  drawEngine: string
  inpaintOriginalUrl: string | null
  inpaintCompareActive: boolean
  hasPrevResult: boolean
  /** 当前结果是否已入册（null = 画布无结果，不显示徽章）。 */
  resultArchived?: boolean | null
  capturingScene?: boolean
  canSaveScene?: boolean
  savingResult?: boolean
  resultTemporary?: boolean
  /** Anima/Krea 暂存里还有上一张未入册成片（失败/取消后可找回）。 */
  hasStashedResult?: boolean
}>()

const pb = usePromptBuilderStore()
const { themeStyle } = useDesktopPreferences()
const emptyCharacterId = computed(() => pb.subject.kind === 'popular' ? pb.subject.characterId : pb.char)
const activePopularChar = computed(() => {
  const subject = pb.subject
  return subject.kind === 'popular'
    ? pb.popularCharacters.find(item => item.id === subject.characterId) ?? null
    : null
})
const emptyStageTitle = computed(() => {
  if (activePopularChar.value) return t('emptyPopular', { name: localizeCharacterName(activePopularChar.value.id, activePopularChar.value.displayName) })
  if (pb.char === 'natsume') return t('emptyNatsume')
  if (pb.char === 'triad') return t('emptyPair')
  return t('emptyNene')
})
const emptyStageQuote = computed(() => {
  if (activePopularChar.value) return t('quotePopular', { name: localizeCharacterName(activePopularChar.value.id, activePopularChar.value.displayName) })
  if (pb.char === 'natsume') return t('quoteNatsume')
  if (pb.char === 'triad') return t('quotePair')
  return t('quoteNene')
})

const canvasViewport = ref<HTMLElement | null>(null)
const { canPresent, canAnimate, lowEffects } = useVisualActivity(canvasViewport)
const texturesEnabled = computed(() => canAnimate.value && !lowEffects.value)
const resultArriving = ref(false)
watch(texturesEnabled, enabled => { if (!enabled) resultArriving.value = false })
const pressRipple = usePressRipple()
const { playClear: dissolveResult, coveringResult } = useCanvasClearMotion(canvasViewport, texturesEnabled, () => props.displayResultUrl, () => props.generationBusy, () => props.inpaintCompareActive)

const resultAspect = ref(1)
const previewAspect = computed(() => {
  const [width, height] = (props.canvasSize || '').split(/[x×]/).map(Number)
  if (width > 0 && height > 0) return width / height
  return resultAspect.value
})
const decodedSize = ref('')
const resultSize = computed(() => decodedSize.value || props.canvasSize?.replace(/[x×]/, ' × ') || '')
const loadedResultUrl = ref('')
const failedResultUrl = ref('')
const imageRetry = ref(0), retryingResult = ref(false)
const artPlane = ref<HTMLElement | null>(null), resultImage = ref<HTMLImageElement | null>(null)
const samplerPreviewRef = ref<InstanceType<typeof SamplerPreviewCanvas> | null>(null)
const draftingSessionActive = ref(false)
const handingOverResult = ref(false)
const skipPreviewLeaveTransition = ref(false)
const seamlessSettledUrl = ref('')
const shownPreview = ref('')
function onPreviewAfterLeave(el: Element) {
  flushDeferredPreviewDispose(el)
  skipPreviewLeaveTransition.value = false
}
const previews = createDrawingPreviewQueue(async url => {
  if (isShmPreviewToken(url)) return
  const image = new Image()
  image.src = url
  await image.decode()
}, url => { shownPreview.value = url })
function clearPreview() { previews.reset(); shownPreview.value = ''; handingOverResult.value = false; draftingSessionActive.value = false }
// Progress stays live outside the viewport. On return, decode only the newest
// frame; any decode in flight when presentation stops is no longer publishable.
watch([canPresent, () => props.inpaintCompareActive, () => props.generation.previewUrl], ([visible, comparing, url]) => {
  if (!visible || comparing) { clearPreview(); return }
  if (url) previews.update(url)
}, { flush: 'post' })
onDeactivated(clearPreview)
onBeforeUnmount(clearPreview)
watch(() => props.generation.phase, phase => {
  if (phase === 'preparing' || phase === 'submitting' || phase === 'cancelling' || phase === 'failed' || phase === 'cancelled' || phase === 'idle') {
    clearPreview()
    if (phase === 'preparing' || phase === 'submitting') samplerPreviewRef.value?.resetSession()
  }
}, { flush: 'sync' })
watch(() => props.displayResultUrl, () => {
  resultArriving.value = false
  handingOverResult.value = false
  seamlessSettledUrl.value = ''
  const [width, height] = (props.canvasSize || '').split('x').map(Number)
  resultAspect.value = width > 0 && height > 0 ? width / height : 1
  decodedSize.value = ''
  loadedResultUrl.value = ''
  failedResultUrl.value = ''
  imageRetry.value = 0; retryingResult.value = false
}, { immediate: true })
async function decodeResult(event: Event) {
  const image = event.target as HTMLImageElement, url = props.displayResultUrl
  const current = () => resultImage.value === image && url === props.displayResultUrl
  if (typeof image.decode === 'function') {
    try { await image.decode() }
    catch {
      // Graceful degradation: if decode rejects on an already-loaded bitmap, still reveal it.
      if (!image.complete || image.naturalWidth <= 0) {
        if (current()) failResultImage(image)
        return
      }
    }
  }
  if (!current()) return
  resultAspect.value = image.naturalWidth / image.naturalHeight
  decodedSize.value = `${image.naturalWidth} × ${image.naturalHeight}`
  retryingResult.value = false
  const previewComp = samplerPreviewRef.value
  const canHandover = texturesEnabled.value
    && !props.inpaintCompareActive
    && Boolean(shownPreview.value || draftingSessionActive.value)
    && Boolean(previewComp)
  if (canHandover && previewComp) {
    handingOverResult.value = true
    // Pre-commit the decoded <img> underneath the opaque preview stage so it is
    // already laid out and GPU-composited before the preview canvas unmounts.
    seamlessSettledUrl.value = url
    loadedResultUrl.value = url
    let handedOver = false
    let handoverTimer: ReturnType<typeof setTimeout> | undefined
    try {
      handedOver = await Promise.race([
        previewComp.handoverFinalImage(image),
        new Promise<boolean>(resolve => { handoverTimer = setTimeout(() => resolve(false), 760) }),
      ])
    } catch {
      handedOver = false
    } finally {
      clearTimeout(handoverTimer)
    }
    if (!current()) {
      handingOverResult.value = false
      return
    }
    if (!handedOver) seamlessSettledUrl.value = ''
    await nextTick()
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    if (!current()) {
      handingOverResult.value = false
      return
    }
    if (handedOver && showDraftingStage.value) {
      skipPreviewLeaveTransition.value = true
    }
    clearPreview()
    return
  }
  loadedResultUrl.value = url
  clearPreview()
}

// Keep reveal history local and bounded. Returning from compare/history must not replay it.
const revealedResults = ref(new Set<string>())
watch([loadedResultUrl, () => props.resultRevealUrl], ([loaded, reveal]) => {
  if (loaded && loaded === reveal && !props.inpaintCompareActive && !revealedResults.value.has(loaded)) {
    rememberResultReveal()
    resultArriving.value = loaded === seamlessSettledUrl.value ? false : texturesEnabled.value
  }
})
const waitingForResult = computed(() => retryingResult.value || props.generation.resultRead === 'reading' || Boolean(props.displayResultUrl
  && !props.inpaintCompareActive && loadedResultUrl.value !== props.displayResultUrl && failedResultUrl.value !== props.displayResultUrl))
// Fast canvas decodes do not need a separate result-wait indicator.
const showResultWait = ref(false)
watch([waitingForResult, retryingResult], ([waiting, retrying], _, onCleanup) => {
  if (!waiting) { showResultWait.value = false; return }
  if (retrying) { showResultWait.value = true; return }
  const timer = setTimeout(() => { showResultWait.value = true }, DRAWING_RESULT_WAIT_DELAY_MS)
  onCleanup(() => clearTimeout(timer))
}, { immediate: true, flush: 'sync' })
const stopping = computed(() => props.generation.phase === 'cancelling')
const activeDrawing = computed(() => props.generationBusy && !props.generation.needsReview)
watch(activeDrawing, active => {
  if (active) {
    skipPreviewLeaveTransition.value = false
    draftingSessionActive.value = true
  }
}, { immediate: true, flush: 'sync' })
const stageStatus = computed(() => props.generationBusy ? props.generation.message || (stopping.value ? t('waitStop') : t('preparingDrawing'))
  : showResultWait.value ? retryingResult.value ? t('retryLoadingImage') : t('loadingImage') : '')
const activityNeeded = computed(() => !stopping.value && !retryingResult.value && !props.generation.needsReview && (props.generationBusy || waitingForResult.value))
const showDraftingStage = computed(() => !props.inpaintCompareActive && !stopping.value && !retryingResult.value && !coveringResult.value && !props.generation.needsReview
  && Boolean(shownPreview.value || activeDrawing.value || showResultWait.value || handingOverResult.value || (draftingSessionActive.value && waitingForResult.value)))
const holdingDraftingPlaceholder = computed(() => activeDrawing.value || showResultWait.value || showDraftingStage.value)
watch(showDraftingStage, visible => {
  if (visible) skipPreviewLeaveTransition.value = false
}, { flush: 'sync' })
const showActivity = ref(false)
watch(() => activityNeeded.value && texturesEnabled.value, (visible, _, onCleanup) => {
  if (!visible) { showActivity.value = false; return }
  const beamTimer = setTimeout(() => { showActivity.value = true }, 180)
  onCleanup(() => { clearTimeout(beamTimer) })
}, { immediate: true, flush: 'sync' })
const stageProgress = computed(() => waitingForResult.value ? null : props.generation.progress)
const tiltEnabled = ref(true)
const restingResult = computed(() => tiltEnabled.value && canAnimate.value && !!loadedResultUrl.value && !props.generationBusy && !waitingForResult.value && !handingOverResult.value
  && !coveringResult.value && !props.inpaintCompareActive && !failedResultUrl.value)
const tilt = useArtworkTilt(artPlane, () => restingResult.value)
function toggleTilt() {
  tiltEnabled.value = !tiltEnabled.value
  if (!tiltEnabled.value) tilt.flatten()
}
function playClear() { tilt.flatten(); dissolveResult() }
watch(() => props.generationBusy, busy => { if (busy) tilt.flatten() }, { flush: 'sync' })
function onResultImageError(event: Event) {
  failResultImage(event.target)
}
function failResultImage(image: EventTarget | null) {
  if (!image || resultImage.value !== image) return
  failedResultUrl.value = props.displayResultUrl; retryingResult.value = false; clearPreview()
}
async function retryResultImage() {
  rememberResultReveal(); failedResultUrl.value = ''; loadedResultUrl.value = ''
  retryingResult.value = true; imageRetry.value++
  await nextTick(); canvasViewport.value?.focus({ preventScroll: true })
}
function rememberResultReveal() {
  const source = props.displayResultUrl
  if (!source || revealedResults.value.has(source)) return
  revealedResults.value.add(source)
  if (revealedResults.value.size > 32) {
    const oldest = revealedResults.value.values().next().value
    if (oldest !== undefined) revealedResults.value.delete(oldest)
  }
}

// Do not postpone a completion animation until the user leaves history/comparison.
watch(() => props.inpaintCompareActive, active => {
  if (!active) return
  resultArriving.value = false
  clearPreview()
  if (props.displayResultUrl === props.resultRevealUrl) rememberResultReveal()
})

const emit = defineEmits<{
  generate: []
  openRecovery: []
  exploreScenes: []
  editDescription: []
  saveScene: []
  saveResult: []
  clearResult: []
  openCompare: []
  restoreStashed: []
  interrogateError: [message: string]
}>()

const interrogateInputRef = ref<HTMLInputElement | null>(null)
let pickedTarget: InterrogateTarget | null | undefined
let queuedDrop: { file: File; target: InterrogateTarget } | undefined
const { busy: interrogateBusy, error: interrogateError, lastResult: interrogateLastResult, lastSource: interrogateLastSource, review: interrogateReview, interrogate, cancel } = useInterrogate(
  () => props.captureInterrogateTarget(),
  () => {
    // Only a successful automatic write may advance the next drop's baseline.
    // An edit, cancellation or failure must leave its original snapshot intact.
    if (queuedDrop?.target.current()) queuedDrop.target = props.captureInterrogateTarget()
  },
)
const interrogateCacheHit = computed(() => interrogateLastResult.value?.cacheHit === true)
const interrogateCanReanalyze = computed(() => !interrogateBusy.value && Boolean(interrogateLastSource.value))
const desktopDropRoute = useRoute()
watch([pendingInterrogateFile, interrogateBusy, () => desktopDropRoute.path], ([pending, busy, path]) => {
  if (queuedDrop?.file !== pending) queuedDrop = undefined
  if (!pending || path !== '/prompt-builder') return
  if (busy) {
    queuedDrop ??= { file: pending, target: props.captureInterrogateTarget() }
    return
  }
  const [file] = takeDesktopFiles('interrogate')
  const target = queuedDrop?.target
  queuedDrop = undefined
  if (file) void runInterrogateFile(file, target)
}, { immediate: true, flush: 'post' })
// Keep the source identity after success so delayed notices also retire when
// the current picture changes. File/clipboard requests do not own the canvas.
let interrogatedResultUrl: string | null = null
watch([() => pb.projectId, () => props.drawEngine, () => props.interrogateMode, () => props.interrogateSubjectMode,
  () => props.interrogateAssist, () => props.interrogateLayout], () => {
  if (pickedTarget) pickedTarget = null
  if (queuedDrop && pendingInterrogateFile.value === queuedDrop.file) {
    discardDesktopFiles()
    emit('interrogateError', panelText('dropAgain'))
  }
  cancel()
}, { flush: 'sync' })
watch(() => props.displayResultUrl, url => { if (interrogatedResultUrl !== null && url !== interrogatedResultUrl) cancel() }, { flush: 'sync' })

function triggerInterrogatePick() {
  if (interrogateBusy.value) return
  pickedTarget = props.captureInterrogateTarget()
  interrogateInputRef.value?.click()
}

async function onInterrogateFile(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files && input.files[0]
  // 清空以便同文件可二次触发
  input.value = ''
  const target = pickedTarget
  pickedTarget = undefined
  if (!file) return
  if (target === null) { emit('interrogateError', panelText('selectAgain')); return }
  await runInterrogateFile(file, target)
}

/** 保留按钮上的 Ctrl+V 入口，与点击读取共用反推路径。 */
function onInterrogatePaste(e: ClipboardEvent) {
  const image = Array.from(e.clipboardData?.files ?? []).find(f => f.type.startsWith('image/'))
  if (!image) return
  e.preventDefault()
  void runInterrogateFile(image)
}

async function interrogateClipboardImage() {
  await runInterrogateFile(async () => {
    if (!navigator.clipboard?.read) throw new Error(panelText('pasteAlternative'))
    try {
      const items = await navigator.clipboard.read()
      for (const item of items) {
        const type = item.types.find(type => type.startsWith('image/'))
        if (!type) continue
        const blob = await item.getType(type)
        return new File([blob], 'clipboard-image', { type: blob.type || type })
      }
      throw new Error(panelText('emptyClipboard'))
    } catch (error) {
      if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')) {
        throw new Error(panelText('clipboardDenied'))
      }
      throw error
    }
  })
}

function interrogateOptions() {
  return {
    mode: props.interrogateMode,
    assist: props.interrogateAssist,
    subjectMode: props.interrogateSubjectMode ?? (pb.isUnbound ? 'free' : 'bound'),
    layout: props.interrogateLayout ?? (props.interrogateAssist && props.drawEngine === 'moss'),
  }
}

/** 文件选择、粘贴事件与点击剪贴板共用同一请求及取消机制。 */
async function runInterrogateFile(file: File | (() => Promise<File>), target?: InterrogateTarget) {
  if (interrogateBusy.value) return
  interrogatedResultUrl = null
  try {
    await interrogate(file, interrogateOptions(), target)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    emit('interrogateError', msg)
    console.warn('[interrogate]', msg)
  }
}

async function interrogateCurrentImage() {
  if (!props.displayResultUrl) {
    triggerInterrogatePick()
    return
  }
  if (interrogateBusy.value) return
  interrogatedResultUrl = props.displayResultUrl
  try {
    await interrogate(interrogatedResultUrl, interrogateOptions(), props.captureInterrogateTarget(interrogatedResultUrl))
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    emit('interrogateError', msg)
    console.warn('[interrogate]', msg)
  }
}

async function reinterrogateLast() {
  const source = interrogateLastSource.value
  if (!source || interrogateBusy.value) return
  const target = typeof source === 'string'
    ? props.captureInterrogateTarget(source)
    : props.captureInterrogateTarget()
  interrogatedResultUrl = typeof source === 'string' ? source : null
  try {
    await interrogate(source, { ...interrogateOptions(), noCache: true }, target)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    emit('interrogateError', msg)
    console.warn('[interrogate]', msg)
  }
}
defineExpose({ playClear, flattenTilt: tilt.flatten, interrogateBusy, interrogateError, interrogateReview, interrogateCacheHit, interrogateCanReanalyze, cancelInterrogate: cancel, interrogateCurrentImage, interrogateClipboardImage, triggerInterrogatePick, onInterrogatePaste, reinterrogateLast })
</script>
