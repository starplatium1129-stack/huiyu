<template>
  <aside class="artist-reference" :aria-label="t('region')">
    <div class="reference-topbar">
      <strong class="reference-heading">{{ t('profile') }}</strong>
      <div class="reference-mode-tabs studio-segments studio-segments--compact" role="group" :aria-label="t('mode')">
        <button type="button" :aria-pressed="panelMode === 'inspect'" @click="panelMode = 'inspect'">
          {{ t('browsing') }}
        </button>
        <button
          type="button"
          :aria-pressed="panelMode === 'compare'"
          :aria-disabled="!selectedItems.length ? 'true' : undefined"
          @click="selectedItems.length && (panelMode = 'compare')"
        >
          {{ t('compareSelected') }} <span class="reference-count">{{ selectedItems.length }}</span>
        </button>
      </div>
    </div>

    <p v-if="assets.initialLoading.value && !assets.entries.value.length" class="reference-message" role="status">
      {{ t('loading') }}
    </p>
    <div v-else-if="assets.error.value && !assets.entries.value.length" class="reference-message" role="status">
      <span>{{ t('loadFailed') }}</span>
      <button class="btn btn-quiet btn-sm" type="button" @click="reload">{{ t('reload') }}</button>
    </div>

    <!-- 已选画师并排对照视图 -->
    <div v-else-if="panelMode === 'compare' && selectedItems.length" class="reference-compare-view">
      <div class="compare-toolbar">
        <span class="compare-hint">{{ t('compareHint', { count: selectedItems.length }) }}</span>
        <div v-if="anySelectedHasDual" class="compare-role-switch" role="group" :aria-label="t('sampleType')">
          <button type="button" class="role-pill" :aria-pressed="compareRole === 'benchmark'" @click="compareRole = 'benchmark'">{{ t('benchmark') }}</button>
          <button type="button" class="role-pill" :aria-pressed="compareRole === 'signature'" @click="compareRole = 'signature'">{{ t('signatureEffect') }}</button>
        </div>
      </div>

      <div class="compare-grid" :data-count="selectedItems.length">
        <article v-for="item in selectedItems" :key="item.id" class="compare-card">
          <div class="compare-card-head">
            <strong class="compare-name">{{ item.option.cnName || item.option.name }}</strong>
            <span v-if="engine !== 'moss'" class="compare-weight">{{ weightLabel(item.weight) }}</span>
          </div>
          <RouterLink
            v-if="compareSampleFor(item.id)"
            class="compare-image-link"
            :to="{ path: '/showcase', query: { scene: compareSampleFor(item.id)!.id } }"
            :aria-label="t('openArtist', { value1: item.option.cnName || item.option.name })"
            @click="$emit('view')"
          >
            <ShowcasePreviewSource :src="assets.imageUrl(compareSampleFor(item.id)!.id)" v-slot="{ image, loaded, failed }">
              <img
                v-if="image.src && !failed"
                v-bind="image"
                :class="{ ready: loaded }"
                :alt="t('comparisonAlt', { value1: item.option.cnName || item.option.name })"
                loading="lazy"
                decoding="async"
              />
              <span v-else class="reference-fallback">{{ t('unavailable') }}</span>
            </ShowcasePreviewSource>
          </RouterLink>
          <div v-else class="reference-fallback">{{ t('noSample') }}</div>
          <p class="compare-desc">{{ item.option.bestFor || item.option.description }}</p>
        </article>
      </div>
    </div>

    <!-- 单画师精览与风味档案视图 -->
    <div v-else-if="focusedArtist" class="reference-inspect-view">
      <div class="inspect-header">
        <div class="inspect-title-block">
          <h3 class="inspect-name">{{ focusedArtist.cnName || focusedArtist.name }}</h3>
          <small v-if="focusedArtist.cnName && focusedArtist.cnName !== focusedArtist.name" class="inspect-subname">
            {{ focusedArtist.name }}
          </small>
        </div>
        <button
          type="button"
          class="btn btn-sm inspect-action"
          :class="isFocusedSelected ? 'btn-ghost' : 'btn-primary'"
          :aria-disabled="!isFocusedSelected && limitReached ? 'true' : undefined"
          @click="$emit('toggle', focusedArtist.id)"
        >
          <ArchiveIcon :name="isFocusedSelected ? 'close' : 'plus'" />
          <span>{{ isFocusedSelected ? t('deselect') : t('select') }}</span>
        </button>
      </div>

      <!-- 样张画框（支持招牌 / 同题切换 + 按住对比无画师原版） -->
      <div class="inspect-stage">
        <div class="stage-bar">
          <div v-if="hasBothRoles" class="stage-role-tabs" role="group" :aria-label="t('switchView')">
            <button
              type="button"
              class="role-pill"
              :aria-pressed="activeRole === 'signature'"
              @click="selectRole('signature')"
            >
              {{ t('signature') }}
            </button>
            <button
              type="button"
              class="role-pill"
              :aria-pressed="activeRole === 'benchmark'"
              @click="selectRole('benchmark')"
            >
              {{ t('benchmark') }}
            </button>
          </div>
          <span v-else-if="displayedSample" class="stage-role-badge">
            {{ showingBaseline ? t('baseline') : activeRole === 'signature' ? t('signatureSample') : t('benchmarkSample') }}
          </span>
          <span v-else class="stage-role-badge">{{ t('baselinePending') }}</span>

          <button
            v-if="canCompareBaseline"
            type="button"
            class="baseline-hold-btn"
            :aria-pressed="showingBaseline"
            @pointerdown="startBaselineHold"
            @pointerup="endBaselineHold"
            @pointerleave="endBaselineHold"
            @pointercancel="endBaselineHold"
            @click="onBaselineClick"
          >
            <ArchiveIcon name="compare" />
            <span>{{ showingBaseline ? t('viewingBaseline') : t('compareOriginal') }}</span>
          </button>
        </div>

        <RouterLink
          v-if="displayedSample"
          class="reference-image"
          :to="{ path: '/showcase', query: { scene: displayedSample.id } }"
          :aria-label="t('openSample', { value1: focusedArtist.cnName || focusedArtist.name, value2: showingBaseline ? t('baselineComparison') : activeRole === 'signature' ? t('signature') : t('benchmark') })"
          @click="$emit('view')"
        >
          <ShowcasePreviewSource :src="assets.imageUrl(displayedSample.id)" v-slot="{ image, loaded, failed }">
            <img
              v-if="image.src && !failed"
              v-bind="image"
              :class="{ ready: loaded }"
              :alt="showingBaseline ? t('baselineAlt') : t('sampleAlt', { value1: focusedArtist.cnName || focusedArtist.name, value2: activeRole === 'signature' ? t('signature') : t('benchmark') })"
              decoding="async"
            />
            <span v-else class="reference-fallback">{{ t('unavailable') }}</span>
          </ShowcasePreviewSource>
          <span v-if="showingBaseline" class="stage-baseline-tag">{{ t('currentOriginal') }}</span>
        </RouterLink>
        <div v-else class="reference-fallback reference-fallback--tall">
          <ArchiveIcon name="image" class="fallback-icon" />
          <span>{{ t('notPublished') }}</span>
        </div>
      </div>

      <!-- 画师风味档案 -->
      <div class="inspect-dossier">
        <div v-if="focusedArtist.traits?.length" class="dossier-traits" :aria-label="t('traits')">
          <span v-for="trait in focusedArtist.traits" :key="trait" class="trait-chip">
            {{ t(traitLabels[trait]) }}
          </span>
        </div>

        <p class="dossier-summary">{{ focusedArtist.description }}</p>

        <section v-if="focusedWorks.length" class="dossier-block">
          <h4 class="dossier-label">{{ t('works') }}</h4>
          <ul class="dossier-works" role="list">
            <li v-for="work in focusedWorks" :key="work" class="work-pill">{{ work }}</li>
          </ul>
        </section>

        <section v-if="focusedArtist.bestFor" class="dossier-block dossier-block--best">
          <h4 class="dossier-label">{{ t('subjects') }}</h4>
          <p class="dossier-best">{{ focusedArtist.bestFor }}</p>
        </section>

        <div class="dossier-meta">
          <span>Anima：<code>{{ focusedArtist.animaTag }}</code></span>
          <span v-if="displayedSample?.meta?.model">{{ t('baseModel') }}<code>{{ displayedSample.meta.model }}</code></span>
        </div>
      </div>
    </div>

    <p v-else class="reference-message">{{ t('browseHelp') }}</p>
  </aside>
