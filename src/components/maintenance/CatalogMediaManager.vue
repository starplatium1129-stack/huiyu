<template>
  <section class="catalog-media" :aria-label="catalogMediaText('title')">
    <div class="catalog-media-tabs tw:p-s-1 tw:rounded-pill">
      <div class="studio-segments studio-segments--compact" role="group" :aria-label="catalogMediaText('purpose')"><AnimatedSelection />
      <button type="button" :aria-pressed="mode === 'samples'" @click="mode = 'samples'"><ArchiveIcon name="gallery" />{{ catalogMediaText('sample') }}</button>
      <button type="button" :aria-pressed="mode === 'covers'" @click="mode = 'covers'"><ArchiveIcon name="image" />{{ catalogMediaText('cover') }}</button>
      </div>
      <button v-if="mode === 'samples'" class="btn btn-ghost btn-sm catalog-media-refresh" type="button" :disabled="loading || manifestLoading" @click="refresh"><ArchiveIcon name="refresh" />{{ catalogMediaText('refresh') }}</button>
    </div>
    <div v-content-motion:up="mode">
    <template v-if="mode === 'samples'">
      <div class="catalog-media-filters">
        <StudioSearch v-model="search" :label="catalogMediaText('search')" :placeholder="catalogMediaText('searchHint')" />
        <StudioSelect v-model="kind" :label="catalogMediaText('type')" :options="[{ value: 'media', label: catalogMediaText('bothTypes') }, { value: 'scene', label: catalogMediaText('story') }, { value: 'blueprint', label: catalogMediaText('characterBlueprint') }]" />
        <StudioSelect v-model="character" :label="catalogMediaText('character')" :options="[{ value: '', label: catalogMediaText('allCharacters') }, ...(result?.facets.characters ?? []).map(id => ({ value: id, label: characterNames[id] || id }))]" />
        <StudioSelect v-model="rating" :label="catalogMediaText('rating')" :options="[{ value: '', label: catalogMediaText('allRatings') }, { value: 'All', label: catalogMediaText('allAges') }, { value: 'R15', label: catalogMediaText('r15') }, { value: 'R18', label: catalogMediaText('adult') }]" />
      </div>
      <label class="catalog-media-sensitive-switch"><input v-model="showAdultImages" type="checkbox" />{{ catalogMediaText('reveal') }}</label>
      <div class="catalog-media-workspace">
        <section ref="mediaLibrary" v-content-motion:fade="listScope" class="catalog-media-library" tabindex="-1" :aria-label="catalogMediaText('list')" :aria-busy="loading || manifestLoading">
          <p class="catalog-media-count" role="status">{{ loading ? catalogMediaText('loading') : catalogMediaText('total', { value: (result?.total ?? 0) }) }}</p>
          <ArchiveStatePanel v-if="error || manifestError" compact kind="error" :title="catalogMediaText('loadFailed')" :message="error || manifestError"><button class="btn btn-ghost btn-sm" type="button" @click="refresh">{{ catalogMediaText('retry') }}</button></ArchiveStatePanel>
          <ArchiveStatePanel v-if="!result && loading" compact kind="loading" class="catalog-media-loading" :title="catalogMediaText('opening')" />
          <div v-if="result?.items.length" ref="sampleGrid" class="catalog-media-grid">
            <button v-for="item in result.items" :key="item.kind + ':' + item.id" class="catalog-sample-card" type="button" :disabled="loading || !!error" :aria-pressed="selectedImageId === showcaseItem(item).id" :aria-label="catalogMediaText('view', { title: item.title })" @click="selectSample(item, $event)">
              <span class="catalog-sample-image">
                <RuntimeImage v-if="thumbUrl(showcaseItem(item).id)" :src="thumbUrl(showcaseItem(item).id)" v-slot="{ image, loaded, failed }"><img v-if="image.src && !failed" v-bind="image" loading="lazy" alt="" class="catalog-media-image" :class="{ 'is-ready': loaded, 'is-mature': (entryFor(showcaseItem(item).id)?.rating ?? item.rating) === 'R18' && !showAdultImages }" /><span v-if="!loaded" class="catalog-sample-empty"><ArchiveIcon name="image" />{{ failed ? catalogMediaText('unavailable') : catalogMediaText('reading') }}</span></RuntimeImage>
                <span v-else class="catalog-sample-empty"><ArchiveIcon name="image" />{{ manifestLoading ? catalogMediaText('reading') : catalogMediaText('pending') }}</span>
              </span>
              <span class="catalog-sample-copy"><strong>{{ item.title }}</strong><small>{{ characterNames[item.characterId] || catalogMediaText('unnamed') }} · {{ item.kind === 'blueprint' ? catalogMediaText('blueprint') : catalogMediaText('storyShort') }}</small></span>
            </button>
          </div>
          <ArchiveStatePanel v-if="!loading && !error && !result?.items.length" compact :kind="hasFilters ? 'filtered' : 'empty'" :title="hasFilters ? catalogMediaText('noMatch') : catalogMediaText('empty')"><button v-if="hasFilters" class="btn btn-ghost btn-sm" type="button" @click="resetFilters">{{ catalogMediaText('clear') }}</button></ArchiveStatePanel>
          <StudioPagination v-model="page" :pages="totalPages" :disabled="loading" :label="catalogMediaText('pages')" />
        </section>
        <section ref="previewPane" v-content-motion:fade="selectedImageId" class="catalog-media-detail" tabindex="-1" :aria-label="catalogMediaText('current')">
          <template v-if="selectedImageId">
            <p class="catalog-media-eyebrow">{{ selectedSample?.type === 'popular' ? catalogMediaText('characterBlueprint') : catalogMediaText('story') }} · {{ characterNames[selectedSample?.char ?? ''] || catalogMediaText('unnamed') }}</p>
            <h3>{{ selectedImageTitle }}</h3>
            <div class="catalog-actions"><button class="btn btn-primary" type="button" :disabled="uploadBusy || manifestLoading || !!manifestError" @click="pickShowcase"><ArchiveIcon name="upload" />{{ uploadBusy ? catalogMediaText('saving') : hasShowcase(selectedImageId) ? catalogMediaText('replace') : catalogMediaText('uploadFirst') }}</button></div>
            <div class="catalog-media-canvas"><RuntimeImage v-if="showcaseUrl" :src="showcaseUrl" v-slot="{ image, loaded, failed }" @error="onShowcaseMissing"><img v-if="image.src && !failed" v-bind="image" :alt="selectedImageTitle" class="catalog-media-image" :class="{ 'is-ready': loaded }" /><span v-if="!loaded" role="status">{{ failed ? catalogMediaText('reupload') : catalogMediaText('openingImage') }}</span></RuntimeImage><span v-else>{{ manifestLoading ? catalogMediaText('readingSample') : catalogMediaText('addHint') }}</span></div>
            <p class="catalog-note">{{ catalogMediaText('formats') }}</p>
          </template>
          <div v-else class="catalog-media-empty"><ArchiveIcon name="gallery" /><h3>{{ catalogMediaText('choose') }}</h3></div>
          <input ref="showcaseFileEl" hidden type="file" accept="image/png,image/jpeg,image/webp" @change="onShowcasePicked" />
        </section>
      </div>
    </template>
    <template v-else>
      <header class="catalog-media-intro"><h2>{{ catalogMediaText('cover') }}</h2></header>
      <div class="catalog-hero-grid"><button v-for="hero in homeHeroes" :key="hero.id" class="catalog-hero-card" type="button" :aria-pressed="selectedHeroId === hero.id" @click="previewHero(hero)"><span class="catalog-hero-art"><RuntimeImage :src="hero.image" v-slot="{ image, loaded, failed }"><img v-if="image.src && !failed" v-bind="image" :alt="catalogMediaText('homeCover', { title: hero.title })" class="catalog-media-image" :class="{ 'is-ready': loaded }" /><ArchiveIcon v-if="!loaded" name="image" /></RuntimeImage></span><span class="catalog-hero-copy"><strong>{{ hero.title }}</strong><small>{{ hero.updatedAt ? catalogMediaText('customCover', { updatedAt: hero.updatedAt }) : catalogMediaText('defaultCover') }}</small></span></button></div>
      <section v-if="selectedHeroId" v-content-motion:fade="selectedHeroId" class="catalog-hero-editor"><div class="catalog-media-canvas"><RuntimeImage :src="heroUrl" v-slot="{ image, loaded, failed }"><img v-if="image.src && !failed" v-bind="image" :alt="catalogMediaText('coverPreview', { selectedHeroTitle })" class="catalog-media-image" :class="{ 'is-ready': loaded }" /><span v-if="!loaded" role="status">{{ failed ? catalogMediaText('coverFailed') : catalogMediaText('openingCover') }}</span></RuntimeImage></div><div><h3>{{ catalogMediaText('currentCover', { selectedHeroTitle }) }}</h3><div class="catalog-actions"><button class="btn btn-primary" type="button" :disabled="uploadBusy" @click="pickHero">{{ uploadBusy ? catalogMediaText('saving') : catalogMediaText('replaceCover') }}</button><button class="btn btn-ghost" type="button" :disabled="uploadBusy" @click="resetHero">{{ catalogMediaText('restore') }}</button></div></div></section>
      <input ref="heroFileEl" hidden type="file" accept="image/png,image/jpeg,image/webp" @change="onHeroPicked" />
    </template>
    </div>
    <p class="catalog-media-feedback" role="status" aria-live="polite" :class="{ 'catalog-error': showcaseError }">{{ showcaseFeedback }}</p>
  </section>
