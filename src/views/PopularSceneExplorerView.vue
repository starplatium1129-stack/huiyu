<template>
  <article class="page library-page popular-scene-library" :style="[characterAtmosphereStyle, { '--character-ornament': portraitPalette.accent }]">
    <header class="library-header" data-route-arrive>
      <div class="library-heading-copy">
        <h1 class="page-title" data-screentone-furniture>{{ popularScenesText('title') }}</h1>
        <p class="popular-invitation">{{ popularScenesText('invitation') }}</p>
      </div>
      <CharacterContextNav :character-id="selectedId" active="scenes" />
    </header>
    <div class="library-layout">
      <BrowsingCharacterDirectory :items="directoryItems" :selected-id="selectedId" @select="selectCharacter" />
      <div ref="sceneContent" class="library-detail" tabindex="-1" role="region" :aria-label="popularScenesText('scenesOf', { value: selectedCharacterName || popularScenesText('current') })" :aria-busy="loading">
    <section class="pop-hero" data-route-arrive v-content-motion:fade="selectedId" :aria-label="popularScenesText('currentScenes')">
      <figure v-if="selectedCharacter" class="pop-character-art">
        <RuntimeImage :src="portraitSrc(selectedId)" v-slot="{ image, loaded, failed }">
          <img v-if="image.src && !failed" v-bind="image" :alt="selectedCharacterName" decoding="async" :class="{ 'pop-character-ready': loaded || isPortraitWarmed(image.src) }" />
          <ArchiveIcon v-if="!loaded && !isPortraitWarmed(image.src)" class="pop-character-placeholder" name="image" />
        </RuntimeImage>
      </figure>
      <div class="pop-hero-copy">
        <div class="page-kicker">{{ franchiseLabel(franchiseKey(selectedCharacter?.franchise || '')) }}</div>
        <h2>{{ selectedCharacterName || popularScenesText('choose') }}</h2>
        <p v-if="characterJpOrnament" class="pop-hero-jp" :lang="characterJpLang">{{ characterJpOrnament }}</p>
        <p v-if="selectedCharacter" class="pop-hero-note">{{ characterChapterQuote }}</p>
      </div>
      <p class="pop-hero-stat" :aria-label="popularScenesText('stats')"><strong v-if="!loading && !loadError"><StudioRollingNumber :value="totalScenes" /></strong><span>{{ loading ? popularScenesText('organizing') : loadError ? popularScenesText('unavailable') : popularScenesText('available') }}</span></p>
    </section>

    <ArchiveStatePanel v-if="(loading && !hasLoadedContent) || (samplesPending && ratingFilter !== 'all')" kind="loading" heading-level="h3" :character="selectedId" :title="popularScenesText('loading')" />
    <ArchiveStatePanel v-else-if="loadError" kind="error" heading-level="h3" :character="selectedId" :title="popularScenesText('failed')" :message="loadError">
      <button class="btn btn-primary" type="button" @click="retryScenes">{{ popularScenesText('reload') }}</button>
    </ArchiveStatePanel>

    <div v-else class="pop-content" :class="{ 'is-revalidating': showSwitchPending }" data-route-arrive v-content-motion:up="true">
      <div class="browse-toolbar pop-toolbar" data-fluid-glass="regular" data-liquid-only v-glass-optics>
        <div class="pop-toolbar-row">
          <StudioSearch v-model="query" class="pop-search-field" id="popularSceneSearch" :label="popularScenesText('search')" :placeholder="popularScenesText('searchHint')" />
          <div class="pop-rating-filters studio-segments studio-segments--compact" data-fluid-glass role="group" :aria-label="popularScenesText('rating')">
            <AnimatedSelection />
            <button v-for="r in RATING_OPTS" :key="r.v" type="button" class="pop-rating-pill"
              :aria-pressed="ratingFilter === r.v"
              @click="ratingFilter = r.v">{{ r.v === 'all' ? popularScenesText('allRatings') : r.v === 'All' ? popularScenesText('allAges') : r.l }}</button>
          </div>
        </div>
        <div class="pop-cats studio-segments studio-segments--compact" data-fluid-glass role="group" :aria-label="popularScenesText('category')">
          <AnimatedSelection />
          <button v-for="cat in categories" :key="cat.id" type="button" class="pop-cat"
            :aria-pressed="category === cat.id"
            @click="category = cat.id">{{ cat.id === 'all' ? popularScenesText('allCategories') : cat.id === adultCategoryId ? popularScenesText('adult') : cat.label }}<em>{{ cat.count }}</em></button>
        </div>
      </div>
      <div class="pop-results-bar">
        <span class="pop-count" role="status"><strong><StudioRollingNumber :value="paged.length" /></strong><template v-if="filteredCountParts">{{ filteredCountParts.before }}<StudioRollingNumber :value="filteredCountParts.value" />{{ filteredCountParts.after }}</template><template v-else>{{ filteredCountText }}</template></span>
        <button v-if="query.trim() || category !== 'all' || ratingFilter !== 'all'" class="btn btn-quiet btn-sm" type="button" @click="resetFilters">{{ popularScenesText('clear') }}</button>
        <StudioTooltip :content="popularScenesText('adultHint')">
          <span class="pop-count mature-hint" tabindex="0">{{ popularScenesText('adultCount', { adultCount }) }}</span>
        </StudioTooltip>
      </div>

      <ArchiveStatePanel v-if="filtered.length === 0" compact heading-level="h3" :character="selectedId" :kind="pool.length ? 'filtered' : 'empty'"
        :title="pool.length ? popularScenesText('noMatches') : popularScenesText('empty')">
        <button v-if="pool.length" class="btn btn-ghost" type="button" @click="resetFilters">{{ popularScenesText('reset') }}</button>
      </ArchiveStatePanel>

      <ArchiveStatePanel v-if="assetsError" compact heading-level="h3" :character="selectedId" kind="error" :title="popularScenesText('samplesUnavailable')" :message="assetsError">
        <button class="btn btn-ghost btn-sm" type="button" :disabled="assetsLoading" @click="retryAssets">{{ popularScenesText('reloadSamples') }}</button>
      </ArchiveStatePanel>
      <!-- 场景卡片网格 -->
      <div ref="listRoot" class="pop-grid is-virtual">
        <GalleryVirtualRows :rows="popularRows" :ratio-of="previewRatio" :enabled="paged.length > 24" :defer-offscreen="paged.length > 16">
        <template #default="{ item: blueprint }">
        <article class="pop-card"
          data-reveal :data-reveal-key="`bp:${blueprint.id}`"
          :class="{ adult: blueprint.adult }" :data-blueprint-id="blueprint.id" :data-card-id="blueprint.id" :data-list-key="blueprint.id"
          :style="{ '--scene-preview-ratio': previewRatio(blueprint) }">
          <!-- 样张缩略图：与灵感场景一致的真实样张预览；仅角色专属蓝图有样张 -->
          <ShowcasePreviewSource v-if="thumbSrc(blueprint)" :src="thumbSrc(blueprint)" :full-src="imageUrl(showcaseId(blueprint))" responsive-landscape v-slot="{ image, loaded, failed, preview, previewReady }" @load="measurePreview(blueprint, $event)">
          <button class="pop-thumb" :class="{ 'is-missing': failed, 'is-r18': visibleSampleRating(blueprint) === 'R18' }" type="button"
            :aria-label="popularScenesText('viewScene', { title: localizeBlueprintTitle(blueprint.id, blueprint.title) })" @click="openPreview(blueprint, $event)">
            <span class="pop-thumb-skeleton" :class="{ visible: !loaded && !failed }" aria-hidden="true"></span>
            <img v-if="image.src" v-bind="image" alt="" :loading="popularEager.has(blueprint.id) ? 'eager' : 'lazy'" :fetchpriority="popularEager.has(blueprint.id) ? undefined : 'low'" decoding="async"
              :class="{
                'pop-thumb-r18': visibleSampleRating(blueprint) === 'R18',
                'pop-thumb-missing': failed,
                'pop-thumb-ready': loaded,
              }" />
            <img v-if="preview.src && !failed" v-bind="preview" alt="" aria-hidden="true" decoding="async" draggable="false"
              :class="{ 'pop-thumb-r18': visibleSampleRating(blueprint) === 'R18', 'pop-thumb-ready': previewReady }" />
            <SensitivePreviewVeil v-if="visibleSampleRating(blueprint) === 'R18' && image.src && !failed"
              :src="image.src" :crossorigin="image.crossorigin" />
            <span v-if="failed" class="pop-preview-missing"><ArchiveIcon name="gallery" /><strong>{{ popularScenesText('imageUnavailable') }}</strong></span>
            <span v-else-if="visibleSampleRating(blueprint) === 'R18'" class="pop-thumb-hint"><strong>R18</strong><span>{{ popularScenesText('hover') }}</span></span>
          </button>
          </ShowcasePreviewSource>
          <div v-else class="pop-thumb is-missing"><span class="pop-preview-missing"><ArchiveIcon name="gallery" /><strong>{{ assetsLoading ? popularScenesText('loadingImage') : assetsError ? popularScenesText('imageUnavailable') : popularScenesText('noSample') }}</strong></span></div>
          <div class="pop-card-body">
            <div class="pop-card-category"><span>{{ localizeSceneCategory(blueprint.category) }}</span><span v-if="visibleSampleRating(blueprint) !== 'All'" class="pop-rating" :class="'rating-' + visibleSampleRating(blueprint)">{{ visibleSampleRating(blueprint) }}</span></div>
            <header class="pop-card-head"><h3>{{ localizeBlueprintTitle(blueprint.id, blueprint.title) }}</h3></header>
            <p v-if="blueprint.description" class="pop-card-excerpt">{{ displayBlueprintDescription(blueprint) }}</p>
            <div class="pop-meta"><span>{{ blueprintContext(blueprint).text }}</span><span>{{ timeLabel(blueprint.timeOfDay) }}</span><span v-if="outfitLabel(blueprint)">{{ outfitLabel(blueprint) }}</span></div>
            <footer>
              <RouterLink class="btn btn-primary pop-draw-action" :to="drawUrl(blueprint)"><ArchiveIcon name="spark" />{{ popularScenesText('draw') }}</RouterLink>
            </footer>
            <details class="pop-scene-details" :open="openDetails.has(blueprint.id)" @toggle="setDetailsOpen(blueprint.id, $event)">
              <StudioDisclosureSummary>{{ popularScenesText('details') }}</StudioDisclosureSummary>
              <div v-if="visitedDetails.has(blueprint.id)" data-disclosure-content>
              <p v-if="blueprint.description" class="pop-full-description">{{ displayBlueprintDescription(blueprint) }}</p>
              <dl class="pop-decision">
                <div v-if="outfitLabel(blueprint)"><dt>{{ popularScenesText('outfit') }}</dt><dd>{{ outfitLabel(blueprint) }}</dd></div>
                <div><dt>{{ popularScenesText('camera') }}</dt><dd>{{ shotLabel(blueprint) }}</dd></div>
                <div><dt>{{ popularScenesText('light') }}</dt><dd>{{ lightLabel(blueprint) }}</dd></div>
                <div><dt>{{ popularScenesText('color') }}</dt><dd>{{ moodLabel(blueprint) }}</dd></div>
                <div><dt>{{ popularScenesText('canvas') }}</dt><dd>{{ blueprint.recommendedSize.replace('x', '×') }}</dd></div>
                <div v-if="blueprint.adult && artistLabel(blueprint)" class="pop-artist"><dt>{{ popularScenesText('artist') }}</dt><dd>{{ artistLabel(blueprint) }}</dd></div>
              </dl>
              </div>
            </details>
          </div>
          <CardEdgeLight />
        </article>
        </template>
        </GalleryVirtualRows>
      </div>
      <div v-if="paged.length < filtered.length" ref="loadSentinel" class="tw:mt-s-5 tw:text-center">
        <button class="btn btn-ghost" type="button" @click="loadMore">{{ popularScenesText('more') }}</button>
      </div>
    </div>
      </div>
    </div>
    <SceneArtworkViewer ref="previewViewer" v-model="previewId" :items="previewId ? previewItems : []" :source-image="previewSource" @after-close="previewBlueprint = null">
      <template v-if="previewBlueprint" #info>
        <div class="viewer-meta">{{ selectedCharacterName }} · {{ localizeSceneCategory(previewBlueprint.category) }} · {{ timeLabel(previewBlueprint.timeOfDay) }}</div>
        <section class="viewer-section"><h3>{{ popularScenesText('setting') }}</h3><p class="viewer-story">{{ displayBlueprintDescription(previewBlueprint) }}</p></section>
        <dl class="viewer-record">
          <div v-if="blueprintContext(previewBlueprint).source === 'location'"><dt>{{ popularScenesText('place') }}</dt><dd>{{ blueprintContext(previewBlueprint).text || popularScenesText('unspecified') }}</dd></div>
          <div v-if="outfitLabel(previewBlueprint)"><dt>{{ popularScenesText('outfit') }}</dt><dd>{{ outfitLabel(previewBlueprint) }}</dd></div>
          <div><dt>{{ popularScenesText('camera') }}</dt><dd>{{ shotLabel(previewBlueprint) }}</dd></div>
          <div><dt>{{ popularScenesText('light') }}</dt><dd>{{ lightLabel(previewBlueprint) }}</dd></div>
          <div><dt>{{ popularScenesText('color') }}</dt><dd>{{ moodLabel(previewBlueprint) }}</dd></div>
          <div><dt>{{ popularScenesText('canvas') }}</dt><dd>{{ previewBlueprint.recommendedSize.replace('x', '×') }}</dd></div>
          <div v-if="previewBlueprint.adult && artistLabel(previewBlueprint)"><dt>{{ popularScenesText('artist') }}</dt><dd>{{ artistLabel(previewBlueprint) }}</dd></div>
        </dl>
        <div class="viewer-actions" :style="characterAtmosphereStyle"><RouterLink class="btn btn-primary pop-viewer-draw" :to="drawUrl(previewBlueprint)"><ArchiveIcon name="spark" />{{ popularScenesText('draw') }}</RouterLink></div>
      </template>
    </SceneArtworkViewer>
  </article>
