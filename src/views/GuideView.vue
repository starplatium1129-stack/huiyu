<script setup lang="ts">
import { userGuideText } from '@/i18n/userGuide'

import { sampleTitles } from '@/utils/curatedCatalogExamples'
import { computed, ref } from 'vue'
import { useIntersectionObserver } from '@vueuse/core'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import BrandLogo from '@/components/BrandLogo.vue'
import CardEdgeLight from '@/components/visual/CardEdgeLight.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import createOriginal from '@/assets/illustrations/atelier-create-spot.webp'
import { useThemeIllustration } from '@/composables/useThemeIllustration'
import { useShowcaseAssets } from '@/composables/scene/useShowcaseAssets'

const createArt = useThemeIllustration(createOriginal, 'draw')
const stepsList = ref<HTMLOListElement | null>(null)
const showPreviews = ref(typeof IntersectionObserver === 'undefined')
const { stop } = useIntersectionObserver(stepsList, entries => {
  if (!entries.some(entry => entry.isIntersecting)) return
  showPreviews.value = true
  stop()
}, { rootMargin: '120px' })
const { thumbUrl, entryFor } = useShowcaseAssets(undefined, () => showPreviews.value)

const steps = computed(() => [
  {
    title: userGuideText('chooseScene'),
    icon: 'spark' as const,
    sampleId: 'sc002',
    sampleTitle: sampleTitles.sc002,
    sampleNote: userGuideText('lighting'),
    paragraphs: [
      userGuideText('chooseHint'),
    ],
    links: [{ to: '/scene-explorer', label: userGuideText('inspiration') }, { to: '/showcase', label: userGuideText('lookbook') }],
  },
  {
    title: userGuideText('loadScene'),
    icon: 'image' as const,
    sampleId: 'sc004',
    sampleTitle: sampleTitles.sc004,
    sampleNote: userGuideText('sync'),
    paragraphs: [
      userGuideText('loadHint'),
    ],
    links: [{ to: '/popular-scenes', label: userGuideText('characterScenes') }],
  },
  {
    title: userGuideText('generate'),
    icon: 'wand' as const,
    sampleId: 'sc003',
    sampleTitle: sampleTitles.sc003,
    sampleNote: userGuideText('preview'),
    paragraphs: [
      userGuideText('generateHint'),
    ],
    links: [{ to: '/prompt-builder', label: userGuideText('openStudio') }],
    primary: true,
  },
  {
    title: userGuideText('archive'),
    icon: 'gallery' as const,
    sampleId: 'sc006',
    sampleTitle: sampleTitles.sc006,
    sampleNote: userGuideText('organize'),
    paragraphs: [
      userGuideText('archiveHint'),
    ],
    links: [{ to: '/gallery', label: userGuideText('works') }],
  },
])
</script>

