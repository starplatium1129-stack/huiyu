<template>
  <div
    class="sc"
    :class="[`sc-${mode}`, { 'sc-static': !clickable, 'sc-complete-preview': completePreview }]"
    :style="previewStyle"
    :data-rating="sampleRating"
    @click="onCardClick"
  >
    <div class="sc-band">
      <ShowcasePreviewSource :src="thumbSource" :full-src="imageUrl" :fit="completePreview ? 'contain' : 'cover'"
        :responsive-landscape="completePreview && mode === 'grid'"
        v-slot="{ image: thumbImage, loaded: thumbLoaded, failed: thumbFailed, preview, previewReady }" @load="measurePreview">
      <div v-if="thumbId && thumbImage.src" class="sc-thumb-skeleton" :class="{ visible: !thumbLoaded && !thumbFailed }" aria-hidden="true"></div>
      <img
        v-if="thumbId && thumbImage.src"
        v-bind="thumbImage"
        class="sc-thumb"
        :class="{ 'sc-thumb-r18': sampleRating === 'R18', 'sc-thumb-missing': thumbFailed, 'sc-thumb-ready': thumbLoaded }"
        alt=""
        :loading="eager ? 'eager' : 'lazy'"
        decoding="async"
        :fetchpriority="eager ? undefined : 'low'"
      />
      <img v-if="preview.src && !thumbFailed" v-bind="preview" class="sc-thumb sc-thumb-hd"
        :class="{ 'sc-thumb-r18': sampleRating === 'R18', 'sc-thumb-ready': previewReady }" alt="" aria-hidden="true" decoding="async" draggable="false" />
      <SensitivePreviewVeil v-if="sampleRating === 'R18' && thumbImage.src && !thumbFailed"
        :src="thumbImage.src" :crossorigin="thumbImage.crossorigin" />
      <span v-if="sampleRating === 'R18' && thumbImage.src && !thumbFailed" class="sc-sensitive-cue" aria-hidden="true"><strong>R18</strong><span>{{ t('hoverPreview') }}</span></span>
      <span v-if="thumbFailed || !thumbId || !thumbImage.src" class="sc-preview-unavailable">{{ previewPending ? t('loadingSample') : !thumbImage.src && thumbId ? t('sampleUnavailable') : t('samplePending') }}</span>
      <span v-if="contentRating === 'R18' && (sampleRating !== 'R18' || !thumbImage.src || thumbFailed)" class="sc-badge sc-rating r18">R18</span>
      <span v-else-if="contentRating === 'R15'" class="sc-badge sc-rating r15">R15</span>
      </ShowcasePreviewSource>
      <span v-if="thumbId" class="sc-id">{{ archiveCode }}</span>
      <slot name="band" :scene="scene" />
      <button v-if="clickable" class="sc-pick" type="button"
        :aria-label="ariaLabel || t('viewScene', { title: displayTitle })" :aria-expanded="ariaExpanded"
        @click.stop="emit('pick', scene)" />
    </div>

    <div class="sc-body">
      <div class="sc-title">{{ displayTitle }}</div>
      <div v-if="mode !== 'strip'" class="sc-story">{{ displayStory }}</div>
      <div v-if="!suppressTags" class="sc-tags">
        <span v-for="t in tags" :key="t" class="sc-tag">{{ t }}</span>
      </div>
      <div class="sc-meta">
        <span class="sc-meta-r">{{ metaText }}</span>
      </div>
      <slot name="body" :scene="scene" />
    </div>
    <CardEdgeLight v-if="clickable" />
  </div>
</template>

<script setup lang="ts">
import { sceneExplorerText as t } from '@/i18n/sceneExplorer'
import { localizeCoreSceneDetail, localizeSceneCategory, localizeSceneTitle } from '@/i18n/dataDisplay'
import SensitivePreviewVeil from '@/components/visual/SensitivePreviewVeil.vue'
import CardEdgeLight from '@/components/visual/CardEdgeLight.vue'
import ShowcasePreviewSource from '@/components/showcase/ShowcasePreviewSource.vue'

import { computed, shallowRef, watch } from 'vue'
import { sceneRecommendedSize } from '@/utils/sceneInference'
import { cachedImageDimensions, rememberImageDimensions } from '@/utils/imageMedia'
import { resolveRuntimeUrl, runtimeResourceIdentity } from '@/platform/runtimeUrl'