</template>

<script setup lang="ts">
import { shotLabel, lightLabel, moodLabel, timeLabel } from '@/components/scene/popularSceneLabels'
import { popularScenesText } from '@/i18n/popularScenes'

import CharacterContextNav from '@/components/library/CharacterContextNav.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import ShowcasePreviewSource from '@/components/showcase/ShowcasePreviewSource.vue'
import SensitivePreviewVeil from '@/components/visual/SensitivePreviewVeil.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import CardEdgeLight from '@/components/visual/CardEdgeLight.vue'
import SceneArtworkViewer from '@/components/scene/SceneArtworkViewer.vue'
import { useListTransition } from '@/composables/useListTransition'
import { useScrollReveal } from '@/composables/useScrollReveal'
import { useBrowseSearch } from '@/composables/useBrowseSearch'

import { popularPortraitSrc } from '@/utils/popularPortraitSource'
import { isPortraitWarmed, warmCharacterPortraits } from '@/components/library/CharacterPortrait.vue'
import { resolveRuntimeUrl } from '@/platform/runtimeUrl'
import { ref, shallowRef, computed, defineAsyncComponent, nextTick, onActivated, onDeactivated, onUnmounted, watch } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter, type LocationQueryRaw } from 'vue-router'
import { useSceneStore } from '@/stores/sceneStore'
import type { SceneBlueprint } from '@/utils/popularContent'
import {
  adultCategoryId, popularCategoryId, RATING_OPTS,
  artistLabel,
  blueprintContext,
  buildPopularCategories,
  displayBlueprintDescription,
  sampleRatingOf,
} from '@/utils/popularScenePresentation'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioRollingNumber from '@/components/ui/StudioRollingNumber.vue'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'
import { characterParticleTheme } from '@/utils/characterTheme'
import { useCharacterAtmosphere } from '@/composables/useCharacterAtmosphere'
import { franchiseLabel, franchiseKey } from '@/utils/franchiseLabel'
import { catalogShowcaseId } from '@/utils/showcaseManifest'
import { useShowcaseAssets } from '@/composables/scene/useShowcaseAssets'
import { useBlueprintOutfitNames } from '@/composables/scene/useCharacterBlueprints'
import {
  localizeBlueprintLocation, localizeBlueprintTitle, localizeCharacterName,
  localizeOutfitName, localizeSceneCategory,
} from '@/i18n/dataDisplay'
import { uiLocale } from '@/i18n/runtime'
import { buildMasonryGroups, useMasonryColumns } from '@/composables/gallery/useGalleryListMotion'