</template>

<script setup lang="ts">
import { drawingArtistText as t, type DrawingArtistMessageKey } from '@/i18n/drawingArtist'
import { computed, ref, watch } from 'vue'
import type { useShowcaseAssets } from '@/composables/scene/useShowcaseAssets'
import ShowcasePreviewSource from '@/components/showcase/ShowcasePreviewSource.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import type { ArtistStyleEngine, ArtistStyleOption, ArtistTraitId } from '@/config/artistStyles'
import type { ArtistSampleIndex, ShowcaseEntry } from '@/utils/showcaseManifest'

const traitLabels = {
  'cel': 'traitCel',
  'semi-impasto': 'traitSemiImpasto',
  'impasto': 'traitImpasto',
  'watercolor': 'traitWatercolor',
  'luminous': 'traitLuminous',
  'dramatic': 'traitDramatic',
  'vivid': 'traitVivid',
  'crisp-line': 'traitCrispLine',
} as const satisfies Record<ArtistTraitId, DrawingArtistMessageKey>

interface SelectedArtistView {
  id: string
  weight: number
  option: ArtistStyleOption
}

const props = defineProps<{
  focusedArtist: ArtistStyleOption | null
  selectedItems: readonly SelectedArtistView[]
  selectedIds: ReadonlySet<string>
  limitReached: boolean
  engine: ArtistStyleEngine | 'moss'
  sampleIndex: ArtistSampleIndex
  assets: ReturnType<typeof useShowcaseAssets>
  active: boolean
}>()