<template>
  <article class="page page-narrow guide-page" aria-labelledby="guide-title">
    <div class="guide-topbar">
      <RouterLink class="nav-back" to="/">{{ userGuideText('home') }}</RouterLink>
      <BrandLogo class="guide-brand-logo" />
    </div>
    <header class="page-header">
      <div>
        <h1 id="guide-title" class="page-title" data-screentone-furniture>{{ userGuideText('title') }}</h1>
        <p class="page-subtitle">{{ userGuideText('lead') }}</p>
      </div>
      <img class="guide-cover-art" :src="createArt" alt="" width="512" height="512" decoding="async" draggable="false" />
    </header>

    <section class="guide-preparation" data-route-arrive aria-labelledby="guide-preparation-title">
      <span class="guide-preparation-icon" aria-hidden="true"><ArchiveIcon name="gear" /></span>
      <div>
        <h2 id="guide-preparation-title">{{ userGuideText('checkEngine') }}</h2>
        <p>{{ userGuideText('checkHint') }}</p>
        <RouterLink class="btn btn-ghost" to="/control#control-inference"><span class="studio-control-label">{{ userGuideText('configure') }}</span><ArchiveIcon name="chevron-down" class="guide-link-arrow" /></RouterLink>
      </div>
    </section>

    <ol ref="stepsList" class="guide-steps" role="list" :aria-label="userGuideText('steps')">
      <li v-for="(step, index) in steps" :key="step.sampleId" class="guide-step">
        <span class="guide-step-number" aria-hidden="true">{{ String(index + 1).padStart(2, '0') }}</span>
        <section class="guide-step-card" :aria-labelledby="`guide-step-${index}`">
          <div class="guide-step-body">
            <div class="guide-step-main">
              <div class="guide-step-heading"><h2 :id="`guide-step-${index}`">{{ step.title }}</h2><span class="guide-step-icon" aria-hidden="true"><ArchiveIcon :name="step.icon" /></span></div>
              <p v-for="(paragraph, paragraphIndex) in step.paragraphs" :key="paragraphIndex">{{ paragraph }}</p>
              <div class="guide-links"><RouterLink v-for="link in step.links" :key="link.to" :to="link.to" class="btn" :class="step.primary ? 'btn-primary' : 'btn-ghost'"><span class="studio-control-label">{{ link.label }}</span><ArchiveIcon name="chevron-down" class="guide-link-arrow" /></RouterLink></div>
            </div>
            <figure class="guide-step-preview" aria-hidden="true">
              <span class="guide-step-preview-thumb">
                <RuntimeImage
                  :src="showPreviews ? thumbUrl(step.sampleId) : ''"
                  :class="{ 'is-restricted': showPreviews && entryFor(step.sampleId)?.rating === 'R18' }"
                  alt=""
                  width="56"
                  height="72"
                  loading="lazy"
                  decoding="async"
                ><template #fallback><ArchiveIcon :name="step.icon" /></template></RuntimeImage>
              </span>
              <figcaption class="guide-step-preview-copy">
                <strong>{{ step.sampleTitle }}</strong>
                <small>{{ step.sampleNote }}</small>
              </figcaption>
            </figure>
          </div>
          <CardEdgeLight />
        </section>
      </li>
    </ol>
  </article>
</template>