const BrowsingCharacterDirectory = defineAsyncComponent(() => import('@/components/library/BrowsingCharacterDirectory.vue'))
const GalleryVirtualRows = defineAsyncComponent(() => import('@/components/gallery/GalleryVirtualRows.vue'))
const route = useRoute()
const router = useRouter()
const inLibrary = computed(() => route.path === '/popular-scenes')
const sceneStore = useSceneStore()
const { entryFor, thumbUrl, imageUrl, thumbDimensions, initialLoading: samplesPending, loading: assetsLoading, error: assetsError, reload: reloadAssets } = useShowcaseAssets()

const loadError = ref('')
const sceneContent = ref<HTMLElement | null>(null)
function retryScenes() {
  sceneContent.value?.focus({ preventScroll: true })
  void init()
}
function retryAssets() {
  sceneContent.value?.focus({ preventScroll: true })
  void reloadAssets().catch(() => {})
}
const routeFilters = () => ({ q: typeof route.query.q === 'string' ? route.query.q : '',
  category: typeof route.query.category === 'string' ? route.query.category : 'all',
  rating: RATING_OPTS.find(option => option.v === route.query.rating)?.v ?? 'all' })
const openingFilters = routeFilters()
const { query, settledQuery, restoreQuery } = useBrowseSearch(openingFilters.q)
const category = ref(openingFilters.category)
const ratingFilter = ref(openingFilters.rating)
type RouteFilters = ReturnType<typeof routeFilters>
function sameFilters(a: RouteFilters, b: RouteFilters) {
  return a.q === b.q && a.category === b.category && a.rating === b.rating
}
let pendingRouteWrite: RouteFilters | null = null
watch(routeFilters, filters => {
  if (!inLibrary.value) return
  if (pendingRouteWrite && sameFilters(pendingRouteWrite, filters)) return
  pendingRouteWrite = null
  restoreQuery(filters.q); category.value = filters.category; ratingFilter.value = filters.rating
}, { flush: 'sync' })
watch([settledQuery, category, ratingFilter], () => {
  if (!inLibrary.value) return
  const filters = { q: settledQuery.value, category: category.value, rating: ratingFilter.value }
  if (sameFilters(filters, routeFilters())) return
  const next = { ...route.query }
  if (filters.q) next.q = filters.q; else delete next.q
  if (filters.category !== 'all') next.category = filters.category; else delete next.category
  if (filters.rating !== 'all') next.rating = filters.rating; else delete next.rating
  pendingRouteWrite = filters
  void router.replace({ query: next, hash: route.hash }).catch(() => {}).finally(() => {
    if (pendingRouteWrite === filters) pendingRouteWrite = null
  })
})