defineEmits<{
  view: []
  toggle: [id: string]
}>()

const panelMode = ref<'inspect' | 'compare'>('inspect')
const preferredRole = ref<'signature' | 'benchmark'>('signature')
const compareRole = ref<'benchmark' | 'signature'>('benchmark')
const baselineHeld = ref(false)
const baselinePinned = ref(false)
let suppressNextBaselineClick = false

const isFocusedSelected = computed(() => Boolean(props.focusedArtist && props.selectedIds.has(props.focusedArtist.id)))
const focusedSamples = computed(() => props.focusedArtist ? props.sampleIndex.byArtist.get(props.focusedArtist.id) : undefined)
const hasBothRoles = computed(() => Boolean(focusedSamples.value?.signature && focusedSamples.value?.benchmark))

const activeRole = computed<'signature' | 'benchmark'>(() => {
  const set = focusedSamples.value
  if (!set) return 'benchmark'
  if (preferredRole.value === 'signature' && set.signature) return 'signature'
  if (preferredRole.value === 'benchmark' && set.benchmark) return 'benchmark'
  return set.signature ? 'signature' : 'benchmark'
})

const canCompareBaseline = computed(() =>
  Boolean(props.sampleIndex.baseline && focusedSamples.value?.benchmark && activeRole.value === 'benchmark'),
)

const showingBaseline = computed(() => canCompareBaseline.value && (baselineHeld.value || baselinePinned.value))

const displayedSample = computed<ShowcaseEntry | undefined>(() => {
  if (showingBaseline.value) return props.sampleIndex.baseline
  const set = focusedSamples.value
  if (!set) return undefined
  return activeRole.value === 'signature' ? (set.signature ?? set.benchmark) : (set.benchmark ?? set.signature)
})

const focusedWorks = computed<readonly string[]>(() => {
  const artist = props.focusedArtist
  if (!artist) return []
  if (artist.works?.length) return artist.works
  if (!artist.masterpiece) return []
  return artist.masterpiece.split(/[、,，/]+/).map(item => item.trim()).filter(Boolean)
})

const anySelectedHasDual = computed(() =>
  props.selectedItems.some(item => {
    const set = props.sampleIndex.byArtist.get(item.id)
    return Boolean(set?.signature && set?.benchmark)
  }),
)

function compareSampleFor(artistId: string): ShowcaseEntry | undefined {
  const set = props.sampleIndex.byArtist.get(artistId)
  if (!set) return undefined
  return compareRole.value === 'signature' ? (set.signature ?? set.benchmark) : (set.benchmark ?? set.signature)
}

