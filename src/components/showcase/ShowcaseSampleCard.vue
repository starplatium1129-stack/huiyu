<template>
  <article class="sample" :class="{ 'sample-r18': entry.rating === 'R18' }" :style="cardStyle" :data-rating="entry.rating" :data-sample-id="entry.id"
    data-reveal :data-reveal-key="`sample:${entry.id}`">
    <ShowcasePreviewSource :src="src" :full-src="fullSrc" responsive-landscape v-slot="{ image, loaded, failed: broken, preview, previewReady }" @load="measureImage">
    <button class="sample-visual tw:block tw:w-full tw:p-0 tw:text-left tw:relative tw:overflow-hidden" type="button"
      :style="imageStyle"
      :aria-label="t(broken || !image.src ? 'sampleOfflineAria' : 'sampleAria', { title: entry.title })" @click="emit('open', entry.id)">
      <Transition :css="false" @leave="skeleton.leave" @leave-cancelled="skeleton.cancel"><span v-if="image.src && !loaded && !broken" class="sample-loading" aria-hidden="true"></span></Transition>
      <img v-if="image.src && !broken" v-bind="image" class="sample-image tw:w-full tw:h-auto tw:block" :class="{ 'sample-image-ready': loaded }"
        :alt="entry.title" :width="dimensions.width" :height="dimensions.height" :loading="eager ? 'eager' : 'lazy'" :fetchpriority="eager ? undefined : 'low'" decoding="async" />
      <img v-if="preview.src && !broken" v-bind="preview" class="sample-image sample-image-hd tw:w-full tw:block" :class="{ 'sample-image-ready': previewReady }"
        alt="" aria-hidden="true" decoding="async" draggable="false" />
      <span v-if="!image.src || broken" class="sample-image-fallback" aria-hidden="true"><ArchiveIcon name="image" /><span>{{ t('previewOffline') }}</span></span>
      <SensitivePreviewVeil v-if="entry.rating === 'R18' && image.src && !broken" :src="image.src" :crossorigin="image.crossorigin" />
      <span v-if="entry.rating === 'R18' && loaded && !broken" class="sample-sensitive tw:absolute tw:grid tw:gap-[2px] tw:min-w-[112px] tw:rounded-pill tw:pointer-events-none"><strong>R18</strong><span>{{ t('previewFocus') }}</span></span>
    </button>
    </ShowcasePreviewSource>
    <div class="sample-caption" :class="{ 'sample-caption-artist': artistFeatured !== undefined }">
      <div class="sample-kicker tw:flex tw:justify-between tw:items-center tw:gap-s-2 tw:text-secondary tw:text-label-xs tw:leading-body"><span>{{ characterLabel }}</span><span v-if="featured && artistFeatured === undefined" class="sample-featured"><ArchiveIcon name="star" /><span class="sr-only">{{ t('featured') }}</span></span><span class="sample-rating tw:shrink-0 tw:text-muted">{{ ratingLabel }}</span></div>
      <h3 class="sample-title tw:text-primary tw:text-body tw:font-semibold tw:leading-body">{{ displayTitle }}</h3>
      <StudioFavoriteButton
        v-if="artistFeatured !== undefined && entry.artistId"
        class="btn btn-quiet btn-sm sample-artist-feature"
        :active="artistFeatured"
        :label="t('featureArtist', { title: entry.title })"
        @click="emit('featureArtist', entry.artistId)"
      >{{ t('featured') }}</StudioFavoriteButton>
    </div>
    <CardEdgeLight />
  </article>
</template>