const characters = computed(() => sceneStore.directoryCharacters)
// KeepAlive still sees the next page's query. Only this route owns the selection:
// falling back to the first character on leave would discard the expanded list.
const requestedCharacter = computed<string | undefined>(previous => {
  if (!inLibrary.value) return previous
  const id = route.query.character
  return typeof id === 'string' ? id : undefined
})
const selectedCharacter = computed(() => {
  const id = requestedCharacter.value
  return (id && characters.value.find(character => character.id === id)) || characters.value[0]
})
const selectedId = computed(() => selectedCharacter.value?.id ?? '')
const selectedCharacterName = computed(() => selectedCharacter.value ? localizeCharacterName(selectedCharacter.value.id, selectedCharacter.value.displayName) : '')
const loading = ref(!sceneStore.hasBlueprintCharacter(selectedId.value))

function portraitSrc(id: string) { return popularPortraitSrc(id, sceneStore.version || 3) }
const directoryItems = computed(() => characters.value.map(character => ({
  id: character.id,
  name: localizeCharacterName(character.id, character.displayName),
  source: character.franchise,
  aliases: [character.displayName, ...(character.aliases ?? [])],
  image: portraitSrc(character.id),
})))

// Keep the shared character palette on the chapter ornament without a particle canvas.
const portraitPalette = computed(() => characterParticleTheme(selectedId.value, selectedCharacter.value?.franchise))
const characterAtmosphereStyle = useCharacterAtmosphere(
  () => selectedId.value,
  () => selectedId.value ? [{ id: selectedId.value, accent_color: portraitPalette.value.accent }] : [],
)
const rawPool = computed(() => sceneStore.blueprintsForCharacter(selectedId.value))
const retainedPool = shallowRef<SceneBlueprint[]>([])
const hasLoadedContent = ref(rawPool.value.length > 0)
watch([rawPool, loading], ([nextPool, isLoading]) => {
  if (!isLoading) {
    retainedPool.value = nextPool
    if (nextPool.length > 0 || selectedId.value) hasLoadedContent.value = true
  } else if (nextPool.length > 0) {
    retainedPool.value = nextPool
    hasLoadedContent.value = true
  }
}, { immediate: true, flush: 'sync' })
const pool = computed(() => (loading.value && !rawPool.value.length && hasLoadedContent.value ? retainedPool.value : rawPool.value))
const showSwitchPending = ref(false)
watch(loading, (pending, _, onCleanup) => {
  showSwitchPending.value = false
  if (!pending || !hasLoadedContent.value) return
  const timer = setTimeout(() => { showSwitchPending.value = true }, 200)
  onCleanup(() => clearTimeout(timer))
}, { immediate: true, flush: 'sync' })
watch(selectedId, id => {
  if (id) warmCharacterPortraits([resolveRuntimeUrl(portraitSrc(id))])
}, { immediate: true })
const outfitName = useBlueprintOutfitNames(() => inLibrary.value && pool.value.some(bp => bp.outfitId) ? selectedId.value : '')
function outfitLabel(blueprint: SceneBlueprint | null): string {
  if (!blueprint?.outfitId) return ''
  return localizeOutfitName(selectedId.value, blueprint.outfitId, outfitName(blueprint.outfitId))
}
const HAS_KANA = /[\u3040-\u30ff]/
const characterJpOrnament = computed(() => {
  const character = selectedCharacter.value
  if (!character) return ''
  const kanaAlias = character.aliases?.find(alias => HAS_KANA.test(alias))
  const name = (HAS_KANA.test(character.originalName || '') ? character.originalName : kanaAlias || character.originalName || '').trim()
  const source = franchiseLabel(franchiseKey(character.franchise || '')).trim()
  return [name, source && source !== name ? source : ''].filter(Boolean).join(' · ')
})
const characterJpLang = computed(() => HAS_KANA.test(characterJpOrnament.value) ? 'ja' : undefined)
const characterChapterQuote = computed(() => {
  const character = selectedCharacter.value
  if (!character) return ''
  const lead = pool.value.find(bp => !bp.adult && bp.description) || pool.value.find(bp => bp.description)
  if (lead) {
    const firstSentence = displayBlueprintDescription(lead).split(/[。！？.!?\n]/, 1)[0]?.trim()
    if (firstSentence) return uiLocale.value === 'en' ? `“${firstSentence}.”` : `「${firstSentence}。」`
  }
  const work = franchiseLabel(franchiseKey(character.franchise || ''))
  const displayName = selectedCharacterName.value
  return work ? popularScenesText('quote', { work, displayName }) : popularScenesText('characterBlueprints', { displayName })
})