function selectRole(role: 'signature' | 'benchmark') {
  preferredRole.value = role
  baselineHeld.value = false
  baselinePinned.value = false
}

function startBaselineHold(event: PointerEvent) {
  if (event.pointerType === 'mouse' && event.button !== 0) return
  baselineHeld.value = true
  suppressNextBaselineClick = true
}

function endBaselineHold() {
  if (baselineHeld.value) baselineHeld.value = false
}

function onBaselineClick() {
  if (suppressNextBaselineClick) {
    suppressNextBaselineClick = false
    return
  }
  baselinePinned.value = !baselinePinned.value
}

function weightLabel(weight: number): string {
  if (weight >= 1.1) return t('primary', { weight })
  if (weight <= 0.8) return t('secondary', { weight })
  return t('standard', { weight })
}

function reload() {
  void props.assets.reload(true).catch(() => {})
}

watch(() => props.focusedArtist?.id, () => {
  baselineHeld.value = false
  baselinePinned.value = false
})

watch(() => props.selectedItems.length, count => {
  if (count === 0 && panelMode.value === 'compare') panelMode.value = 'inspect'
})

watch(() => props.active, active => {
  if (active && !props.assets.initialLoading.value) reload()
  if (!active) {
    baselineHeld.value = false
    baselinePinned.value = false
  }
})
</script>

<style scoped>
.artist-reference {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  min-width: 0;
  min-height: 0;
  padding: var(--s-3);
  overflow: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-lg);
  background: var(--bg-base);
}

.reference-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
}

.reference-heading {
  color: var(--text-primary);
  font-size: var(--fs-label);
  font-weight: 600;
}

.reference-mode-tabs {
  flex: none;
}

.reference-mode-tabs button[aria-disabled='true'] {
  color: var(--text-disabled);
  cursor: not-allowed;
}

.reference-count {
  font-variant-numeric: tabular-nums;
}

.reference-message {
  display: grid;
  justify-items: start;
  gap: var(--s-2);
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-sm);
  line-height: var(--lh-body);
}

.reference-inspect-view {
  display: grid;
  align-content: start;
  gap: var(--s-3);
  min-width: 0;
}

.inspect-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  min-width: 0;
}

.inspect-title-block {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--s-1) var(--s-2);
  min-width: 0;
}

.inspect-name {
  margin: 0;
  color: var(--text-primary);
  font: 600 var(--fs-title-xs)/var(--lh-tight) var(--font-serif);
  overflow-wrap: anywhere;
}

.inspect-subname {
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
}

.inspect-action {
  flex: none;
}

.inspect-action[aria-disabled='true'] {
  color: var(--text-disabled);
  border-color: var(--border-soft);
  background: var(--bg-surface);
  cursor: not-allowed;
}

.inspect-stage {
  display: grid;
  gap: var(--s-2);
  min-width: 0;
}

.stage-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
}

.stage-role-tabs,
.compare-role-switch {
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
}

.role-pill,
.baseline-hold-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
  min-block-size: 28px;
  padding: 2px var(--s-2);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font: 500 var(--fs-label-xs)/var(--lh-label) var(--font-sans);
  cursor: pointer;
}

.role-pill[aria-pressed='true'],
.baseline-hold-btn[aria-pressed='true'] {
  border-color: var(--border-strong);
  background: var(--bg-elevated);
  color: var(--text-primary);
}

.baseline-hold-btn .archive-icon {
  width: 14px;
  height: 14px;
  color: var(--accent);
}

.stage-role-badge {
  color: var(--text-muted);
  font-size: var(--fs-label-xs);
}

.reference-image {
  position: relative;
  display: block;
  overflow: hidden;
  border-radius: var(--r-md);
  background: var(--art-mat);
  color: var(--text-primary);
  text-decoration: none;
}

.reference-image img {
  display: block;
  width: 100%;
  height: auto;
  max-height: clamp(220px, 42dvh, 430px);
  object-fit: contain;
  opacity: 0;
  transition: opacity var(--motion-surface) var(--ease-out);
}

.reference-image img.ready {
  opacity: 1;
}

