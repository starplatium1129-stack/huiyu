<template>
<article
  class="artwork"
  :class="{ 'artwork-pending': confirmingDelete, 'artwork-deleting': deleting, 'artwork-selectable': selectionMode, 'artwork-selected': selectionMode && selected }"
  :data-card-id="String(item.id)"
  data-reveal :data-reveal-key="`artwork:${item.id}`"
  :data-thumb-ready="thumbLoaded" :data-tools-hover="toolsHovered || undefined"
  :style="{ '--art-ratio': String(ratio) }"
  @pointerenter="showTools" @pointerleave="hideToolsSoon" @pointercancel="clearTools"
  @focusin="toolsFocused = true" @focusout="toolsFocused = false"
>
  <StudioCheckbox v-if="selectionMode" ref="artworkCheckbox" class="artwork-check"
    :checked="selected" :label="g('selectCard', { title })" @click.capture="selectShift = $event.shiftKey"
    @keydown.capture="selectShift = $event.shiftKey" @update:checked="emit('select', selectShift)" />
  <!--
    快捷工具条：选择模式下让位给右上角的勾选标记。此时点卡片是勾选而非
    进大图，把收藏/沿用配方/删除留在原位会与勾选标记叠在一起，且容易误触。
  -->
  <div v-if="!selectionMode" class="artwork-tools"
    :data-fluid-glass="(toolsHovered || toolsFocused || confirmingDelete) ? 'clear' : undefined" data-liquid-only
    v-glass-optics="toolsHovered || toolsFocused || confirmingDelete">
    <template v-if="confirmingDelete">
      <button class="artwork-tool danger" type="button" :disabled="deleting"
        @click="emit('delete')">{{ g(deleting ? 'movingCard' : 'confirmDelete') }}</button>
      <button class="artwork-tool" type="button" :disabled="deleting"
        @click="emit('cancelDelete')">{{ g('cancel') }}</button>
    </template>
    <template v-else>
      <StudioTooltip :content="g('cardFavoriteHint')">
        <StudioFavoriteButton class="artwork-tool" data-card-action="favorite" @keydown.enter="$event.repeat && $event.preventDefault()" :active="!!item.favorite" :label="g(item.favorite ? 'unfavoriteCard' : 'favoriteCard', { title })"
          :class="{ 'artwork-tool-on': item.favorite }"
          :aria-pressed="!!item.favorite"
          :aria-label="g(item.favorite ? 'unfavoriteCard' : 'favoriteCard', { title })"
          @click="emit('favorite')">
        </StudioFavoriteButton>
      </StudioTooltip>
      <StudioTooltip v-if="item.engine !== 'manga-screen'" :content="continueTarget.label">
        <RouterLink class="artwork-tool" data-card-action="continue" :aria-label="g('continueCard', { label: continueTarget.label, title })" :to="continueTarget.to">
          <ArchiveIcon name="spark" />
        </RouterLink>
      </StudioTooltip>
      <StudioTooltip :content="g('deleteCard')">
        <button class="artwork-tool danger" type="button" data-card-action="delete"
          :aria-label="g('deleteCardTitle', { title })"
          @click="emit('requestDelete')">
          <ArchiveIcon name="trash" />
        </button>
      </StudioTooltip>
      <StudioTooltip v-if="storyOrigin" :content="g('backToStory', { title: storyOrigin.title })">
        <RouterLink class="artwork-tool" data-card-action="story" :aria-label="g('backToStory', { title: storyOrigin.title })" :to="storyOriginRoute(storyOrigin)"><ArchiveIcon name="book" /></RouterLink>
      </StudioTooltip>
    </template>
  </div>
  <component
    :is="selectionMode ? 'div' : 'button'"
    ref="artworkButton"
    class="artwork-button" data-card-action="view"
    :type="selectionMode ? undefined : 'button'"
    :aria-label="selectionMode ? undefined : g('openCard', { title })"
    @click="openArtwork"
  >
    <div class="artwork-media" @pointerenter="tilt.enter" @pointermove="tilt.move" @pointerleave="tilt.reset" @pointercancel="tilt.reset">
      <div ref="imagePlane" class="artwork-plane">
      <!-- 底层：缩略图垫底（HD 就绪前先出图，也避免 LRU 淘汰 HD 后回退成骨架屏） -->
      <img :crossorigin="cors"
        ref="thumbImage"
        v-if="thumbUrl && !thumbFailed"
        :key="`thumb:${thumbAttempt}`"
        :data-image-attempt="thumbAttempt"
        class="artwork-image"
        :src="thumbUrl"
        :alt="title"
        loading="lazy"
        decoding="async"
        referrerpolicy="no-referrer"
        @load="onImageLoad($event, 'thumb')"
        @error="onImageError($event, 'thumb')"
      />
      <!-- 上层：HD 原图，解码完成后淡入覆盖缩略图，消除「闪一下变高清」的硬切 -->
      <img :crossorigin="cors"
        v-for="frame in hdFrames"
        :key="frame.attempt"
        :data-image-attempt="frame.attempt"
        class="artwork-image artwork-image-hd"
        :class="{ 'is-loaded': frame === previousFrame || imageLoaded, 'artwork-image-hd-crossfade': thumbLoaded && !frame.upgrade }"
        :src="frame.url"
        :alt="frame === currentFrame ? title : ''"
        decoding="async"
        referrerpolicy="no-referrer"
        @load="onImageLoad($event, 'image')"
        @error="onImageError($event, 'image')"
      />
      </div>
      <Transition :css="false" @leave="skeleton.leave" @leave-cancelled="skeleton.cancel"><div v-if="previewPending" class="artwork-skeleton" aria-hidden="true"></div></Transition>
    </div>
      <div class="artwork-caption">
        <span class="artwork-caption-copy tw:min-w-0">
          <span class="artwork-name">{{ title }}</span>
          <span class="artwork-date">
            <span class="artwork-char-dot" :style="characterAccent ? { '--artwork-char-color': characterAccent } : undefined" aria-hidden="true" />
            <span>{{ character }} · {{ formattedDate }}</span>
          </span>
        </span>
        <span v-if="item.favorite" class="artwork-mark"><ArchiveIcon name="love" /></span>
      </div>
  </component>
  <div v-if="previewFailed || (!imageUrl && !thumbUrl && missing)" class="artwork-recovery" role="status">
    <ArchiveIcon name="image" />
    <span>{{ g('cardImageFailed') }}</span>
    <button class="artwork-retry" type="button" :aria-label="g('retryCardImage', { title })" @click="retryPreview">{{ g('retry') }}</button>
  </div>
  <p v-if="deleting" class="artwork-delete-status" role="status">{{ g('movingToTrash') }}</p>
  <CardEdgeLight v-if="!selectionMode && !confirmingDelete && !deleting" />