// 统计口径统一为「当前角色的可浏览池」，与成人数量同源（header 不再显示全局 336 与
// 单人成人数的混搭数字）。
const totalScenes = computed(() => pool.value.length)
const adultCount = computed(() => pool.value.filter(bp => bp.adult).length)

const categories = computed(() => buildPopularCategories(pool.value))
const pageSize = 24
// One page of local cards can be filtered on input. URL writes still wait for typing to settle.
const listQuery = computed(() => pool.value.length <= pageSize ? query.value : settledQuery.value)
const searchIndex = computed(() => new Map(pool.value.map(blueprint => [blueprint.id,
  [
    blueprint.title, localizeBlueprintTitle(blueprint.id, blueprint.title),
    blueprint.description, displayBlueprintDescription(blueprint),
    blueprint.location, localizeBlueprintLocation(blueprint.id, blueprint.location || ''),
    blueprint.promptProse, blueprint.category, localizeSceneCategory(blueprint.category),
    outfitLabel(blueprint), blueprint.mood,
  ].filter(Boolean).map(text => String(text).toLowerCase()),
])))

const filtered = computed(() => {
  const q = listQuery.value.trim().toLowerCase()
  return pool.value.filter(bp => {
    if (ratingFilter.value !== 'all') {
      const r = visibleSampleRating(bp)
      if (r !== ratingFilter.value) return false
    }
    if (category.value !== 'all' && popularCategoryId(bp) !== category.value) return false
    if (!q) return true
    return searchIndex.value.get(bp.id)?.some(text => text.includes(q))
  })
})

