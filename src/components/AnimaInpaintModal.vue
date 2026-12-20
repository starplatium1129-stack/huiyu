<script setup lang="ts">
import { animaInpaintModalText as t } from '@/i18n/animaInpaintModal'
import { LIVE_ANIMA_MODEL } from '@/config/animaPreview'
import { onRuntimeChange } from '@/platform/desktop/connection'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import { resolveRuntimeUrl, runtimeResourceCors } from '@/platform/runtimeUrl'

import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioSlider from '@/components/ui/StudioSlider.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import { computed, nextTick, ref, watch } from 'vue'
import { RouterLink } from 'vue-router'
import type { ComfyNodeReadiness } from '@/types/anima'
import { ANIMA_LORA_BY_CHARACTER } from '@/composables/generation/animaSessionContract'
import { automaticMaskBlocker } from '@/composables/generation/animaRequest'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import CornerFrame from '@/components/visual/CornerFrame.vue'
import { useToast } from '@/composables/useToast'
import { useLiveInpaintPreview } from './inpaint/useLiveInpaintPreview'
import { useInpaintMaskCanvas } from './inpaint/useInpaintMaskCanvas'
import { useInpaintImageSource, type InpaintSource } from './inpaint/useInpaintImageSource'
import { useInpaintOutfitPresets } from './inpaint/useInpaintOutfitPresets'
import { useInpaintPreparation } from './inpaint/useInpaintPreparation'

export interface InpaintSubmitPayload {
  editMode?: 'masked' | 'whole'
  imageBlob: Blob
  sourceHistoryId: string | number | null
  maskBlob: Blob | null
  maskPrompt: string
  maskThreshold: number
  newOutfitPrompt: string
  negativePrompt: string
  denoisingStrength: number
  growMaskBy: number
  seed: number | null
  characterOverride?: 'nene' | 'natsume' | 'triad' | 'none' | null
  targetWidth?: number
  targetHeight?: number
  preferRefineModel?: boolean
}

const props = defineProps<{
  provider?: 'comfy' | 'native'
  activeModelId?: string
  liveModelAvailable?: boolean
  availableLoras?: string[]
  loraStrength?: number | null
  characterLoraEnabled?: boolean
  automaticMaskAvailable?: boolean
  automaticMaskStatus?: ComfyNodeReadiness
  managedStartAvailable?: boolean
  open: boolean
  imageSource: InpaintSource
  currentNegative?: string
  character?: 'nene' | 'natsume' | 'triad' | null
  seed?: number | null
  submitting?: boolean
  preparing?: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'whole-image', value: boolean): void
  (e: 'submit', payload: InpaintSubmitPayload): void
}>()

// The eager dialog owns focus and visibility; this form stays mounted for its draft.
const modalEl = ref<HTMLElement | null>(null)

const native = computed(() => props.provider === 'native')
const maskUnavailable = computed(() => automaticMaskBlocker(props))
const automaticMaskAllowed = computed(() => !maskUnavailable.value)
const editMode = ref<'masked' | 'whole'>('masked')
const wholeImage = computed(() => editMode.value === 'whole')
watch(wholeImage, value => emit('whole-image', value), { immediate: true })
async function returnToMask() {
  editMode.value = 'masked'
  await nextTick()
  if (props.open) modalEl.value?.querySelector<HTMLButtonElement>('.mask-mode-switch button[aria-pressed="true"]')?.focus()
}

const previewImageEl = ref<HTMLImageElement | null>(null)

// ── 手绘遮罩引擎（笔划/擦除/撤销/笔刷光标/空遮罩检测）已下沉
//    useInpaintMaskCanvas；Ctrl+Z 与 Alt+滚轮监听自持。──
const {
  maskCanvasEl,
  maskMode,
  brushSize,
  cursorVisible,
  brushCursorStyle,
  maskUndoCount,
  strokeRevision,
  painting,
  clearMask,
  undoMask,
  handleCanvasWheel,
  syncMaskCanvas,
  enterMaskCanvas,
  leaveMaskCanvas,
  startMaskPaint,
  continueMaskPaint,
  finishMaskPaint,
  stopMaskPaint,
  maskBlob,
} = useInpaintMaskCanvas({
  active: () => props.open && !wholeImage.value,
  opaquePaint: () => native.value,
  imageEl: previewImageEl,
  resolution: () => native.value ? null : detectedResolution.value,
})

if (props.automaticMaskAvailable !== true) maskMode.value = 'paint'
watch(native, value => { if (value) maskMode.value = 'paint'; syncMaskCanvas() }, { immediate: true })