<script setup lang="ts">
import { showcaseText as t } from '@/i18n/showcase'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import SensitivePreviewVeil from '@/components/visual/SensitivePreviewVeil.vue'
import CardEdgeLight from '@/components/visual/CardEdgeLight.vue'
import StudioFavoriteButton from '@/components/ui/StudioFavoriteButton.vue'
import ShowcasePreviewSource from './ShowcasePreviewSource.vue'
import { useOpacityLeave } from '@/composables/useOpacityLeave'
import { showcasePreviewDimensions, type ShowcaseEntry } from '@/utils/showcaseManifest'
import { cachedImageDimensions, rememberImageDimensions } from '@/utils/imageMedia'
import { resolveRuntimeUrl, runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { computed, shallowRef, watch } from 'vue'

const props = withDefaults(defineProps<{
  entry: ShowcaseEntry; src: string; fullSrc: string; featured: boolean; artistFeatured?: boolean;
  characterLabel: string; ratingLabel: string; eager?: boolean;
}>(), { artistFeatured: undefined })
const displayTitle = computed(() => {
  const name = props.characterLabel.trim(), original = props.entry.title.trim()
  let title = original
  while (name && title.startsWith(name)) {
    const suffix = title.slice(name.length)
    if (!/^[\s·•｜|/：:—-]/u.test(suffix)) break
    const next = suffix.replace(/^[\s·•｜|/：:—-]+/u, '').trim()
    if (!next) break
    title = next
  }
  return title
})
const skeleton = useOpacityLeave()
const thumbnailSrc = computed(() => resolveRuntimeUrl(props.src))
const naturalSize = shallowRef(cachedImageDimensions(thumbnailSrc.value))
watch([() => props.entry.id, thumbnailSrc, runtimeResourceIdentity], ([, src]) => {
  naturalSize.value = cachedImageDimensions(src)
})
const dimensions = computed(() => naturalSize.value ?? showcasePreviewDimensions(props.entry) ?? { width: 3, height: 4 })
const imageStyle = computed(() => ({ '--sample-ratio': `${dimensions.value.width} / ${dimensions.value.height}` }))
const cardStyle = computed(() => ({ '--sample-grow': dimensions.value.width / dimensions.value.height }))
function measureImage(event: Event) {
  const img = event.target as HTMLImageElement
  naturalSize.value = rememberImageDimensions(thumbnailSrc.value, img.naturalWidth, img.naturalHeight)
}
const emit = defineEmits<{ open: [id: string]; featureArtist: [id: string] }>()
</script>

<style scoped>
@reference "../../assets/css/tailwind.css";
.sample { @apply tw:overflow-hidden tw:relative tw:min-w-0; border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-surface); }
:root body .showcase-page .sample { border-radius:var(--r-lg); box-shadow:none; transition:opacity var(--motion-surface) var(--ease-out),transform var(--motion-route) var(--spring-soft); }
:root body .showcase-page .sample { --card-focus-lift:-8px; --card-focus-scale:1.06; }
:root body .showcase-page .sample:has(:focus-visible) { transform:none; transition:none; border-color:var(--border-strong); box-shadow:var(--shadow-md); }
.sample:not(.sample-r18):has(:focus-visible) .sample-image { transform:none; transition:none; }
.sample:has(:focus-visible) .sample-title { color:var(--text-primary); }
/* 自然尺寸校正缺失或过时的目录尺寸；按原始比例分配行宽，完整展示原画。 */
.sample-visual { aspect-ratio:var(--sample-ratio, 3 / 4); border:0; background:var(--art-mat); color:var(--on-art-primary); cursor:var(--cursor-zoom-in, zoom-in); }
.sample-visual:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.sample:has(.sample-visual:focus-visible) .sample-caption { box-shadow:var(--focus-shadow); }
/* The frame and caption arrive first; only decoded media fades onto the mat. */
.sample-loading { position:absolute; inset:0; z-index:var(--z-raised); background:linear-gradient(135deg,var(--bg-elevated),var(--bg-base)); pointer-events:none; }
.sample-image { @apply tw:h-full tw:object-contain; background:var(--art-mat); opacity:0; transition:opacity var(--motion-surface) var(--ease-out),transform var(--motion-art-hover) var(--spring-soft); }
.sample-image-hd { position:absolute; inset:0; pointer-events:none; }
.sample-image-ready { opacity:1; }
/* Picture light stays below captions; rating masks retain their own layer. */
.sample:not(.sample-r18) .sample-visual::after { content:""; position:absolute; inset:0; pointer-events:none; background:radial-gradient(circle at 50% 50%,color-mix(in srgb,var(--on-art-primary) 18%,transparent),transparent 35%); opacity:0; transition:opacity var(--motion-route) var(--ease-out); }
.sample-image-fallback { display:flex; flex-direction:column; justify-content:center; align-items:center; gap:var(--s-2); height:100%; min-height:0; padding:var(--s-3); color:var(--on-art-secondary); font:400 var(--fs-label-sm)/var(--lh-body) var(--font-sans); text-align:center; }
.sample-image-fallback > .archive-icon { width:28px; height:28px; }
/* The blurred veil cross-fades above an otherwise stable sharp image. */
.sample-sensitive { z-index:var(--z-raised); inset:50% auto auto 50%; justify-items:center; padding:var(--s-3) var(--s-4); transform:translate(-50%,-50%); border:1px solid var(--on-art-line); background:var(--art-scrim); color:var(--on-art-primary); transition:opacity 340ms var(--ease-out); }
.sample-sensitive strong { @apply tw:text-label-sm; letter-spacing:.12em; }
.sample-sensitive span { color:var(--on-art-secondary); @apply tw:text-mono-xs; }
.sample-caption { position:relative; display:grid; grid-template-columns:minmax(0,1fr) auto; gap:var(--s-1) var(--s-2); padding:var(--s-3); border-top:1px solid var(--border-soft); }
.sample-kicker { grid-column:1 / -1; }
.sample-kicker > span:first-child { @apply tw:overflow-hidden tw:text-ellipsis tw:whitespace-nowrap; }
.sample-title { grid-column:1 / -1; margin:0; overflow-wrap:anywhere; font-size:var(--fs-body-sm); }
.sample-caption-artist .sample-title { grid-column:1; align-self:center; }
.sample-artist-feature { grid-column:2; justify-self:end; align-self:center; white-space:nowrap; }
.sample-artist-feature[aria-pressed='true'] { border-color:var(--border-strong); background:var(--bg-elevated); color:var(--text-primary); }
.sample-artist-feature :deep(.u022-heart) { width:1.05em; height:1.05em; }
@media (pointer:coarse) { .sample-artist-feature { min-block-size:44px; } }
@media (forced-colors:active) { .sample-artist-feature[aria-pressed='true'] { border-color:ButtonText; } }
.sample-featured { display:inline-flex; margin-left:auto; color:var(--accent); }
.sample-featured .archive-icon { width:14px; height:14px; }
@media (hover: hover) and (pointer: fine) {
  :root body .showcase-page .sample:hover:not(:has(:focus-visible)) { transform:translateY(var(--card-focus-lift)); border-color:var(--border-strong); box-shadow:var(--shadow-md); }
  .sample:not(.sample-r18):hover:not(:has(:focus-visible)) .sample-image { transform:scale(var(--card-focus-scale)); }
  .sample:not(.sample-r18):hover .sample-visual::after { opacity:1; }
  .sample:hover .sample-title { color:var(--text-primary); }
  .sample-r18:hover .sample-sensitive { opacity:0; }
}
.sample-r18:focus-within .sample-sensitive { opacity:0; }
@media (max-width: 480px) { .sample-caption { @apply tw:p-s-3; } .sample-title { @apply tw:text-body-sm; } }
@media (prefers-reduced-motion:reduce) {
  :root:not([data-motion='full']) .sample-image,
  :root:not([data-motion='full']) .sample-sensitive { transition:opacity var(--motion-press) var(--ease-out); }
  :root:not([data-motion='full']) body .showcase-page .sample { --card-focus-lift:0px; --card-focus-scale:1; transition:none; }
  :root:not([data-motion='full']) .sample-visual::after { transition:none; }
}
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .sample-image,
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .sample-sensitive { transition:opacity var(--motion-press) var(--ease-out); }
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) body .showcase-page .sample { --card-focus-lift:0px; --card-focus-scale:1; transition:none; }
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .sample-visual::after { transition:none; }
</style>