const visibleCount = ref(pageSize)
const paged = computed(() => filtered.value.slice(0, visibleCount.value))
const filteredCountText = computed(() => popularScenesText('count', { length: filtered.value.length }))
const filteredCountParts = computed(() => {
  const value = filtered.value.length
  const text = filteredCountText.value
  const token = String(value)
  const at = text.indexOf(token)
  if (at < 0) return null
  return { before: text.slice(0, at), value, after: text.slice(at + token.length) }
})
const listRoot = ref<HTMLElement | null>(null)
const { columnCount } = useMasonryColumns(listRoot)
useListTransition(listRoot, () => paged.value.map(blueprint => blueprint.id))
useScrollReveal()
const imageRatios = ref<Record<string, { src: string; ratio: number }>>({})
function previewRatio(blueprint: SceneBlueprint) {
  const measured = imageRatios.value[blueprint.id]
  if (measured && measured.src === thumbSrc(blueprint)) return measured.ratio
  const size = thumbDimensions(showcaseId(blueprint))
  if (size) return size.width / size.height
  const [width, height] = blueprint.recommendedSize.split('x').map(Number)
  return width / height
}
const popularRows = computed(() =>
  buildMasonryGroups([{ key: 'popular', items: paged.value }], previewRatio, columnCount.value)[0]!.rows)