// ── 图片源（上传/拖拽/blob 直通/URL 兜底）与画幅探测已下沉
//    useInpaintImageSource；blob URL 生命周期自持。──
const {
  activeImageUrl,
  previewSurfaceStyle,
  detectedResolution,
  imageReady,
  previewFailed,
  previewAttempt,
  sourceRevision,
  sourceHistoryId,
  onPreviewLoad,
  onPreviewError,
  retryPreview,
  uploadedBlob,
  fileInputRef,
  isDragging,
  triggerUpload,
  processUploadedFile,
  onFileChange,
  onDrop,
  getBlob,
} = useInpaintImageSource({
  open: () => props.open,
  source: () => props.imageSource,
  previewImage: () => previewImageEl.value,
  clearMask,
  syncMaskCanvas,
})

// ── 服装预设与 CLIPSeg/换装参数已下沉
//    useInpaintOutfitPresets。──
const {
  presets,
  currentPreset,
  selectedPresetId,
  customPrompt,
  maskPrompt,
  maskThreshold,
  denoisingStrength,
  growMaskBy,
  preserveSeed,
  characterMode,
} = useInpaintOutfitPresets({
  open: () => props.open,
})

const toast = useToast()
const canPreview = computed(() => Boolean(props.open && props.liveModelAvailable && native.value && imageReady.value
  && !wholeImage.value && maskMode.value === 'paint' && !props.submitting))
const liveLoraEnabled = ref(true)
const liveEffectiveChar = computed(() => (characterMode.value === 'auto' ? props.character : characterMode.value))
const liveLoraCandidate = computed(() => {
  if (props.characterLoraEnabled === false) return ''
  const char = liveEffectiveChar.value
  if (char !== 'nene' && char !== 'natsume') return ''
  const id = ANIMA_LORA_BY_CHARACTER[char]
  if (!id) return ''
  if (props.availableLoras && !props.availableLoras.includes(id)) return ''
  return id
})
const activeLiveLoraId = computed(() => (liveLoraEnabled.value ? liveLoraCandidate.value : ''))
const liveLoraLabel = computed(() => (liveEffectiveChar.value === 'nene' ? t('neneLora') : liveEffectiveChar.value === 'natsume' ? t('natsumeLora') : t('characterLora')))

function handlePromotePreview(previewBlob: Blob) {
  const draft = captureDraft()
  if (!draft) return
  const refineStrength = Number(Math.min(0.42, Math.max(0.25, draft.denoisingStrength * 0.6)).toFixed(2))
  emit('submit', {
    editMode: 'whole',
    imageBlob: previewBlob,
    sourceHistoryId: draft.sourceHistoryId,
    maskBlob: null,
    maskPrompt: draft.maskPrompt,
    maskThreshold: draft.maskThreshold,
    newOutfitPrompt: draft.newOutfitPrompt,
    negativePrompt: draft.negativePrompt,
    denoisingStrength: refineStrength,
    growMaskBy: draft.growMaskBy,
    seed: draft.seed,
    characterOverride: draft.characterOverride,
    targetWidth: draft.targetWidth,
    targetHeight: draft.targetHeight,
    preferRefineModel: true,
  })
}

const { enabled: live, sketchMode, previewUrl, status: previewStatus, failure: previewFailure, busy: previewBusy, compare: showOriginal, apply: applyPreview, promote: promotePreview } =
  useLiveInpaintPreview({
    available: () => canPreview.value,
    revision: () => sourceRevision.value,
    stroke: () => strokeRevision.value,
    painting: () => painting.value,
    original: getBlob,
    mask: maskBlob,
    apply: processUploadedFile,
    promote: handlePromotePreview,
    draft: () => {
      if (!detectedResolution.value) return null
      const basePrompt = customPrompt.value.trim()
      const loraId = activeLiveLoraId.value
      const char = liveEffectiveChar.value
      let prompt = basePrompt
      if (loraId && basePrompt) {
        if (char === 'nene' && !basePrompt.includes('ayachi_nene')) prompt = `ayachi_nene, ${basePrompt}`
        else if (char === 'natsume' && !basePrompt.includes('shiki_natsume')) prompt = `shiki_natsume, ${basePrompt}`
      }
      return {
        ...detectedResolution.value,
        prompt,
        negative: props.currentNegative || 'worst quality, low quality',
        strength: denoisingStrength.value,
        grow: growMaskBy.value,
        seed: preserveSeed.value ? props.seed : null,
        ...(loraId ? { loraId, loraStrength: props.loraStrength ?? 0.85 } : {}),
      }
    },
  })