<style scoped>
.guide-page { --page-max:860px; --guide-duration:var(--motion-route); --guide-lift:-4px; --guide-tilt:-8deg; }
.guide-topbar { display:flex; align-items:center; justify-content:space-between; gap:var(--s-3); margin-bottom:var(--s-2); }
.guide-brand-logo { display:block; width:108px; height:auto; }
.guide-page .page-kicker { font:500 var(--fs-label-xs)/var(--lh-label) var(--font-mono); letter-spacing:.06em; }
.guide-page .page-header { display:grid; grid-template-columns:minmax(0,1fr) 136px; align-items:center; gap:var(--s-5); padding:var(--s-5) 0 var(--s-6); margin-bottom:var(--s-6); text-align:left; border-bottom:1px solid color-mix(in oklab, var(--border-soft) 72%, transparent); }
.guide-page .page-title { margin:var(--s-2) 0 0; font:600 clamp(1.65rem,2.4vw,var(--fs-display))/var(--lh-tight) var(--font-serif); letter-spacing:-0.015em; }
.guide-cover-art { display:block; width:136px; height:136px; object-fit:contain; pointer-events:none; }
.guide-preparation { display:grid; grid-template-columns:auto minmax(0,1fr); align-items:start; gap:var(--s-4); padding:var(--s-5); border:0; border-radius:var(--r-lg); background:color-mix(in oklab, var(--bg-deep) 44%, var(--bg-surface)); box-shadow:none; }
.guide-preparation-icon,.guide-step-icon { display:grid; place-items:center; flex:none; width:36px; height:36px; border:0; border-radius:var(--r-md); background:var(--accent-soft); color:var(--accent); }
.guide-preparation-icon .archive-icon,.guide-step-icon .archive-icon { width:18px; height:18px; }
.guide-page h2 { margin:0; color:var(--text-primary); font-size:var(--fs-title-sm); line-height:var(--lh-tight); letter-spacing:-0.015em; }
.guide-page p { max-inline-size:var(--measure-reading); color:var(--text-reading); font-family:var(--font-reading); font-size:calc(var(--fs-body) * var(--reading-font-scale, 1)); line-height:var(--reading-line-height, var(--lh-loose)); text-wrap:pretty; hanging-punctuation:first allow-end; }
.guide-preparation p { margin:var(--s-2) 0 var(--s-3); }
.guide-steps { display:grid; gap:var(--s-6); margin:var(--s-7) 0 0; padding:0; list-style:none; }
.guide-step { position:relative; display:grid; grid-template-columns:40px minmax(0,1fr); align-items:start; gap:var(--s-4); padding-bottom:var(--s-6); border-bottom:1px solid color-mix(in oklab, var(--border-soft) 68%, transparent); }
.guide-step:last-child { padding-bottom:0; border-bottom:0; }
.guide-step:not(:last-child)::before { display:none; }
.guide-step-number { display:grid; place-items:center; width:36px; height:36px; margin-top:2px; border:0; border-radius:var(--r-md); background:var(--accent-soft); color:var(--accent); font:600 var(--fs-label)/1 var(--font-mono); font-variant-numeric:tabular-nums; }
.guide-step-card { position:relative; isolation:isolate; min-width:0; padding:0; border:0; border-radius:0; background:transparent; box-shadow:none; }
.guide-step-body { display:grid; grid-template-columns:minmax(0,1fr) 204px; align-items:start; gap:var(--s-5); }
.guide-step-main { min-width:0; }
.guide-step-preview { display:flex; align-items:center; gap:var(--s-3); margin:0; padding:var(--s-3); border:0; border-radius:var(--r-lg); background:color-mix(in oklab, var(--bg-deep) 44%, var(--bg-surface)); }
.guide-step-preview-thumb { width:48px; height:62px; flex:none; display:grid; place-items:center; border-radius:var(--r-sm); overflow:hidden; border:1px solid var(--border-soft); background:var(--bg-surface); color:var(--accent); }
.guide-step-preview-thumb :deep(img) { width:100%; height:100%; object-fit:cover; display:block; }
.guide-step-preview-thumb :deep(img.is-restricted) { filter:blur(12px); }
.guide-step-preview-copy { display:grid; gap:2px; min-width:0; }
.guide-step-preview-copy strong { color:var(--text-primary); font:500 var(--fs-label-sm)/1.35 var(--font-serif); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.guide-step-preview-copy small { color:var(--text-muted); font-size:var(--fs-label-xs); line-height:1.4; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
.guide-step-heading { display:flex; align-items:center; justify-content:space-between; gap:var(--s-3); margin-bottom:var(--s-2); }
.guide-step-heading h2 { font-family:var(--font-serif); }
.guide-step-icon { width:32px; height:32px; background:var(--accent-soft); border-color:transparent; transition:transform var(--guide-duration) var(--spring-soft); }
.guide-step-card p + p { margin-top:var(--s-2); }
.guide-links { display:flex; flex-wrap:wrap; gap:var(--s-2); margin-top:var(--s-4); }
.guide-page .btn { min-height:var(--control-height); border-radius:var(--r-md); }
.guide-page .btn:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.guide-link-arrow { width:16px; height:16px; transform:rotate(-90deg); }
@media (hover:hover) and (pointer:fine) { .guide-step-card:hover:not(:focus-within) .guide-step-icon { transform:translateY(var(--guide-lift)) rotate(var(--guide-tilt)); } }
@media (max-width:768px) {
  .guide-page .page-header { grid-template-columns:minmax(0,1fr) 88px; gap:var(--s-3); padding:var(--s-4) 0; }
  .guide-cover-art { width:88px; height:88px; }
  .guide-step { gap:var(--s-3); grid-template-columns:32px minmax(0,1fr); }
  .guide-step-number { width:32px; height:32px; }
  .guide-step:not(:last-child)::before { left:15px; top:56px; }
  .guide-step-card { padding:var(--s-4); }
  .guide-step-body { grid-template-columns:minmax(0,1fr); }
  .guide-preparation { padding:var(--s-4); gap:var(--s-3); }
}
@media (pointer:coarse) { .guide-page .btn { min-height:44px; } }
@media (prefers-reduced-motion:reduce) { :root:not([data-motion='full']) .guide-page { --guide-duration:0s; --guide-lift:0px; --guide-tilt:0deg; } }
:root:is([data-motion='reduce'],[data-motion='reduced']) .guide-page { --guide-duration:0s; --guide-lift:0px; --guide-tilt:0deg; }
@media (forced-colors:active) { .guide-step-card,.guide-preparation,.guide-step-number { border-color:CanvasText; } .guide-page .btn:focus-visible { outline:2px solid Highlight; } }
</style>