</article>
</template>

<script setup lang="ts">
import { galleryText as g } from '@/i18n/gallery'
import type { ArtworkRecord } from '@/types/artwork'
import { computed, nextTick, onBeforeUnmount, onDeactivated, ref, shallowRef, watch } from 'vue'
import { resolveRuntimeUrl, runtimeResourceIdentity } from '@/platform/runtimeUrl'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import CardEdgeLight from '@/components/visual/CardEdgeLight.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioCheckbox from '@/components/ui/StudioCheckbox.vue'
import StudioFavoriteButton from '@/components/ui/StudioFavoriteButton.vue'
import { artworkContinueTarget, readStoryOrigin, storyOriginRoute } from '@/utils/artworkNavigation'
import { useOpacityLeave } from '@/composables/useOpacityLeave'
import { useArtworkTilt } from '@/composables/useArtworkTilt'
import { useCoyoteHover } from '@/composables/useCoyoteHover'
import { DRAWING_HOVER_GRACE_MS } from '@/utils/drawingFeedback'
const props = defineProps<{
  item: ArtworkRecord; title: string; character: string; characterAccent?: string; formattedDate: string; ratio: number;
  thumbUrls: ReadonlyMap<string, string>; cardUrls: ReadonlyMap<string, string>; cors?: 'anonymous'; missing: boolean;
  selectionMode: boolean; selected: boolean; confirmingDelete: boolean; deleting: boolean;
}>()
const continueTarget = computed(() => artworkContinueTarget(props.item, 'remix', g))
const skeleton = useOpacityLeave()
const storyOrigin = computed(() => readStoryOrigin(props.item.storyOrigin))
const artworkButton = ref<HTMLElement | null>(null)
let selectShift = false
const artworkCheckbox = ref<InstanceType<typeof StudioCheckbox> | null>(null)
const thumbImage = ref<HTMLImageElement | null>(null)
const thumbUrl = computed(() => resolveRuntimeUrl(props.thumbUrls.get(String(props.item.id)) || ''))
const imageUrl = computed(() => resolveRuntimeUrl(props.cardUrls.get(String(props.item.id)) || ''))
const toolsHovered = ref(false), toolsFocused = ref(false)
const toolsHoverGrace = useCoyoteHover({
  leaveDelayMs: DRAWING_HOVER_GRACE_MS,
  onLeave: () => { toolsHovered.value = false },
})
function showTools(event: PointerEvent) {
  toolsHoverGrace.enter()
  toolsHovered.value = event.pointerType !== 'touch'
}
function clearTools() { toolsHoverGrace.cancel(); toolsHovered.value = false }
function hideToolsSoon() {
  if (toolsHovered.value) toolsHoverGrace.leave()
}
const thumbFailed = ref(false), imageFailed = ref(false)
const thumbLoaded = ref(false), imageLoaded = ref(false)
const imagePlane = ref<HTMLElement | null>(null)
const thumbAttempt = ref(0)
let nextAttempt = 0
type HdFrame = { url: string; attempt: number; upgrade: boolean }
const currentFrame = shallowRef<HdFrame>()
const previousFrame = shallowRef<HdFrame>()
const hdFrames = computed(() => [previousFrame.value, imageFailed.value ? undefined : currentFrame.value]
  .filter((frame): frame is HdFrame => Boolean(frame)))