export interface SceneCardScene {
  [key: string]: unknown
  id: string
  title?: string
  story?: string
  category?: string
  rating?: string
  mature?: boolean
  tags?: string[]
  emotion?: string
  season?: string
  weather?: string
  timeOfDay?: string
}

const props = withDefaults(defineProps<{
  scene: SceneCardScene
  mode?: 'grid' | 'strip'
  clickable?: boolean
  suppressTags?: boolean
  completePreview?: boolean
  meta?: string
  imgVersion?: string | number
  sampleRating?: string
  thumbUrl?: string
  imageUrl?: string
  previewPending?: boolean
  previewDimensions?: { width: number; height: number }
  eager?: boolean
  ariaLabel?: string
  ariaExpanded?: boolean
}>(), {
  mode: 'grid',
  clickable: undefined,
  suppressTags: false,
  completePreview: false,
  eager: false,
  ariaExpanded: undefined,
})

const emit = defineEmits<{ pick: [scene: SceneCardScene] }>()

const TAG_BLOCKLIST = ['official_cg', 'visual_audited']

const clickable = computed(() =>
  props.clickable === true || (props.clickable !== false && props.mode !== 'strip')
)
function onCardClick(event: MouseEvent) {
  if (!clickable.value || event.defaultPrevented || !(event.target instanceof Element)
    || event.target.closest('button,a,input,textarea,select,summary,details,[role="button"]')) return
  emit('pick', props.scene)
}
const contentRating = computed(() => props.scene.rating || (props.scene.mature ? 'R18' : 'All'))
const sampleRating = computed(() => props.sampleRating ?? contentRating.value)
const thumbId = computed(() => String(props.scene.id || '').toLowerCase().replace(/[^a-z0-9_-]/g, ''))
const archiveCode = computed(() => thumbId.value.replace(/^sc(?=\d)/, 'sc-').toUpperCase())
const thumbSource = computed(() => {
  if (props.thumbUrl !== undefined) return props.thumbUrl
  const v = props.imgVersion ?? ''
  return `/scene-showcase/thumbs/${thumbId.value}.jpg${v ? '?v=' + encodeURIComponent(String(v)) : ''}`
})
const thumbSrc = computed(() => resolveRuntimeUrl(thumbSource.value))
const naturalDimensions = shallowRef(cachedImageDimensions(thumbSrc.value))
watch([thumbSrc, runtimeResourceIdentity], ([src]) => {
  naturalDimensions.value = cachedImageDimensions(src)
}, { flush: 'sync' })
const previewStyle = computed(() => {
  if (!props.completePreview) return undefined
  const size = naturalDimensions.value || props.previewDimensions
  if (size) return { '--scene-preview-ratio': size.width / size.height }
  const [width, height] = sceneRecommendedSize(props.scene).split('x').map(Number)
  return { '--scene-preview-ratio': width / height }
})
function measurePreview(event: Event) {
  const image = event.target as HTMLImageElement
  const size = rememberImageDimensions(thumbSrc.value, image.naturalWidth, image.naturalHeight)
  if (size) naturalDimensions.value = size
}
const tags = computed(() => {
  const limit = props.mode === 'strip' ? 2 : 3
  const list = (props.scene.tags || []).filter(t => !TAG_BLOCKLIST.includes(t)).slice(0, limit)
  if (props.scene.emotion && list.length < limit) list.push(props.scene.emotion)
  return list
})
const sceneDetail = computed(() => localizeCoreSceneDetail(props.scene.id))
const displayTitle = computed(() => localizeSceneTitle(props.scene.id, props.scene.title || t('untitled')))
const displayStory = computed(() => sceneDetail.value?.story || props.scene.story || '')
const metaText = computed(() =>
  props.meta ?? [
    props.mode === 'grid' && props.scene.category ? localizeSceneCategory(props.scene.category) : '',
    sceneDetail.value?.season || props.scene.season || '',
    sceneDetail.value?.weather || props.scene.weather || '',
  ].filter(Boolean).join(' · ')
)
</script>
<style src="@/assets/css/scene-card.css"></style>
