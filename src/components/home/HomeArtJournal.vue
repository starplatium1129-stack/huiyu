<template>
  <section ref="section" class="art-journal container" aria-labelledby="journal-title" data-reveal @focusin="activateImages">
    <header class="journal-heading tw:flex tw:justify-between tw:gap-s-5 tw:mb-s-4">
      <div><h2 id="journal-title" data-screentone-furniture>{{ t('journal') }}</h2></div>
      <div class="journal-actions">
        <button v-if="canRefresh || loading || error" ref="refreshButton" type="button" class="journal-more journal-refresh" :aria-disabled="loading" :aria-busy="loading" aria-controls="journal-spread" @click="!loading && emit('refresh')"><ArchiveIcon name="refresh" />{{ t(loading ? (scenes.length ? 'switchingPages' : 'readingJournal') : error ? 'retryJournal' : 'anotherSet') }}</button>
        <RouterLink to="/showcase" class="journal-more">{{ shellText('navLookbook') }} <ArchiveIcon name="image" /></RouterLink>
      </div>
    </header>
    <p v-if="error" class="journal-error" role="status">{{ error }}</p>
    <div id="journal-spread" ref="listRoot" class="journal-spread tw:grid" :aria-busy="loading">
      <RuntimeImage v-for="({ scene, src, width, height }, index) in cards" :key="scene.id" :src="imagesReady ? src : undefined" v-slot="{ image, loaded, failed }">
      <RouterLink class="journal-entry" :class="{ lead: index === 0 }" :data-list-key="scene.id" :data-sensitive="scene.rating === 'R18' || scene.mature" :to="failed ? scene.fallbackTo : '/showcase?scene=' + encodeURIComponent(scene.id)">
        <div class="journal-art tw:relative tw:overflow-hidden tw:rounded-xl"><img v-if="image.src && !failed" v-bind="image" :class="{ ready: loaded }" :alt="scene.title" :width="width" :height="height" loading="lazy" decoding="async" /><SensitivePreviewVeil v-if="loaded && (scene.rating === 'R18' || scene.mature)" :src="image.src" :crossorigin="image.crossorigin" /><span v-if="!loaded" class="journal-missing tw:flex tw:h-full tw:flex-col tw:items-center tw:justify-center tw:gap-s-2 tw:p-s-4 tw:text-secondary tw:text-body-sm tw:text-center">{{ t(failed ? 'sampleMissing' : 'sampleLoading') }}</span><CardEdgeLight /></div>
        <div class="journal-caption tw:min-w-0"><span class="journal-category tw:text-accent tw:text-label-xs">{{ scene.category || t('characterMoment') }}</span><h3>{{ scene.title }}</h3><p>{{ excerpt(scene.story) }}</p><span class="journal-read tw:inline-flex tw:items-center tw:gap-s-3 tw:text-label-sm tw:text-secondary">{{ t(failed ? scene.fallbackLabelKey : 'viewScene') }} <span aria-hidden="true">↗</span></span></div>
      </RouterLink>
      </RuntimeImage>
      <template v-if="!scenes.length">
        <div v-for="index in 3" :key="'placeholder-' + index" class="journal-entry journal-placeholder" :class="{ lead: index === 1 }" aria-hidden="true">
          <div class="journal-art"><ArchiveIcon name="image" /></div>
          <div class="journal-caption journal-placeholder-copy tw:min-w-0">
            <span class="journal-category journal-placeholder-line tw:text-label-xs">&nbsp;</span>
            <h3 class="journal-placeholder-line">&nbsp;</h3>
            <p><span v-for="line in index === 1 ? 2 : 3" :key="line" class="journal-placeholder-line">&nbsp;</span></p>
            <span class="journal-read journal-placeholder-line tw:inline-flex tw:text-label-sm">&nbsp;</span>
          </div>
        </div>
      </template>
    </div>
    <p v-if="!scenes.length" class="journal-state" role="status">{{ t(loading ? 'journalLoading' : error ? 'journalUnavailable' : 'noPages') }}</p>
  </section>