.stage-baseline-tag {
  position: absolute;
  inset-block-end: var(--s-2);
  inset-inline-start: var(--s-2);
  padding: 2px var(--s-2);
  border-radius: var(--r-sm);
  background: var(--art-scrim);
  color: var(--on-art-primary);
  font-size: var(--fs-label-xs);
}

.reference-fallback {
  display: grid;
  min-height: 120px;
  place-items: center;
  gap: var(--s-2);
  padding: var(--s-3);
  border-radius: var(--r-md);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: var(--fs-label-sm);
  text-align: center;
}

.reference-fallback--tall {
  min-height: 220px;
  align-content: center;
}

.fallback-icon {
  width: 24px;
  height: 24px;
  color: var(--text-muted);
}

.inspect-dossier {
  display: grid;
  gap: var(--s-3);
  min-width: 0;
}

.dossier-traits {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-1);
}

.trait-chip {
  padding: 2px var(--s-2);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: var(--fs-label-xs);
  line-height: var(--lh-label);
}

.dossier-summary {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-sm);
  line-height: var(--lh-body);
}

.dossier-block {
  display: grid;
  gap: var(--s-1);
  min-width: 0;
}

.dossier-block--best {
  padding: var(--s-2) var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-surface);
}

.dossier-label {
  margin: 0;
  color: var(--text-muted);
  font-size: var(--fs-label-xs);
  font-weight: 600;
}

.dossier-works {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-1);
  margin: 0;
  padding: 0;
  list-style: none;
}

.work-pill {
  padding: 3px var(--s-2);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-sm);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: var(--fs-label-xs);
  line-height: var(--lh-label);
}

.dossier-best {
  margin: 0;
  color: var(--text-primary);
  font-size: var(--fs-label-sm);
  line-height: var(--lh-body);
}

.dossier-meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-2) var(--s-3);
  padding-top: var(--s-2);
  border-top: 1px solid var(--border-soft);
  color: var(--text-muted);
  font-size: var(--fs-label-xs);
}

.dossier-meta code {
  color: var(--text-secondary);
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}

/* 并排对照视图 */
.reference-compare-view {
  display: grid;
  align-content: start;
  gap: var(--s-3);
  min-width: 0;
}

.compare-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
}

.compare-hint {
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
}

.compare-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--s-2);
}

.compare-grid[data-count='1'] {
  grid-template-columns: minmax(0, 1fr);
}

.compare-card {
  display: grid;
  align-content: start;
  gap: var(--s-1);
  min-width: 0;
  padding: var(--s-2);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-surface);
}

.compare-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-1);
  min-width: 0;
}

.compare-name {
  color: var(--text-primary);
  font-size: var(--fs-label-xs);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.compare-weight {
  flex: none;
  padding: 1px var(--s-1);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-sm);
  color: var(--accent);
  font: 600 var(--fs-label-xs)/var(--lh-label) var(--font-mono);
}

.compare-image-link {
  display: block;
  overflow: hidden;
  aspect-ratio: 3 / 4;
  border-radius: var(--r-sm);
  background: var(--art-mat);
}

.compare-image-link img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center 14%;
  opacity: 0;
  transition: opacity var(--motion-surface) var(--ease-out);
}

.compare-image-link img.ready {
  opacity: 1;
}

.compare-desc {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: var(--lh-label);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

:is(.reference-image, .compare-image-link, .role-pill, .baseline-hold-btn, .inspect-action):focus-visible {
  outline: none;
  box-shadow: var(--focus-shadow);
}

@media (forced-colors: active) {
  .artist-reference,
  .compare-card,
  .dossier-block--best {
    background: Canvas;
    color: CanvasText;
    border-color: CanvasText;
  }
  :is(.reference-image, .compare-image-link, .role-pill, .baseline-hold-btn, .inspect-action):focus-visible {
    outline: 2px solid Highlight;
  }
}

@media (prefers-reduced-motion: reduce) {
  :root:not([data-motion='full']) :is(.reference-image img, .compare-image-link img) {
    transition: none;
  }
}

:root:is([data-motion='reduce'], [data-motion='reduced']) :is(.reference-image img, .compare-image-link img) {
  transition: none;
}
</style>