const popularEager = computed(() => new Set(paged.value.slice(0, 6).map(blueprint => blueprint.id)))
function measurePreview(blueprint: SceneBlueprint, event: Event) {
  const image = event.target as HTMLImageElement
  if (!image.naturalWidth || !image.naturalHeight) return
  const ratio = image.naturalWidth / image.naturalHeight
  if (previewRatio(blueprint) !== ratio) imageRatios.value[blueprint.id] = { src: thumbSrc(blueprint), ratio }
}
const previewViewer = ref<InstanceType<typeof SceneArtworkViewer> | null>(null)
const previewId = ref<string | null>(null)
const previewBlueprint = ref<SceneBlueprint | null>(null)
watch(previewId, id => { if (id) previewBlueprint.value = filtered.value.find(item => item.id === id) ?? null }, { flush: 'sync' })
const previewItems = computed(() => filtered.value.map(blueprint => {
  const [width, height] = blueprint.recommendedSize.split('x').map(Number)
  return { id: blueprint.id, title: localizeBlueprintTitle(blueprint.id, blueprint.title), width, height,
    src: imageUrl(showcaseId(blueprint)), previewSrc: thumbSrc(blueprint) }
}))
function sceneCard(id: string) {
  return listRoot.value?.querySelector<HTMLElement>(`.pop-card[data-blueprint-id="${CSS.escape(id)}"]`)
}
function previewSource(id: string) {
  return sceneCard(id)?.querySelector('img') ?? null
}
function openPreview(blueprint: SceneBlueprint, event: MouseEvent) {
  const image = (event.currentTarget as HTMLElement).querySelector<HTMLImageElement>('img')
  previewViewer.value?.capture(image, blueprint.id)
  previewId.value = blueprint.id
}
const loadSentinel = ref<HTMLElement | null>(null)
const openDetails = ref(new Set<string>())
const visitedDetails = ref(new Set<string>())
let moreObserver: IntersectionObserver | undefined
function loadMore() { visibleCount.value = Math.min(visibleCount.value + pageSize, filtered.value.length) }
function setDetailsOpen(id: string, event: Event) {
  if ((event.target as HTMLDetailsElement).open) {
    openDetails.value.add(id)
    visitedDetails.value.add(id)
  } else {
    openDetails.value.delete(id)
  }
}
watch(selectedId, () => { openDetails.value.clear(); visitedDetails.value.clear() })
watch([selectedId, listQuery, category, ratingFilter], () => { visibleCount.value = pageSize; previewId.value = null })
function observeLoadSentinel(element: HTMLElement | null) {
  moreObserver?.disconnect()
  if (!element) return
  moreObserver ??= new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) loadMore()
  }, { rootMargin: '600px' })
  moreObserver.observe(element)
}
watch(loadSentinel, observeLoadSentinel, { flush: 'post' })

// KeepAlive detaches the grid, so Chromium forgets the auto heights of skipped
// cards. Snapshot only mounted card boxes, in one read pass, not their contents.
function keepSceneHeights() {
  if (!listRoot.value || !window.scrollY) return
  const cards = listRoot.value.querySelectorAll<HTMLElement>('.pop-card:nth-child(n+9)')
  const heights = Array.from(cards, card => card.clientHeight)
  cards.forEach((card, index) => {
    const height = heights[index]
    if (height) card.style.containIntrinsicHeight = `auto ${height}px`
  })
}