</template>
<script setup lang="ts">
import { homeText as t } from '@/i18n/home'
import { shellText } from '@/i18n/shell'
import { computed, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import SensitivePreviewVeil from '@/components/visual/SensitivePreviewVeil.vue'
import CardEdgeLight from '@/components/visual/CardEdgeLight.vue'
import { useListTransition } from '@/composables/useListTransition'
import type { HomeJournalEntry } from '@/composables/useHomeArtwork'
const props = defineProps<{ scenes: HomeJournalEntry[]; loading?: boolean; error?: string; canRefresh?: boolean }>()
const emit = defineEmits<{ refresh: []; approach: [] }>()
const section = ref<HTMLElement | null>(null), imagesReady = ref(false)
const refreshButton = ref<HTMLButtonElement | null>(null)
const listRoot = ref<HTMLElement | null>(null)
const cards = computed(() => props.scenes.slice(0, 3).map((scene, index) => {
  const original = index === 0 ? scene.image : undefined
  return {
    scene,
    src: original || scene.thumb || `/scene-showcase/thumbs/${scene.id}.jpg`,
    width: (original ? scene.width : undefined) ?? scene.thumbWidth,
    height: (original ? scene.height : undefined) ?? scene.thumbHeight,
  }
}))
useListTransition(listRoot, () => props.scenes.slice(0, 3).map(scene => scene.id))
watch(() => props.loading, async (loading, previous) => {
  if (loading || !previous || document.activeElement !== refreshButton.value) return
  await nextTick()
  if (!props.loading && document.activeElement === document.body)
    (listRoot.value?.querySelector<HTMLElement>('a') ?? section.value?.querySelector<HTMLElement>('.journal-more'))?.focus({ preventScroll: true })
})
let observer: IntersectionObserver | undefined
function activateImages() {
  if (imagesReady.value) return
  imagesReady.value = true; observer?.disconnect(); emit('approach')
}
onMounted(() => {
  if (!('IntersectionObserver' in window)) { activateImages(); return }
  // Load the spread's artwork when the reader approaches it.
  observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) activateImages()
  }, { rootMargin: '300px' })
  if (section.value) observer.observe(section.value)
})
watch(section, (next, previous) => {
  if (previous) observer?.unobserve(previous)
  if (next && !imagesReady.value) observer?.observe(next)
})
onScopeDispose(() => observer?.disconnect())
function excerpt(story?: string) { return (story || t('journalStoryFallback')).replace(/^【[^】]+】/, '').slice(0, 84) }
</script>
<style scoped>
@reference "../../assets/css/tailwind.css";
.art-journal { margin-block: var(--s-7); }
.journal-heading { align-items: end; }
.journal-heading h2 { font: 500 var(--fs-title)/var(--lh-tight) var(--font-serif); margin:0; }
.journal-more { @apply tw:inline-flex tw:items-center tw:gap-s-2 tw:min-h-[44px] tw:text-label tw:text-secondary tw:whitespace-nowrap; }
.journal-actions { @apply tw:flex tw:flex-wrap tw:items-center tw:gap-x-s-5; }
.journal-refresh { border: 0; padding: 0; background: transparent; font-family: inherit; cursor: pointer; min-width: 7em; }
.journal-refresh[aria-disabled="true"] { color: var(--text-disabled); cursor: wait; }
.journal-error,.journal-state { color: var(--text-secondary); font-size: var(--fs-label); line-height:var(--lh-body); overflow-wrap:anywhere; }
.journal-error { margin:0 0 var(--s-4); }
.journal-state { margin:var(--s-4) 0 0; }
.journal-spread { grid-template-columns: 1.2fr 1fr; gap: var(--s-5); }
.journal-entry { --card-focus-lift:-8px; --card-focus-scale:1.06; @apply tw:grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); @apply tw:items-center tw:gap-s-5 tw:text-primary tw:min-w-0; }
.journal-entry.lead { grid-row: span 2; @apply tw:flex tw:flex-col tw:items-stretch; }
.journal-art { background: var(--bg-surface); aspect-ratio: 4 / 5; --sensitive-preview-position: center 32%; transition:transform var(--motion-route) var(--spring-soft); }
.journal-missing { position:absolute; inset:0; }
.journal-missing > span { @apply tw:text-label tw:text-muted; }
.lead .journal-art { aspect-ratio: 4 / 3; }
.journal-art > img { display:block; @apply tw:w-full tw:h-full tw:object-cover; object-position: center 32%; opacity:0; transition:opacity var(--motion-hover) var(--ease-out),transform var(--motion-art-hover) var(--spring-soft); }
.journal-art > img.ready { opacity:1; }
.journal-placeholder .journal-art { display:grid; place-items:center; border:1px solid var(--border-soft); border-radius:var(--r-xl); }
.journal-placeholder .journal-art > .archive-icon { width:40px; height:40px; color:var(--text-muted); --icon-stroke:var(--icon-stroke-xl); }
/* Reuse caption line boxes so the loading spread follows desktop text scaling. */
.journal-placeholder-line { position:relative; }
.journal-placeholder-line::after { content:''; position:absolute; left:0; top:50%; width:78%; height:.55em; transform:translateY(-50%); border-radius:var(--r-sm); background:var(--border-soft); }
.journal-placeholder-copy .journal-category { display:inline-block; width:38%; }
.journal-placeholder .journal-placeholder-copy p { display:block; -webkit-line-clamp:unset; }
.journal-placeholder-copy p > span { display:block; }
.journal-placeholder-copy p > span::after { width:100%; }
.journal-placeholder-copy p > span:last-child::after { width:62%; }
.journal-placeholder-copy .journal-read { width:7.65em; }
.journal-entry:not([data-sensitive='true']) .journal-art::after { content:''; position:absolute; inset:0; pointer-events:none; background:radial-gradient(circle at 50% 50%,color-mix(in srgb,var(--on-art-primary) 18%,transparent),transparent 35%); opacity:0; transition:opacity var(--motion-route) var(--ease-out); }
.journal-entry:focus-visible .journal-art,.journal-entry:focus-visible .journal-art > img { transform:none; transition:none; }
.journal-entry:hover :deep(.sensitive-preview-veil), .journal-entry:focus-within :deep(.sensitive-preview-veil) { opacity:0; }
.journal-caption { overflow-wrap:anywhere; }
.journal-caption h3 { margin-block: var(--s-2); font: 500 var(--fs-title-sm)/var(--lh-label) var(--font-serif); }
.lead h3 { @apply tw:text-title; }
.journal-caption p { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; @apply tw:overflow-hidden tw:text-label tw:leading-body tw:text-secondary; }
.journal-entry:focus-visible, .journal-more:focus-visible { outline:none; box-shadow:var(--focus-shadow); border-radius:var(--r-md); }
@media (hover: hover) and (pointer: fine) {
  .journal-entry:hover:not(:focus-visible) .journal-art { transform:translateY(var(--card-focus-lift)); }
  .journal-entry:hover:not(:focus-visible):not([data-sensitive='true']) .journal-art > img { transform:scale(var(--card-focus-scale)); }
  .journal-entry:hover .journal-art::after { opacity:1; }
  .journal-entry:hover .journal-read { text-decoration:underline; text-underline-offset:.25em; }
}
@media (prefers-reduced-motion:reduce) {
  :root:not([data-motion='full']) .journal-entry { --card-focus-lift:0px; --card-focus-scale:1; }
  :root:not([data-motion='full']) :is(.journal-art,.journal-art > img,.journal-art::after) { transition:none; }
}
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .journal-entry { --card-focus-lift:0px; --card-focus-scale:1; }
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) :is(.journal-art,.journal-art > img,.journal-art::after) { transition:none; }
@media (max-width: 900px) { .journal-spread { @apply tw:gap-s-5; } .journal-entry { grid-template-columns: minmax(0, 1fr); @apply tw:gap-s-3; } .journal-caption p { -webkit-line-clamp: 2; } .journal-placeholder-copy p { max-height:2lh; } }
@media (max-width: 600px) { .art-journal { margin-block: var(--s-7); } .journal-heading { align-items: start; @apply tw:flex-col tw:gap-s-3; } .journal-spread { grid-template-columns: minmax(0, 1fr); } .journal-entry:not(.lead) { grid-template-columns: 112px minmax(0, 1fr); @apply tw:pt-s-5; border-top: 1px solid var(--border-soft); } }
</style>