const hasHdFrame = computed(() => imageLoaded.value || Boolean(previousFrame.value))
const tilt = useArtworkTilt(imagePlane, () => !props.selectionMode && !props.confirmingDelete && (thumbLoaded.value || hasHdFrame.value))
function openArtwork(event: MouseEvent) {
  if (props.selectionMode) return
  tilt.flatten()
  emit('open', event)
}
let alive = true
onDeactivated(clearTools)
onBeforeUnmount(() => { alive = false; clearTools() })
watch([thumbUrl, () => props.cors], () => {
  thumbAttempt.value++; thumbFailed.value = false; thumbLoaded.value = false
}, { flush: 'sync' })
function setImage(url: string) {
  currentFrame.value = url ? { url, attempt: ++nextAttempt, upgrade: !!previousFrame.value } : undefined
  imageFailed.value = imageLoaded.value = false
}
watch([imageUrl, () => props.cors, runtimeResourceIdentity, () => props.item.image_id],
  ([url, cors, identity, imageId], [, previousCors, previousIdentity, previousImageId]) => {
    // Keep the last painted DOM image until the replacement image loads.
    if (!url || cors !== previousCors || identity !== previousIdentity || imageId !== previousImageId) previousFrame.value = undefined
    else if (imageLoaded.value) previousFrame.value = currentFrame.value
    setImage(url)
  }, { immediate: true })
const previewFailed = computed(() => Boolean(!hasHdFrame.value && (imageUrl.value || thumbUrl.value)
  && (!imageUrl.value || imageFailed.value) && (!thumbUrl.value || thumbFailed.value)))
const previewPending = computed(() => !previewFailed.value && !thumbLoaded.value && !hasHdFrame.value
  && Boolean(imageUrl.value || thumbUrl.value || !props.missing))
type ImageKind = 'thumb' | 'image'
function imageRequest(event: Event, kind: ImageKind) {
  const image = event.target
  if (!(image instanceof HTMLImageElement)) return
  const frame = currentFrame.value, attempt = thumbAttempt.value, thumb = thumbUrl.value
  const current = () => alive && (kind === 'thumb'
    ? thumbImage.value === image && thumbAttempt.value === attempt && thumbUrl.value === thumb && image.getAttribute('src') === thumb
    : frame && currentFrame.value === frame && image.getAttribute('src') === frame.url
      && image.getAttribute('data-image-attempt') === String(frame.attempt))
  return current() ? { image, current } : undefined
}
async function onImageLoad(event: Event, kind: ImageKind) {
  const request = imageRequest(event, kind)
  if (!request || !request.image.naturalWidth || !request.image.naturalHeight) return
  const failed = kind === 'thumb' ? thumbFailed : imageFailed
  // The card's reading frame enters independently. Its skeleton holds until a
  // current image is decoded; an already decoded thumbnail stays beneath HD.
  try { if (typeof request.image.decode === 'function') await request.image.decode() }
  catch { if (request.current()) markImageError(kind); return }
  if (!request.current() || failed.value) return
  // The native event may no longer expose its target after waiting for decode.
  if (kind === 'thumb') { thumbLoaded.value = true; emit('measure', request.image) }
  else { imageLoaded.value = true; previousFrame.value = undefined; emit('load', request.image) }
}
function onImageError(event: Event, kind: ImageKind) {
  if (imageRequest(event, kind)) markImageError(kind)
}
function markImageError(kind: ImageKind) {
  if (kind === 'thumb') { thumbLoaded.value = false; thumbFailed.value = true; emit('thumbnailError') }
  else { imageLoaded.value = false; imageFailed.value = true; emit('imageError') }
}
function retryPreview() {
  if (props.missing && !imageUrl.value && !thumbUrl.value) emit('retry')
  thumbFailed.value = false; imageFailed.value = false
  thumbLoaded.value = false; imageLoaded.value = false
  thumbAttempt.value++; setImage(imageUrl.value)
  void nextTick(() => { if (alive) (props.selectionMode ? artworkCheckbox.value : artworkButton.value)?.focus({ preventScroll: true }) })
}
const emit = defineEmits<{
  select: [extend: boolean]; open: [event: MouseEvent]; favorite: []; requestDelete: []; cancelDelete: []; delete: [];
  measure: [image: HTMLImageElement]; load: [image: HTMLImageElement]; retry: []; thumbnailError: []; imageError: [];
}>()
</script>

<style scoped src="@/assets/css/gallery-artwork-card.css"></style>
<style scoped>
.artwork-deleting .artwork-plane { opacity:0; }
.artwork-delete-status {
  position:absolute; inset-block-start:var(--s-2); inset-inline-start:var(--s-2); z-index:var(--z-raised);
  margin:0; padding:var(--s-1) var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-pill);
  background:var(--bg-surface); color:var(--text-secondary); font-size:var(--fs-label-xs); pointer-events:none;
}
</style>