watch([() => props.open, canPreview, () => props.activeModelId], ([open, ready, activeId]) => {
  if (open && ready && activeId === LIVE_ANIMA_MODEL && !live.value) {
    live.value = true
  }
}, { immediate: true })

function captureDraft() {
  if (!wholeImage.value && maskMode.value !== 'paint' && maskUnavailable.value) {
    toast.error(maskUnavailable.value)
    return null
  }
  const newPrompt = customPrompt.value.trim()
  if (!newPrompt) {
    toast.error(() => t('outfitRequired'))
    return null
  }

  const negative = props.currentNegative || 'worst quality, low quality'
  const finalNegative = currentPreset.value?.negativeAdd
    ? `${negative}, ${currentPreset.value.negativeAdd}`
    : negative

  const charOverride = characterMode.value === 'auto'
    ? (props.character ?? null)
    : characterMode.value

  return {
    editMode: editMode.value,
    painted: !wholeImage.value && maskMode.value === 'paint',
    sourceHistoryId: sourceHistoryId.value,
    maskPrompt: maskPrompt.value.trim() || 'clothing | clothes | outfit',
    maskThreshold: maskThreshold.value,
    newOutfitPrompt: newPrompt,
    negativePrompt: finalNegative,
    denoisingStrength: denoisingStrength.value,
    growMaskBy: growMaskBy.value,
    seed: preserveSeed.value ? (props.seed ?? null) : null,
    characterOverride: charOverride,
    targetWidth: detectedResolution.value?.width,
    targetHeight: detectedResolution.value?.height,
  }
}

const { preparing: readingSource, start: handleStart } = useInpaintPreparation({
  subscribeRuntime: onRuntimeChange,
  open: () => props.open, sourceRevision: () => sourceRevision.value,
  ready: () => imageReady.value, busy: () => Boolean(props.submitting),
  capture: captureDraft, getBlob, maskBlob,
  submit: payload => emit('submit', payload), error: message => toast.error(message),
})
</script>