let keyboardOrigin: { path: string; id: string; viewer: boolean } | undefined
onBeforeRouteLeave((to, from) => {
  keyboardOrigin = undefined
  if (to.path !== '/prompt-builder') return
  keepSceneHeights()
  const link = document.activeElement
  if (!(link instanceof HTMLAnchorElement) || !link.matches(':focus-visible')) return
  const viewer = link.matches('.pop-viewer-draw')
  if (!viewer && !listRoot.value?.contains(link)) return
  const id = viewer ? previewId.value : link.closest<HTMLElement>('.pop-card')?.dataset.blueprintId
  if (id) keyboardOrigin = { path: from.fullPath, id, viewer }
})

// A rating check can remount the grid. Resolve the exact card after scroll restoration,
// without pulling focus from a new selection or scrolling to an off-screen control.
watch([inLibrary, listRoot], ([active, root], _, onCleanup) => {
  const origin = keyboardOrigin
  if (!active || !root || !origin) return
  const restoreFocus = () => {
    if (origin !== keyboardOrigin) return
    keyboardOrigin = undefined
    if (route.fullPath !== origin.path || !root.isConnected) return
    if (document.activeElement !== document.body && document.activeElement !== root.closest('main')) return
    const target = sceneCard(origin.id)?.querySelector<HTMLElement>(origin.viewer ? 'button.pop-thumb' : '.pop-draw-action')
    if (!target) return
    const rect = target.getBoundingClientRect()
    if (rect.height && rect.top >= 0 && rect.bottom <= innerHeight) target.focus({ preventScroll: true })
  }
  // A newly mounted list must first let the router's ResizeObserver restore the anchor.
  let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(restoreFocus) })
  onCleanup(() => cancelAnimationFrame(frame))
}, { flush: 'post' })

onActivated(() => observeLoadSentinel(loadSentinel.value))
onDeactivated(() => { moreObserver?.disconnect(); previewId.value = null })
onUnmounted(() => moreObserver?.disconnect())

function selectCharacter(id: string) {
  const next: LocationQueryRaw = { ...route.query, character: id }
  delete next.q; delete next.category; delete next.rating
  if (route.query.character !== id) void router.replace({ query: next, hash: route.hash })
  else resetFilters()
}
function drawUrl(blueprint: SceneBlueprint): string {
  return `/prompt-builder?popular=${encodeURIComponent(selectedId.value)}&blueprint=${encodeURIComponent(blueprint.id)}`
}
function resetFilters() {
  const previousFocus = document.activeElement
  restoreQuery('')
  category.value = 'all'
  ratingFilter.value = 'all'
  void nextTick(() => { if (previousFocus && !previousFocus.isConnected) document.getElementById('popularSceneSearch')?.focus() })
}

/** The manifest retains real paths for both current and older saved blueprints. */
function showcaseId(blueprint: SceneBlueprint): string {
  return blueprint.characterId ? catalogShowcaseId({ kind: 'blueprint', id: blueprint.id, characterId: blueprint.characterId }) : ''
}
function visibleSampleRating(blueprint: SceneBlueprint): string {
  const entry = entryFor(showcaseId(blueprint))
  return entry?.type === 'popular' ? entry.rating : sampleRatingOf(blueprint)
}
const thumbSrc = (blueprint: SceneBlueprint) => thumbUrl(showcaseId(blueprint))

let loadRevision = 0
async function init() {
  const revision = ++loadRevision
  loading.value = !sceneStore.hasBlueprintCharacter(selectedId.value)
  loadError.value = ''
  try {
    await sceneStore.loadCharacterDirectory()
    if (revision !== loadRevision || !inLibrary.value) return
    if (selectedId.value) await sceneStore.loadBlueprintCharacter(selectedId.value)
  } catch (error) {
    if (revision === loadRevision) loadError.value = error instanceof Error ? error.message : String(error)
  } finally {
    if (revision === loadRevision) loading.value = false
  }
}

watch([inLibrary, selectedId, () => sceneStore.version], ([active]) => { if (active) void init() }, { immediate: true })
onUnmounted(() => { loadRevision++ })
</script>

<style scoped src="@/assets/css/popular-scene-explorer.css"></style>

<style scoped src="@/assets/css/popular-scene-browse.css"></style>