</template>
<script setup lang="ts">
import { catalogMediaText } from '@/i18n/catalogMedia'

import { computed, nextTick, onMounted, ref, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioPagination from '@/components/ui/StudioPagination.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import { showcaseItem, useCatalogMedia, useSceneShowcaseUpload, type ShowcaseSceneItem } from '@/composables/scene/useSceneShowcaseUpload'
import type { CatalogRecord, CatalogSummary } from '@/api/catalogApi'
import { recordTitle } from '@/composables/scene/catalogFields'
import { scrollBehavior } from '@/utils/motionPreference'
const props = defineProps<{ record: CatalogRecord | null; characterNames: Record<string, string> }>()
const mode = ref<'samples' | 'covers'>('samples'), previewPane = ref<HTMLElement | null>(null), selectedSample = ref<ShowcaseSceneItem | null>(null)
const mediaLibrary = ref<HTMLElement | null>(null), sampleGrid = ref<HTMLElement | null>(null)
const showAdultImages = ref(false)
const { kind, search, character, rating, page, result, listScope, loading, error, totalPages, load } = useCatalogMedia(() => mode.value === 'samples')
const hasFilters = computed(() => Boolean(search.value || character.value || rating.value || kind.value !== 'media'))
function resetFilters() {
  mediaLibrary.value?.focus({ preventScroll: true })
  search.value = ''; character.value = ''; rating.value = ''; kind.value = 'media'
}
watch(listScope, () => { if (sampleGrid.value) sampleGrid.value.scrollTop = 0 }, { flush: 'post' })
const { showcaseUrl, onShowcaseMissing, uploadBusy, pickShowcase, showcaseFileEl, onShowcasePicked, homeHeroes, selectedHeroId, selectedHeroTitle, previewHero, heroUrl, pickHero, resetHero, heroFileEl, onHeroPicked, showcaseFeedback, showcaseError, previewImage, selectedImageId, selectedImageTitle, entryFor, thumbUrl, hasShowcase, manifestLoading, manifestError, loadShowcaseManifest } = useSceneShowcaseUpload({ mode: () => mode.value, errorMessage: (e, fallback) => e instanceof Error ? e.message : fallback })
async function selectSample(item: CatalogSummary, event: MouseEvent) {
  const origin = event.currentTarget, keyboard = event.detail === 0 && document.activeElement === origin
  const selected = showcaseItem(item)
  selectedSample.value = selected; previewImage(selected)
  await nextTick()
  if (window.innerWidth < 1100 && mode.value === 'samples' && selectedImageId.value === selected.id && previewPane.value?.isConnected) {
    if (keyboard && document.activeElement === origin) previewPane.value.focus({ preventScroll: true })
    previewPane.value.scrollIntoView({ block: 'start', behavior: keyboard ? 'instant' : scrollBehavior() })
  }
}
function refresh() {
  if (mediaLibrary.value?.contains(document.activeElement)) mediaLibrary.value.focus({ preventScroll: true })
  void load(); void loadShowcaseManifest().catch(() => {})
}
onMounted(() => {
  const record = props.record
  if (record && ['scene', 'blueprint'].includes(record.kind)) {
    const data = record.data as Record<string, unknown>
    const item = showcaseItem({ ...record, title: recordTitle(record), characterId: String(data.char || data.characterId || ''), rating: String(data.rating || (data.adult ? 'R18' : 'All')) })
    selectedSample.value = item; previewImage(item)
  }
})
</script>

<style>
.catalog-media-tabs { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); margin-bottom:var(--s-4); }
.catalog-media-tabs .catalog-media-refresh { margin-left:auto; }
.catalog-media-tabs button { display:flex; align-items:center; gap:var(--s-2); min-height:var(--control-height-sm); padding:var(--s-2) var(--s-3); border:0; border-radius:var(--r-pill); background:transparent; color:var(--text-secondary); font:500 var(--fs-label) var(--font-sans); cursor:pointer; }
.catalog-media-tabs button[aria-pressed="true"] { color:var(--text-primary); }
.catalog-media-intro { display:flex; align-items:center; justify-content:space-between; gap:var(--s-4); margin-bottom:var(--s-5); }
.catalog-media-intro h2 { margin:0; font-size:var(--fs-title-sm); font-weight:500; }
.catalog-media-filters { display:grid; grid-template-columns:minmax(210px,1.5fr) repeat(3,minmax(130px,1fr)); gap:var(--s-3); margin-bottom:var(--s-4); align-items:center; }
.catalog-media-workspace { display:grid; grid-template-columns:minmax(0,1.35fr) minmax(290px,1fr); gap:var(--s-5); align-items:stretch; }
.catalog-media-count { color:var(--text-secondary); font-size:var(--fs-label-xs); margin:0 0 var(--s-3); }
.catalog-media-library { display:flex; flex-direction:column; min-width:0; min-height:0; }
.catalog-media-library:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.catalog-media-library>.catalog-media-loading { min-height:320px; }
.catalog-sample-card:disabled { color:var(--text-disabled); cursor:progress; }
.catalog-sample-card:disabled .catalog-sample-copy small { color:var(--text-disabled); }
.catalog-media-grid { flex:1 1 auto; display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); grid-auto-rows:max-content; align-content:start; align-items:start; gap:var(--s-3); min-height:0; max-height:min(calc(50dvh - var(--s-2)),720px); overflow:auto; overscroll-behavior:contain; padding-right:var(--s-1); }
.catalog-media-library > .studio-pagination { flex-shrink:0; padding-top:var(--s-3); margin-top:var(--s-2); border-top:1px solid var(--border-soft); }
.catalog-media-sensitive-switch { display:flex; align-items:center; gap:var(--s-2); color:var(--text-secondary); font-size:var(--fs-body-sm); margin:0 0 var(--s-3); }
.catalog-sample-card { min-width:0; overflow:hidden; padding:0; text-align:left; border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-deep); color:var(--text-primary); font:inherit; cursor:pointer; }
.catalog-sample-card[aria-pressed="true"] { border-color:var(--border-strong); background:var(--bg-elevated); box-shadow:var(--selection-shadow); }
.catalog-sample-image { position:relative; display:flex; aspect-ratio:4/3; background:var(--bg-hover); overflow:hidden; }
.catalog-sample-image img { position:absolute; inset:0; display:block; width:100%; height:100%; object-fit:cover; }
.catalog-media-image { opacity:0; transition:opacity var(--motion-surface) var(--ease-out); }
.catalog-media-image.is-ready { opacity:1; }
.catalog-sample-empty { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:var(--s-2); width:100%; color:var(--text-secondary); font-size:var(--fs-label-xs); }
.catalog-sample-empty>.archive-icon { width:26px; height:26px; }
.catalog-sample-copy { display:grid; gap:var(--s-2); padding:var(--s-3); }
.catalog-sample-copy strong { font-size:var(--fs-body-sm); font-weight:500; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; line-height:1.4; }
.catalog-sample-copy small { color:var(--text-secondary); font-size:var(--fs-label-xs); overflow-wrap:anywhere; }
.catalog-media-detail { min-width:0; padding-left:var(--s-5); border-left:1px solid var(--border-soft); scroll-margin-block:calc(var(--desktop-chrome-height,0px) + var(--app-navigation-height,80px) + var(--s-4)); }
.catalog-media-detail:focus-visible { outline:2px solid var(--focus-color); outline-offset:4px; border-radius:var(--r-md); }
.catalog-media-eyebrow { color:var(--text-secondary); font-size:var(--fs-label-xs); margin:0 0 var(--s-2); }
.catalog-media-detail h3,.catalog-hero-editor h3 { font-size:var(--fs-title-sm); font-weight:500; margin:0 0 var(--s-4); overflow-wrap:anywhere; }
.catalog-media-canvas { display:grid; grid-template:minmax(0,1fr)/minmax(0,1fr); place-items:center; aspect-ratio:4/3; min-height:250px; max-height:510px; border:1px solid var(--border-soft); background:radial-gradient(ellipse at 20% 0,var(--accent-soft),transparent 60%),var(--bg-deep); border-radius:var(--r-lg); overflow:hidden; margin-bottom:var(--s-4); }
.catalog-media-canvas>* { grid-area:1/1; }
.catalog-media-canvas img { display:block; width:100%; height:100%; min-height:0; object-fit:contain; }
.catalog-media-canvas>span { padding:var(--s-6); color:var(--text-secondary); font-size:var(--fs-body-sm); text-align:center; }
.catalog-media .is-mature { filter:blur(18px); }
.catalog-media-empty { display:grid; justify-items:center; align-content:center; min-height:400px; text-align:center; gap:var(--s-3); }
.catalog-media-empty>.archive-icon { width:42px; height:42px; color:var(--accent); --icon-stroke:var(--icon-stroke-xl); }
.catalog-media-empty h3 { font-size:var(--fs-body); font-weight:500; margin:0; }
.catalog-media-feedback { color:var(--text-secondary); font-size:var(--fs-body-sm); line-height:1.8; margin:var(--s-4) 0 0; }
.catalog-media-feedback.catalog-error { color:var(--danger); }
.catalog-hero-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:var(--s-4); max-width:800px; margin-bottom:var(--s-6); }
.catalog-hero-card { display:flex; padding:0; overflow:hidden; min-width:0; border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-deep); color:var(--text-primary); text-align:left; font:inherit; cursor:pointer; }
.catalog-hero-card[aria-pressed="true"] { border-color:var(--border-strong); background:var(--bg-elevated); box-shadow:var(--selection-shadow); }
.catalog-hero-art { position:relative; display:grid; place-items:center; flex:0 0 42%; height:130px; background:var(--bg-hover); color:var(--text-secondary); }
.catalog-hero-art img { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; object-position:96% 18%; }
.catalog-hero-copy { display:flex; flex-direction:column; justify-content:center; gap:var(--s-2); padding:var(--s-4); }
.catalog-hero-card strong { font-size:var(--fs-body); font-weight:500; }
.catalog-hero-card small { color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:1.8; }
.catalog-hero-editor { display:grid; grid-template-columns:minmax(240px,420px) minmax(0,1fr); gap:var(--s-6); align-items:center; }
.catalog-hero-editor .catalog-media-canvas { aspect-ratio:16/9; min-height:0; }
@media(max-width:1380px) { .catalog-media-filters { grid-template-columns:repeat(2,minmax(0,1fr)); } .catalog-media-grid { grid-template-columns:repeat(2,minmax(0,1fr)); } .catalog-media-workspace { gap:var(--s-4); } .catalog-media-detail { padding-left:var(--s-4); } }
@media(max-width:1100px) { .catalog-media-workspace { grid-template-columns:minmax(0,1fr); } .catalog-media-grid { flex:initial; min-height:0; max-height:55dvh; grid-template-columns:repeat(4,minmax(0,1fr)); } .catalog-media-library>.catalog-media-loading { min-height:min(320px,55dvh); } .catalog-media-detail { border-left:0; border-top:1px solid var(--border-soft); padding:var(--s-5) 0 0; } .catalog-media-canvas { max-width:600px; } .catalog-hero-editor { gap:var(--s-4); } }
@media(max-width:820px) { .catalog-media-intro { align-items:flex-start; } .catalog-media-grid { grid-template-columns:repeat(3,minmax(0,1fr)); } .catalog-hero-editor { grid-template-columns:minmax(0,1fr); } .catalog-hero-grid { grid-template-columns:minmax(0,1fr); } }
</style>