<template>
    <div ref="modalEl" class="inpaint-content">
      <CornerFrame variant="ghost" />

      <!-- Hidden file input for uploading external image -->
      <input
        ref="fileInputRef"
        type="file"
        class="hidden-file-input"
        accept="image/png,image/jpeg,image/webp"
        @change="onFileChange"
      />

      <div class="inpaint-body">
      <p v-if="wholeImage" class="modal-intro">{{ t('wholeWarning') }}</p>

      <div class="inpaint-layout">
        <!-- 左侧：原图预览与智能遮罩提示 -->
        <div class="inpaint-preview-col">
          <div
            class="preview-card"
            :class="{ 'is-dragover': isDragging, 'has-image': !!activeImageUrl }"
            @dragover.prevent="isDragging = true"
            @dragleave.prevent="isDragging = false"
            @drop.prevent="onDrop"
          >
            <template v-if="activeImageUrl">
              <div class="preview-card-head">
                <span class="preview-label">
                  {{ uploadedBlob ? t('imported') : t('original') }}
                </span>
                <span class="preview-guidance">
                  <ArchiveIcon name="spark" />
                  <span>{{ wholeImage ? t('wholeMode') : live && sketchMode ? t('sketchGuide') : maskMode === 'paint' ? t('maskGuide') : t('detectClothing') }}</span>
                </span>
                <StudioTooltip :content="t('replaceHint')">
                  <button class="btn btn-quiet btn-sm" type="button" @click="triggerUpload">
                    <ArchiveIcon name="upload" />
                    <span>{{ t('replaceImage') }}</span>
                  </button>
                </StudioTooltip>
              </div>
              <div
                class="preview-surface"
                :style="previewSurfaceStyle"
                tabindex="-1" role="group" :aria-label="t('originalPreview')" :aria-busy="!imageReady && !previewFailed"
              >
                <img decoding="async" :key="`${sourceRevision}:${previewAttempt}`" :data-source-revision="sourceRevision" :data-preview-attempt="previewAttempt" :crossorigin="runtimeResourceCors()" ref="previewImageEl" class="preview-thumb" :class="{ 'is-ready': imageReady }" :src="resolveRuntimeUrl(activeImageUrl)" :alt="t('outfitSource')" @load="onPreviewLoad" @error="onPreviewError" />
                <div v-if="!imageReady" class="preview-feedback" :role="previewFailed ? 'alert' : 'status'">
                  <ArchiveIcon :name="previewFailed ? 'warning' : 'image'" />
                  <span>{{ previewFailed ? t('originalFailed') : t('loadingOriginal') }}</span>
                  <button v-if="previewFailed" class="btn btn-ghost btn-sm" type="button" @click="previewImageEl?.parentElement?.focus({ preventScroll: true }); retryPreview()">{{ t('retryOriginal') }}</button>
                </div>
                <img v-if="previewUrl && !showOriginal" class="live-preview" :src="previewUrl" :alt="t('previewAlt')" />
                <canvas
                  ref="maskCanvasEl"
                  class="mask-canvas"
                  :class="{ 'native-mask': native, 'preview-visible': !!previewUrl && !showOriginal, 'sketch-ink': sketchMode, hidden: wholeImage || maskMode !== 'paint' || !imageReady }"
                  :aria-label="t('maskCanvas')"
                  tabindex="0"
                  @contextmenu.prevent
                  @pointerenter="enterMaskCanvas"
                  @pointerleave="leaveMaskCanvas"
                  @pointerdown="startMaskPaint"
                  @pointermove="continueMaskPaint"
                  @pointerup="finishMaskPaint"
                  @pointercancel="stopMaskPaint"
                  @lostpointercapture="stopMaskPaint"
                  @wheel="handleCanvasWheel"
                ></canvas>
                <!-- 笔刷尺寸跟随光标圈 -->
                <div
                  v-if="imageReady && !wholeImage && maskMode === 'paint' && cursorVisible"
                  class="brush-cursor-indicator"
                  :style="brushCursorStyle"
                ></div>
              </div>
              <div v-if="canPreview" class="live-tools" :class="{ 'is-active': live }">
                <div class="live-tools-row">
                  <ToggleSwitch v-model="live" :label="t('onRelease')">{{ t('onReleaseSteps') }}</ToggleSwitch>
                  <template v-if="live">
                    <div class="studio-segments studio-segments--compact" role="group" :aria-label="t('previewMode')">
                      <AnimatedSelection />
                      <button type="button" :aria-pressed="!sketchMode" @click="sketchMode = false">{{ t('inpaint') }}</button>
                      <button type="button" :aria-pressed="sketchMode" @click="sketchMode = true">{{ t('sketch') }}</button>
                    </div>
                    <ToggleSwitch v-if="liveLoraCandidate" v-model="liveLoraEnabled" :label="t('previewLora', { liveLoraLabel })">{{ liveLoraLabel }}</ToggleSwitch>
                  </template>
                  <span v-if="live" class="live-status" role="status">{{ previewStatus || t('releaseHint') }}</span>
                </div>
                <details v-if="live && previewFailure" class="live-issue">
                  <summary>{{ t('previewError') }}</summary>
                  <p>{{ previewFailure }}</p>
                </details>
                <div v-if="live && previewUrl" class="live-tools-actions">
                  <button class="btn btn-quiet btn-sm" type="button" :aria-pressed="showOriginal" @click="showOriginal = !showOriginal">{{ showOriginal ? t('showPreview') : t('showOriginal') }}</button>
                  <button class="btn btn-ghost btn-sm" type="button" @click="applyPreview">{{ t('usePreview') }}</button>
                  <StudioTooltip :content="t('refineHint')">
                    <button class="btn btn-primary btn-sm" type="button" :disabled="previewBusy || submitting || preparing" @click="promotePreview">
                      <ArchiveIcon name="spark" />{{ t('refine') }}
                    </button>
                  </StudioTooltip>
                </div>
              </div>
            </template>

            <template v-else>
              <button class="dropzone-empty" data-control-motion type="button" :aria-label="t('selectSource')" @click="triggerUpload">
                <ArchiveIcon name="upload" class="dropzone-icon" />
                <span class="dropzone-title">{{ t('uploadHint') }}</span>
                <span class="dropzone-hint">{{ t('supportedImages') }}</span>
              </button>
            </template>
          </div>

          <!-- 角色 LoRA 辅助模式 -->
          <div class="char-mode-box">
            <label class="field-label" for="charModeSelect">
              <span class="field-label-text">
                <ArchiveIcon name="character" />
                <span>{{ t('loraAssist') }}</span>
              </span>
            </label>
            <StudioSelect
              id="charModeSelect"
              v-model="characterMode"
              :label="t('loraAssist')"
              :options="[
                { value: 'auto', label: t('followCharacter', { value: character === 'nene' ? t('neneShort') : character === 'natsume' ? t('natsumeShort') : character === 'triad' ? t('both') : t('generic') }) },
                { value: 'none', label: t('genericMode') },
                { value: 'nene', label: t('neneOption') },
                { value: 'natsume', label: t('natsumeOption') },
              ]"
            />
          </div>

          <div class="segment-box">
            <label class="field-label">
              <span class="field-label-text">
                <ArchiveIcon name="wand" />
                <span>{{ t('region') }}</span>
              </span>
            </label>
            <p v-if="native && !wholeImage && !automaticMaskAllowed" class="field-hint">{{ t('clipsegMissing') }}</p>
            <p v-else-if="!native && !wholeImage && (maskUnavailable || !automaticMaskAvailable)" class="field-hint" role="status">{{ maskUnavailable || t('checkNodes') }}</p>
            <RouterLink v-if="!wholeImage && maskUnavailable" class="btn btn-ghost" :to="native ? { path: '/control', query: { resource: 'clipseg-rd64-refined' }, hash: '#control-setup' } : { path: '/control', query: { engine: 'anima' } }" @click="emit('close')">{{ native ? t('prepareClipseg') : t('openControl') }}</RouterLink>
            <button v-if="native || wholeImage" type="button" class="btn btn-ghost" :aria-pressed="wholeImage" @click="editMode = 'whole'">{{ t('wholeImage') }}</button>
            <button v-if="wholeImage" type="button" class="btn btn-ghost" @click="returnToMask">{{ t('backMask') }}</button>
            <div v-if="!wholeImage" class="mask-mode-switch studio-segments studio-segments--compact" role="group" :aria-label="t('maskMode')">
              <AnimatedSelection />
              <button type="button" :aria-pressed="maskMode === 'paint'"
                @click="maskMode = 'paint'">{{ t('paintMask') }}</button>
              <button type="button" :disabled="!automaticMaskAllowed" :aria-pressed="maskMode === 'auto'"
                @click="maskMode = 'auto'">{{ t('autoDetect') }}</button>
            </div>
            <template v-if="!wholeImage && maskMode === 'paint'">
              <div class="brush-size-header">
                <label class="field-label" for="brushSizeInput">{{ t('brushSize') }} <span class="param-value">{{ brushSize }} px</span></label>
                <span class="wheel-shortcut-hint">{{ t('wheelHint') }}</span>
              </div>
              <StudioSlider id="brushSizeInput" v-model="brushSize" class="slider" compact :show-value="false" :min="8" :max="96" :step="4" :aria-label="t('brushSize')" :value-text="`${brushSize} px`" />
              <div class="mask-action-btns">
                <StudioTooltip anchor :content="t('undoHint')">
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    :disabled="maskUndoCount === 0"
                    @click="undoMask"
                  >
                    <ArchiveIcon name="refresh" />
                    <span>{{ t('undo') }} <kbd>Ctrl+Z</kbd></span>
                  </button>
                </StudioTooltip>
                <button type="button" class="btn btn-quiet btn-sm" @click="clearMask">{{ t('clearMask') }}</button>
              </div>
            </template>
            <template v-else-if="automaticMaskAllowed && !wholeImage">
              <label class="field-label" for="maskPromptInput">{{ t('maskPrompt') }}</label>
              <input id="maskPromptInput" v-model="maskPrompt" class="input" placeholder="clothing | clothes | outfit | dress | shirt..." />
              <div class="param-slider-group">
                <div class="param-header">
                  <span>{{ t('sensitivity') }}</span>
                  <span class="param-value">{{ maskThreshold.toFixed(2) }}</span>
                </div>
                <input
                  v-model.number="maskThreshold"
                  type="range"
                  min="0.20"
                  max="0.80"
                  step="0.05"
                  class="slider"
                  :aria-label="t('thresholdLabel')"
                />
                <span class="slider-hint">{{ t('thresholdHint') }}</span>
              </div>
            </template>
          </div>
        </div>

        <!-- 右侧：衣橱预设与参数设置 -->
        <div class="inpaint-options-col">
          <div class="presets-section">
            <span class="section-title">
              <ArchiveIcon name="wardrobe" />
              <span>{{ t('chooseOutfit') }}</span>
            </span>

            <div class="preset-grid" role="group" :aria-label="t('targetOutfit')">
              <button
                v-for="p in presets"
                :key="p.id"
                type="button"
                :aria-pressed="selectedPresetId === p.id"
                class="preset-card"
                data-control-motion
                :class="{ 'is-nsfw': p.isNsfw }"
                @click="selectedPresetId = p.id"
              >
                <ArchiveIcon :name="p.icon" class="preset-icon" />
                <span class="preset-title">{{ p.label }}</span>
                <ArchiveIcon v-if="selectedPresetId === p.id" name="success" class="preset-check" />
              </button>
              <button
                type="button"
                :aria-pressed="selectedPresetId === 'custom'"
                class="preset-card"
                data-control-motion
                @click="selectedPresetId = 'custom'"
              >
                <ArchiveIcon name="palette" class="preset-icon" />
                <span class="preset-title">{{ t('custom') }}</span>
                <ArchiveIcon v-if="selectedPresetId === 'custom'" name="success" class="preset-check" />
              </button>
            </div>
          </div>

          <div class="field-block">
            <label class="field-label" for="promptDesc">
              <span>{{ t('outfitPrompt') }}</span>
              <small v-if="currentPreset" class="preset-desc-badge">{{ currentPreset.description }}</small>
            </label>
            <textarea
              id="promptDesc"
              v-model="customPrompt"
              class="textarea"
              rows="3"
              :placeholder="t('promptPlaceholder')"
              spellcheck="false"
              autocorrect="off"
              autocapitalize="off"
            ></textarea>
          </div>

          <div class="params-row">
            <div class="param-slider-group">
              <div class="param-header">
                <span>{{ t('denoiseField') }}</span>
                <span class="param-value">{{ denoisingStrength.toFixed(2) }}</span>
              </div>
              <input
                v-model.number="denoisingStrength"
                type="range"
                :aria-label="t('denoise')"
                min="0.50"
                max="0.98"
                step="0.01"
                class="slider"
              />
              <span class="slider-hint">{{ t('denoiseHint') }}</span>
            </div>

            <div v-if="!wholeImage" class="param-slider-group">
              <div class="param-header">
                <span>{{ t('maskGrowField') }}</span>
                <span class="param-value">{{ growMaskBy }} px</span>
              </div>
              <input
                v-model.number="growMaskBy"
                type="range"
                :aria-label="t('maskGrow')"
                min="0"
                max="24"
                step="2"
                class="slider"
              />
              <span class="slider-hint">{{ native ? t('growPixels') : t('softenEdges') }}</span>
            </div>
          </div>

            <ToggleSwitch v-model="preserveSeed" :label="t('lockSeed')" class="seed-toggle">
              <span>{{ t('lockSeedValue', { value: seed ?? t('random') }) }}</span>
            </ToggleSwitch>
        </div>
      </div>
      </div>

      <footer class="modal-footer">
        <button class="btn btn-ghost" type="button" :disabled="submitting && !preparing" @click="emit('close')">
          {{ t('cancel') }}
        </button>
        <button class="btn btn-primary" type="button" :disabled="submitting || readingSource || !imageReady || sketchMode" @click="live = false; handleStart()">
          <ArchiveIcon name="lightning" />
          <span>{{ preparing || readingSource ? t('preparingImage') : submitting ? t('generating') : wholeImage ? t('redrawAll') : native ? t('redrawMask') : t('startOutfit') }}</span>
        </button>
      </footer>
    </div>
</template>

<style scoped>
/* The eager host owns the header; the retained form has one scrolling body. */
.inpaint-content { display:flex; flex:1; flex-direction:column; min-width:0; min-height:0; overflow:hidden; }
.inpaint-body { flex:1; min-height:0; padding:var(--s-4) var(--s-6); overflow:auto; overscroll-behavior:contain; scrollbar-width:thin; scrollbar-gutter:stable; scroll-padding-block:var(--s-3); }
.modal-intro { margin:0 0 var(--s-4); color:var(--text-secondary); font-size:var(--fs-label); line-height:var(--lh-body); }
.modal-intro b { color:var(--text-primary); font-weight:600; }
.inpaint-layout { display:grid; grid-template-columns:minmax(0,1fr); align-items:start; gap:var(--s-6); }
/* Give the painting canvas primary visual weight on wide dialogs. */
@container inpaint-dialog (min-width:960px) {
  .inpaint-layout { grid-template-columns:minmax(0,1.55fr) minmax(340px,0.95fr); }
  .inpaint-preview-col { position:sticky; top:0; }
}
.inpaint-preview-col,.inpaint-options-col { display:flex; flex-direction:column; min-width:0; gap:var(--s-3); }
.inpaint-options-col { gap:var(--s-4); }
.preview-card { position:relative; display:flex; flex-direction:column; min-width:0; overflow:hidden; border:1px solid var(--border-soft); border-radius:var(--r-xl); background:var(--bg-base); box-shadow:var(--shadow-sm); }
.preview-card.is-dragover { border-color:var(--accent); background:var(--accent-soft); }
.preview-card-head { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2) var(--s-3); padding:var(--s-2) var(--s-3); border-bottom:1px solid var(--border-soft); background:var(--bg-surface); }
.preview-label { color:var(--text-primary); font-size:var(--fs-label-xs); font-weight:600; }
.preview-card-head .preview-guidance { margin-inline-end:auto; }
/* Preserve the image/canvas geometry used by mask sampling. */
.preview-surface { position:relative; display:flex; align-items:center; justify-content:center; width:100%; min-height:460px; max-height:66dvh; overflow:hidden; aspect-ratio:var(--preview-ratio,auto); background:var(--art-stage); user-select:none; }
.preview-thumb { display:block; width:100%; height:100%; max-height:66dvh; object-fit:contain; opacity:0; transition:opacity var(--motion-surface) var(--ease-out); }
.preview-thumb.is-ready { opacity:1; }
.preview-surface:focus-visible { outline:2px solid var(--text-secondary); outline-offset:-2px; }
.preview-feedback { position:absolute; inset:0; z-index:var(--z-raised); display:flex; flex-direction:column; align-items:center; justify-content:center; gap:var(--s-3); padding:var(--s-4); background:var(--bg-surface); color:var(--text-secondary); text-align:center; font-size:var(--fs-label); line-height:var(--lh-body); overflow-wrap:anywhere; }
.preview-feedback > .archive-icon { width:28px; height:28px; flex:none; color:var(--accent); }
.mask-canvas { position:absolute; inset:0; z-index:var(--z-base); width:100%; height:100%; cursor:none; touch-action:none; }
/* Preview opacity must not reduce native mask sampling/compositing strength. */
.mask-canvas.native-mask { opacity:.72; }
.live-preview { position:absolute; inset:0; width:100%; height:100%; object-fit:contain; pointer-events:none; }
.mask-canvas.sketch-ink { filter:brightness(.15); }
.mask-canvas.preview-visible { opacity:0; }
.live-tools { display:grid; gap:var(--s-2); padding:var(--s-3); border-top:1px solid var(--border-soft); background:var(--bg-surface); }
.live-tools.is-active { background:var(--bg-elevated); border-top-color:var(--border-strong); }
.live-tools-row { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2) var(--s-3); }
.live-tools-actions { display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:var(--s-2); padding-top:var(--s-2); border-top:1px solid var(--border-soft); }
.live-issue { overflow-wrap:anywhere; font-size:var(--fs-label); color:var(--text-secondary); }
.live-issue summary { cursor:pointer; color:var(--text-primary); }
.live-issue p { margin:var(--s-1) 0 0; }
.live-status { flex:1 1 8rem; min-width:0; text-align:right; overflow-wrap:anywhere; color:var(--text-secondary); font-size:var(--fs-label-xs); }
.mask-canvas.hidden,.hidden-file-input { display:none; }
.brush-cursor-indicator { position:absolute; inset:0 auto auto 0; z-index:var(--z-raised); width:var(--brush-diameter,32px); height:var(--brush-diameter,32px); pointer-events:none; border:1.5px solid var(--on-art-primary); border-radius:50%; background:var(--on-art-fill); box-shadow:0 0 4px var(--art-scrim); transform:translate(var(--cursor-x,-100px),var(--cursor-y,-100px)) translate(-50%,-50%); }
.preview-actions { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--s-2); padding:var(--s-2); border-top:1px solid var(--border-soft); }
.preview-guidance { display:flex; align-items:center; gap:var(--s-1); min-width:0; color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-label); }
.preview-guidance > .archive-icon { width:16px; height:16px; flex:none; }
.dropzone-empty { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:var(--s-2); width:100%; min-height:clamp(180px,32dvh,320px); padding:var(--s-6) var(--s-4); border:1px dashed var(--border-strong); border-radius:inherit; background:transparent; color:var(--text-primary); text-align:center; font:inherit; cursor:pointer; }
.dropzone-empty:hover { border-color:var(--text-secondary); background:transparent; }
.dropzone-empty:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.dropzone-icon { width:24px; height:24px; color:var(--text-secondary); }
.dropzone-title { font-size:var(--fs-label); font-weight:600; }
.dropzone-hint { color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-body); }
.char-mode-box,.segment-box { display:flex; flex-direction:column; min-width:0; gap:var(--s-2); padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); }
.field-label { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-1) var(--s-2); min-width:0; color:var(--text-primary); font-size:var(--fs-label); font-weight:600; line-height:var(--lh-label); }
.field-label-text,.section-title { display:flex; align-items:center; gap:var(--s-2); min-width:0; }
.field-label-text > .archive-icon,.section-title > .archive-icon { width:16px; height:16px; flex:none; }
.field-hint,.slider-hint { margin:0; color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-body); overflow-wrap:anywhere; }
.brush-size-header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--s-1) var(--s-2); }
.wheel-shortcut-hint { color:var(--text-secondary); font-size:var(--fs-label-xs); }
.mask-action-btns { display:flex; flex-wrap:wrap; gap:var(--s-2); }
.mask-action-btns > * { flex:1 1 auto; }
.mask-mode-switch { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); min-width:0; }
.presets-section,.field-block { display:flex; flex-direction:column; min-width:0; gap:var(--s-2); }
.section-title { color:var(--text-primary); font-size:var(--fs-label); font-weight:600; }
.preset-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,166px),1fr)); gap:var(--s-2); }
.preset-card { position:relative; display:flex; align-items:center; gap:var(--s-2); min-width:0; min-height:var(--control-height); padding:var(--s-3); padding-inline-end:var(--s-6); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); color:var(--text-primary); text-align:left; cursor:pointer; transition:transform var(--motion-hover) var(--ease-out); }
.preset-card[aria-pressed='true'] { border-color:var(--border-strong); background:var(--bg-elevated); box-shadow:var(--shadow-sm); }
.preset-card.is-nsfw { border-inline-start-width:2px; border-inline-start-color:var(--danger); }
.preset-card:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.preset-icon { width:20px; height:20px; flex:none; color:var(--text-secondary); }
.preset-title { min-width:0; overflow-wrap:anywhere; font:500 var(--fs-label)/var(--lh-label) var(--font-sans); }
.preset-check { position:absolute; inset-inline-end:var(--s-2); top:50%; width:16px; height:16px; color:var(--text-primary); transform:translateY(-50%); pointer-events:none; }
.preset-desc-badge { flex-basis:100%; color:var(--text-secondary); font-size:var(--fs-label-xs); font-weight:400; }
.params-row { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr)); gap:var(--s-4); }
.param-slider-group { display:flex; flex-direction:column; min-width:0; gap:var(--s-1); }
.param-header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--s-1) var(--s-2); color:var(--text-secondary); font-size:var(--fs-label); line-height:var(--lh-label); }
.param-value { color:var(--text-primary); font:600 var(--fs-label)/var(--lh-label) var(--font-mono); }
.slider { width:100%; }
.seed-toggle { width:100%; gap:var(--s-2); color:var(--text-secondary); font:400 var(--fs-label)/var(--lh-label) var(--font-sans); }
.seed-toggle > span:last-child { min-width:0; overflow-wrap:anywhere; }
.modal-footer { display:flex; flex-shrink:0; align-items:center; justify-content:flex-end; gap:var(--s-2); margin:0; padding:var(--s-3) var(--s-6); border-top:1px solid var(--border-soft); background:var(--bg-surface); }
.modal-footer > .btn:first-child { min-width:64px; }
.modal-footer > .btn-primary { min-width:0; max-width:calc(100% - 64px - var(--s-2)); white-space:normal; }
@media (max-width:768px) { .inpaint-body,.modal-footer { padding-inline:var(--s-4); } }
@media (max-width:768px) and (pointer:coarse) { .input,.textarea { font-size:var(--fs-ios-control); } }
@media (hover:hover) and (pointer:fine) { .preset-card:hover:not(:focus-visible) { transform:translateY(-2px); border-color:var(--border-strong); box-shadow:var(--shadow-sm); } }
@media (prefers-reduced-motion:reduce) { :root:not([data-motion='full']) :is(.preset-card,.preview-thumb) { transition:none; transform:none; } }
:root:is([data-motion='reduce'],[data-motion='reduced']) :is(.preset-card,.preview-thumb) { transition:none; transform:none; }
@media (forced-colors:active) { .preset-card[aria-pressed='true'] { outline:2px solid Highlight; outline-offset:-3px; border-color:Highlight; } }
</style>
