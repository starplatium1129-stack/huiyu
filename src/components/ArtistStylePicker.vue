<template>
  <div class="artist-style-picker basic-visible" data-testid="artist-style-picker">
    <button type="button" class="artist-picker-trigger" data-control-motion aria-haspopup="dialog" :aria-expanded="dialogOpen" @click="openPicker">
      <div class="artist-summary-title">
        <span>{{ t('artistStyle') }}</span>
        <small v-if="selectedItems.length" class="artist-active-pill">{{ t('artistEnabledCount', { count: selectedItems.length, limit: ARTIST_STYLE_LIMIT }) }}</small>
      </div>
      <div class="artist-summary-right">
        <strong :class="{ active: selected.length }">{{ selectionSummary }}</strong>
        <ArchiveIcon name="chevron-down" />
      </div>
    </button>
    <Teleport to="body">
      <dialog ref="panel" class="artist-style-panel" :aria-labelledby="titleId" @close="dialogOpen = Boolean(panel?.open)" @cancel.prevent="closePicker" @click="onBackdrop" @keydown="onPickerKeydown">
        <header class="artist-dialog-heading">
          <div class="artist-dialog-heading-title">
            <h2 :id="titleId">{{ t('artistStyle') }}</h2>
            <span class="artist-catalog-count">{{ t('artistCatalogCount', { total: ARTIST_STYLE_OPTIONS.length, matched: filteredOptions.length }) }}</span>
          </div>
          <div class="artist-dialog-heading-actions">
            <div class="artist-view-switch studio-segments studio-segments--compact" role="group" :aria-label="t('artistViewModeAria')">
              <button type="button" :aria-pressed="viewMode === 'gallery'" @click="viewMode = 'gallery'">
                <ArchiveIcon name="gallery" />
                <span>{{ t('artistViewGallery') }}</span>
              </button>
              <button type="button" :aria-pressed="viewMode === 'compact'" @click="viewMode = 'compact'">
                <ArchiveIcon name="manager" />
                <span>{{ t('artistViewCompact') }}</span>
              </button>
            </div>
            <button class="btn btn-ghost btn-icon" type="button" :aria-label="t('artistCloseAria')" @click="closePicker">
              <ArchiveIcon name="close" />
            </button>
          </div>
        </header>

        <div v-if="revealed" class="artist-dialog-content">
          <ArtistReferencePreview
            :focused-artist="focusedArtist"
            :selected-items="selectedItems"
            :selected-ids="selectedIdSet"
            :limit-reached="selectedBaseIds.length >= ARTIST_STYLE_LIMIT"
            :engine="engine"
            :sample-index="sampleIndex"
            :assets="assets"
            :active="dialogOpen"
            @view="closePicker"
            @toggle="toggle"
          />

          <div class="artist-style-body">
            <!-- 达上限提示：保持卡片可悬停/聚焦预览，仅在尝试继续添加时温和提示 -->
            <p v-if="limitHintActive" class="artist-limit-hint" role="status">{{ t('artistLimitHint', { limit: ARTIST_STYLE_LIMIT }) }}</p>

            <!-- 灵感混搭黄金预设：附带画师缩略图拼贴横条 -->
            <details class="artist-presets-section">
              <StudioDisclosureSummary>{{ t('artistComboSummary', { count: ARTIST_COMBO_PRESETS.length }) }}</StudioDisclosureSummary>
              <div data-disclosure-content>
                <div class="artist-presets-head">
                  <span class="artist-presets-head-title">
                    <ArchiveIcon name="spark" class="artist-header-icon" />
                    <span>{{ t('artistComboHeading') }}</span>
                  </span>
                </div>
                <div class="artist-presets-row">
                  <StudioTooltip
                    v-for="combo in comboCards"
                    :key="combo.id"
                    :content="`${combo.tagline} · ${combo.mood}`"
                  >
                    <button
                      type="button"
                      class="artist-combo-btn"
                      data-control-motion
                      :aria-pressed="combo.active"
                      @click="applyCombo(combo.artistIds)"
                      @pointerenter="previewCombo(combo.artistIds)"
                      @focus="previewCombo(combo.artistIds)"
                    >
                      <div v-if="combo.thumbs.length" class="combo-collage" aria-hidden="true">
                        <span v-for="thumb in combo.thumbs" :key="thumb.id" class="combo-collage-tile">
                          <ShowcasePreviewSource :src="thumb.src" v-slot="{ image, loaded, failed }">
                            <img v-if="image.src && !failed" v-bind="image" :class="{ ready: loaded }" alt="" loading="lazy" decoding="async" />
                          </ShowcasePreviewSource>
                        </span>
                      </div>
                      <div class="combo-top">
                        <ArchiveIcon :name="combo.icon || 'spark'" class="combo-icon" />
                        <span class="combo-label">{{ combo.label }}</span>
                      </div>
                      <small class="combo-tagline">{{ combo.tagline }}</small>
                      <ArchiveIcon v-if="combo.active" class="artist-selected-check" name="success" />
                    </button>
                  </StudioTooltip>
                </div>
              </div>
            </details>

            <!-- 筛选与搜索区 -->
            <div class="artist-controls-bar">
              <div class="artist-scope studio-segments studio-segments--compact" role="group" :aria-label="t('artistScopeAria')">
                <AnimatedSelection />
                <button v-for="scope in scopes" :key="scope.id" type="button" :aria-pressed="currentScope === scope.id" @click="currentScope = scope.id">
                  {{ t(scope.labelKey) }}
                </button>
              </div>

              <div class="artist-category-tabs studio-segments studio-segments--compact" role="group" :aria-label="t('artistCategoryAria')">
                <AnimatedSelection />
                <button
                  v-for="cat in ARTIST_CATEGORIES"
                  :key="cat.id"
                  type="button"
                  class="artist-cat-btn"
                  :aria-pressed="currentCategory === cat.id"
                  @click="currentCategory = cat.id"
                >
                  <ArchiveIcon :name="cat.icon" class="cat-icon" />
                  <span>{{ categoryLabel(cat.id, cat.label) }}</span>
                </button>
              </div>

              <StudioSearch
                v-model="query"
                class="artist-style-search"
                :label="t('artistSearchLabel')"
                :placeholder="t('artistSearchPlaceholder')"
                autocomplete="off"
                autofocus
                :clear-on-escape="false"
              />
            </div>

            <!-- 视觉特征微标签快筛 -->
            <div class="artist-trait-bar" role="group" :aria-label="t('artistTraitFilterAria')">
              <span class="artist-trait-label">{{ t('artistTraitLabel') }}</span>
              <button
                v-for="trait in ARTIST_TRAIT_FILTERS"
                :key="trait.id"
                type="button"
                class="artist-trait-pill"
                :aria-pressed="activeTraits.includes(trait.id)"
                @click="toggleTrait(trait.id)"
              >
                {{ trait.label }}
              </button>
              <button v-if="hasActiveFilters" type="button" class="artist-trait-reset" @click="resetFilters">
                {{ t('artistResetFilters') }}
              </button>
            </div>

            <!-- 画师图卡墙 / 紧凑列表 -->
            <div
              v-if="filteredOptions.length"
              class="artist-style-grid"
              :class="viewMode === 'gallery' ? 'artist-style-grid--gallery' : 'artist-style-grid--compact'"
            >
              <button
                v-for="(option, index) in filteredOptions"
                :key="option.id"
                type="button"
                class="artist-card"
                :class="{
                  'artist-card--focused': focusedArtist?.id === option.id,
                  'artist-card--deferred': index >= 8,
                }"
                :data-artist-style-id="option.id"
                data-control-motion
                :aria-pressed="isOptionSelected(option.id)"
                :aria-disabled="!isOptionSelected(option.id) && selectedBaseIds.length >= ARTIST_STYLE_LIMIT ? 'true' : undefined"
                @pointerenter="previewArtist(option.id)"
                @focus="previewArtist(option.id)"
                @click="toggle(option.id)"
              >
                <div class="artist-card-media">
                  <ShowcasePreviewSource v-if="cardThumbUrl(option.id)" :src="cardThumbUrl(option.id)" v-slot="{ image, loaded, failed }">
                    <img
                      v-if="image.src && !failed"
                      v-bind="image"
                      :class="{ ready: loaded }"
                      alt=""
                      :loading="index < 8 ? 'eager' : 'lazy'"
                      decoding="async"
                    />
                    <span v-else class="artist-card-placeholder" aria-hidden="true">
                      <ArchiveIcon name="palette" />
                    </span>
                  </ShowcasePreviewSource>
                  <span v-else class="artist-card-placeholder" aria-hidden="true">
                    <ArchiveIcon name="palette" />
                  </span>

                  <span v-if="hasSignatureSample(option.id)" class="artist-badge artist-badge--signature">{{ t('artistBadgeSignature') }}</span>
                  <span v-else-if="featuredArtistIds.has(option.id)" class="artist-badge artist-badge--featured">
                    <ArchiveIcon name="star" />{{ t('artistBadgeFeatured') }}
                  </span>
                  <span v-if="isOptionSelected(option.id)" class="artist-selected-badge" aria-hidden="true">
                    <ArchiveIcon name="success" />
                  </span>
                </div>

                <div class="artist-card-info">
                  <span class="artist-style-name">
                    <strong>{{ option.cnName || option.name }}</strong>
                    <small v-if="option.cnName && option.cnName !== option.name">{{ option.name }}</small>
                  </span>
                  <p class="artist-card-desc">{{ option.description }}</p>
                  <div v-if="cardWorkLine(option) || option.traits?.length" class="artist-card-foot">
                    <span v-if="cardWorkLine(option)" class="artist-card-work">{{ cardWorkLine(option) }}</span>
                    <span v-else-if="option.traits?.length" class="artist-card-traits">
                      {{ option.traits.slice(0, 2).map(id => ARTIST_TRAIT_LABELS[id]).join(' · ') }}
                    </span>
                  </div>
                </div>
              </button>
            </div>

            <div v-else class="artist-style-empty" role="status">
              <p>{{ t('artistEmptyHint') }}</p>
              <button v-if="hasActiveFilters" type="button" class="btn btn-ghost btn-sm" @click="resetFilters">{{ t('artistClearFilters') }}</button>
            </div>

            <!-- Token 预览 -->
            <div v-if="modelTokens" class="artist-style-tokens">
              <span class="tokens-engine">{{ t('artistEngineInject', { engine: engineLabel }) }}</span>
              <code>{{ modelTokens }}</code>
              <span v-if="engine === 'moss'">{{ t('artistMossWeightNote') }}</span>
            </div>
          </div>
        </div>

        <footer v-if="revealed" class="artist-dialog-selected">
          <div>
            <span>{{ t('artistSelectedPrefix') }} <strong class="selected-counter">{{ selectedItems.length }}/{{ ARTIST_STYLE_LIMIT }}</strong></span>
            <div class="artist-selected-chips">
              <div v-for="item in selectedItems" :key="item.id" class="artist-chip-group">
                <button
                  type="button"
                  class="btn btn-ghost btn-sm artist-chip-label"
                  :aria-label="t('artistRemoveAria', { name: item.option.cnName || item.option.name })"
                  @pointerenter="previewArtist(item.id)"
                  @focus="previewArtist(item.id)"
                  @click="removeSelected(item.id, $event)"
                >
                  {{ item.option.cnName || item.option.name }}
                  <ArchiveIcon name="close" />
                </button>
                <StudioTooltip
                  v-if="engine !== 'moss'"
                  :content="t('artistWeightTooltip', { weight: item.weight })"
                >
                  <button
                    type="button"
                    class="artist-weight-pill"
                    :class="weightClass(item.weight)"
                    :aria-label="t('artistWeightAria', { name: item.option.cnName || item.option.name, weight: item.weight })"
                    @click="cycleWeight(item.id)"
                  >
                    {{ weightLabel(item.weight) }}
                  </button>
                </StudioTooltip>
              </div>
              <span v-if="!selectedItems.length" class="artist-selection-empty">{{ t('artistNaturalFallback') }}</span>
            </div>
          </div>
          <div class="artist-dialog-footer-actions">
            <button v-if="selectedItems.length" class="btn btn-ghost btn-sm" type="button" @click="clearSelected">{{ t('artistClear') }}</button>
            <button ref="doneButton" class="btn btn-primary" type="button" @click="closePicker">{{ t('artistDone') }}</button>
          </div>
        </footer>
      </dialog>
    </Teleport>
  </div>
</template>

<script lang="ts">
import { profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { computed, ref, type Ref, nextTick, useId } from 'vue'
import {
  type ArtistStyleOption, type ArtistStyleEngine, type ArtistTraitId, ARTIST_CATEGORIES,
  DEFAULT_ARTIST_STYLE_LIMIT, parseArtistStyleItem, serializeArtistStyleItem,
  normalizeArtistStyleIds, artistTagsForEngine, artistStyleProse,
} from '@/config/artistStyles'

const USAGE_KEY = 'aics-artist-usage'
const RECENT_KEY = 'aics-artist-recent'

function loadUsage(): Record<string, number> {
  try {
    const parsed = JSON.parse(localStorage.getItem(USAGE_KEY) || '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch { return {} }
}

/** 只重排命中的画师。精选按目录顺序，其后沿用常用、角色推荐和目录顺序。 */
function sortByStyleFunnel(
  matched: readonly ArtistStyleOption[],
  featuredIds: ReadonlySet<string>,
  top3Ids: readonly string[],
  curatedIds: readonly string[],
): ArtistStyleOption[] {
  const byId = new Map(matched.map(option => [option.id, option]))
  const sorted: ArtistStyleOption[] = []
  const seen = new Set<string>()
  const push = (id: string) => {
    if (seen.has(id)) return
    const option = byId.get(id)
    if (option) {
      sorted.push(option)
      seen.add(id)
    }
  }
  for (const option of matched) if (featuredIds.has(option.id)) push(option.id)
  for (const id of top3Ids) push(id)
  for (const id of curatedIds) push(id)
  for (const option of matched) push(option.id)
  return sorted
}

/** 使用频次追踪（localStorage 持久化）+ Top 3 常用画师 computed。 */
function useArtistStyleFunnel(options: readonly ArtistStyleOption[]): {
  recordUsage: (ids: string[]) => void
  frequentTop3Ids: Ref<string[]>
  recentIds: Ref<string[]>
} {
  const usageCounts = ref<Record<string, number>>(loadUsage())
  const valid = new Set(options.map(option => option.id))
  let recent: unknown = []
  try { recent = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]') } catch { /* Old or invalid preferences start empty. */ }
  const recentIds = ref<string[]>(Array.isArray(recent) ? [...new Set(recent.filter((id): id is string => typeof id === 'string' && valid.has(id)))].slice(0, 12) : [])

  function recordUsage(ids: string[]) {
    if (!ids.length) return
    const next = { ...usageCounts.value }
    let changed = false
    for (const id of ids) {
      if (!valid.has(id)) continue
      next[id] = (next[id] || 0) + 1
      changed = true
    }
    if (!changed) return
    usageCounts.value = next
    const used = [...new Set(ids.filter(id => valid.has(id)))]
    recentIds.value = [...used, ...recentIds.value.filter(id => !used.includes(id))].slice(0, 12)
    try {
      localStorage.setItem(USAGE_KEY, JSON.stringify(next))
      localStorage.setItem(RECENT_KEY, JSON.stringify(recentIds.value))
    } catch { /* 配额满等场景静默降级 */ }
  }

  const frequentTop3Ids = computed(() => Object.entries(usageCounts.value)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([id]) => id))

  return { recordUsage, frequentTop3Ids, recentIds }
}
</script>

<script setup lang="ts">
import { drawingPanelsText as t, type DrawingPanelsMessageKey } from '@/i18n/drawingPanels'
import { isBackdropClick, useFluidDialog } from '@/composables/useFluidDialog'
import { useShowcaseAssets } from '@/composables/scene/useShowcaseAssets'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArtistReferencePreview from '@/components/ArtistReferencePreview.vue'
import ShowcasePreviewSource from '@/components/showcase/ShowcasePreviewSource.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { ARTIST_COMBO_PRESETS } from '@/config/artistComboPresets'
import { ARTIST_STYLE_OPTIONS, ARTIST_TRAIT_FILTERS, ARTIST_TRAIT_LABELS } from '@/config/artistStyleCatalog'
import { useFeaturedArtists } from '@/composables/useFeaturedArtists'
import { buildArtistSampleIndex, primaryArtistSample } from '@/utils/showcaseManifest'
import { mossArtistTags } from '@/utils/mossPrompt'

const props = withDefaults(defineProps<{
  selected: string[]
  engine: ArtistStyleEngine | 'moss'
  curatedArtistStyles?: string[]
}>(), {
  curatedArtistStyles: () => [],
})

const emit = defineEmits<{
  'update:selected': [value: string[]]
  'limit-reached': [max: number]
}>()

const ARTIST_STYLE_LIMIT = DEFAULT_ARTIST_STYLE_LIMIT
const OPTIONS_BY_ID = new Map(ARTIST_STYLE_OPTIONS.map(opt => [opt.id, opt]))

interface SelectedArtistItem {
  id: string
  weight: number
  option: ArtistStyleOption
}

const selectedItems = computed<SelectedArtistItem[]>(() => {
  const items: SelectedArtistItem[] = []
  for (const raw of props.selected) {
    const parsed = parseArtistStyleItem(raw)
    if (!parsed) continue
    const opt = OPTIONS_BY_ID.get(parsed.id)
    if (opt) items.push({ id: parsed.id, weight: parsed.weight, option: opt })
  }
  return items
})

const selectedBaseIds = computed(() => selectedItems.value.map(item => item.id))
const selectedIdSet = computed<ReadonlySet<string>>(() => new Set(selectedBaseIds.value))

function isOptionSelected(id: string): boolean {
  return selectedIdSet.value.has(id)
}

const query = ref('')
const currentCategory = ref<string>('all')
const currentScope = ref('all')
const activeTraits = ref<ArtistTraitId[]>([])
const viewMode = ref<'gallery' | 'compact'>('gallery')
const previewArtistId = ref<string>('')
const categoryLabelKeys: Record<string, DrawingPanelsMessageKey> = {
  all: 'artistCategoryAll',
  cinematic: 'artistCategoryCinematic',
  pure: 'artistCategoryPure',
  trend: 'artistCategoryTrend',
  grand: 'artistCategoryGrand',
}
function categoryLabel(id: string, fallback: string): string {
  return categoryLabelKeys[id] ? t(categoryLabelKeys[id]) : fallback
}
const scopes = [
  { id: 'all', labelKey: 'artistScopeAll' },
  { id: 'frequent', labelKey: 'artistScopeFrequent' },
  { id: 'recent', labelKey: 'artistScopeRecent' },
] as const

const panel = ref<HTMLDialogElement | null>(null)
const doneButton = ref<HTMLButtonElement | null>(null)
const dialogOpen = ref(false)
const revealed = ref(false)
const dialogMotion = useFluidDialog(panel)
const titleId = useId()
const limitHintActive = ref(false)

const assets = useShowcaseAssets(undefined, () => revealed.value)
const sampleIndex = computed(() => buildArtistSampleIndex(assets.entries.value))

async function openPicker(event: MouseEvent) {
  const source = event.currentTarget as HTMLElement
  revealed.value = true
  await nextTick()
  if (!source.isConnected) return
  if (!previewArtistId.value) {
    previewArtistId.value = selectedBaseIds.value[0] || filteredOptions.value[0]?.id || ''
  }
  dialogMotion.open(source)
  dialogOpen.value = Boolean(panel.value?.open)
}

function closePicker() {
  dialogMotion.close(() => { dialogOpen.value = false })
}

function onBackdrop(event: MouseEvent) {
  if (isBackdropClick(event, panel.value)) closePicker()
}

function onPickerKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  event.stopPropagation()
  closePicker()
}

const { recordUsage, frequentTop3Ids, recentIds } = useArtistStyleFunnel(ARTIST_STYLE_OPTIONS)
const { featuredArtistIds } = useFeaturedArtists()

const searchDocuments = computed(() => new Map(ARTIST_STYLE_OPTIONS.map(option => [option.id, [
  option.name,
  option.id,
  option.cnName || '',
  option.description,
  option.masterpiece || '',
  option.bestFor || '',
  ...(option.works || []),
  ...(option.traits || []).map(trait => ARTIST_TRAIT_LABELS[trait]),
  ...(option.keywords || []),
].join(' ').toLocaleLowerCase()])))

const hasActiveFilters = computed(() =>
  Boolean(query.value.trim() || currentCategory.value !== 'all' || currentScope.value !== 'all' || activeTraits.value.length),
)

const filteredOptions = computed(() => {
  const needle = query.value.trim().toLocaleLowerCase()
  let list = ARTIST_STYLE_OPTIONS
  if (!needle && currentScope.value !== 'all') {
    const ids = currentScope.value === 'frequent' ? frequentTop3Ids.value : recentIds.value
    list = list.filter(option => ids.includes(option.id))
  }
  if (currentCategory.value !== 'all') {
    list = list.filter(option => option.category === currentCategory.value)
  }
  if (activeTraits.value.length) {
    list = list.filter(option => activeTraits.value.every(trait => option.traits?.includes(trait)))
  }
  let matched = list
  if (needle) {
    const documents = searchDocuments.value
    matched = list.filter(option => documents.get(option.id)?.includes(needle))
  }
  return sortByStyleFunnel(matched, featuredArtistIds.value, frequentTop3Ids.value, props.curatedArtistStyles || [])
})

const focusedArtist = computed<ArtistStyleOption | null>(() => {
  if (previewArtistId.value) {
    const direct = OPTIONS_BY_ID.get(previewArtistId.value)
    if (direct) return direct
  }
  return selectedItems.value[0]?.option ?? filteredOptions.value[0] ?? null
})

function previewArtist(id: string) {
  previewArtistId.value = id
}

function previewCombo(artistIds: readonly string[]) {
  const first = artistIds.map(parseArtistStyleItem).find(Boolean)
  if (first) previewArtistId.value = first.id
}

function toggleTrait(trait: ArtistTraitId) {
  if (activeTraits.value.includes(trait)) {
    activeTraits.value = activeTraits.value.filter(item => item !== trait)
  } else {
    activeTraits.value = [...activeTraits.value, trait]
  }
}

function resetFilters() {
  query.value = ''
  currentCategory.value = 'all'
  currentScope.value = 'all'
  activeTraits.value = []
}

function cardThumbUrl(artistId: string): string {
  const entry = primaryArtistSample(sampleIndex.value.byArtist.get(artistId))
  return entry ? assets.thumbUrl(entry.id) : ''
}

function hasSignatureSample(artistId: string): boolean {
  return Boolean(sampleIndex.value.byArtist.get(artistId)?.signature)
}

function comboThumbs(artistIds: readonly string[]): Array<{ id: string; src: string }> {
  const result: Array<{ id: string; src: string }> = []
  for (const raw of artistIds) {
    const parsed = parseArtistStyleItem(raw)
    if (!parsed) continue
    const src = cardThumbUrl(parsed.id)
    if (src) result.push({ id: parsed.id, src })
  }
  return result
}

function cardWorkLine(option: ArtistStyleOption): string {
  if (option.works?.length) return option.works.slice(0, 2).join(' · ')
  return option.masterpiece || ''
}

const selectionSummary = computed(() => {
  if (!selectedItems.value.length) return t('artistNotEnabled')
  return selectedItems.value.map(item => {
    const name = item.option.cnName || item.option.name
    return props.engine !== 'moss' && item.weight !== 1 ? `${name}(${item.weight})` : name
  }).join(' + ')
})

const engineLabel = computed(() => props.engine === 'sd' ? 'WAI / Illustrious' : props.engine === 'anima' ? 'Anima' : props.engine === 'moss' ? 'MOSS' : 'Krea 2')
const modelTokens = computed(() => {
  if (!selectedItems.value.length) return ''
  if (props.engine === 'krea2') return artistStyleProse(props.selected, 'krea2')
  if (props.engine === 'moss') return mossArtistTags(props.selected).map(tag => tag.replace(/_/g, ' ')).join(', ')
  return artistTagsForEngine(props.selected, props.engine).join(', ')
})

function removeSelected(id: string, event: MouseEvent) {
  if (document.activeElement === event.currentTarget) doneButton.value?.focus({ preventScroll: true })
  toggle(id)
}

function cycleWeight(id: string) {
  const current = [...selectedItems.value]
  const item = current.find(x => x.id === id)
  if (!item) return
  let nextWeight = 1
  if (item.weight === 1) nextWeight = 1.15
  else if (item.weight >= 1.1) nextWeight = 0.7
  else nextWeight = 1
  const next = current.map(x => x.id === id ? serializeArtistStyleItem(x.id, nextWeight) : serializeArtistStyleItem(x.id, x.weight))
  emit('update:selected', next)
}

function weightClass(weight: number): string {
  if (weight >= 1.1) return 'dominant'
  if (weight <= 0.8) return 'subtle'
  return 'standard'
}

function weightLabel(weight: number): string {
  if (weight >= 1.1) return t('artistWeightDominant', { weight })
  if (weight <= 0.8) return t('artistWeightSubtle', { weight })
  return t('artistWeightStandard', { weight })
}

function toggle(id: string) {
  previewArtistId.value = id
  const current = [...selectedItems.value]
  const existingIdx = current.findIndex(item => item.id === id)
  if (existingIdx >= 0) {
    limitHintActive.value = false
    const next = current.filter((_, idx) => idx !== existingIdx)
    emit('update:selected', next.map(item => serializeArtistStyleItem(item.id, item.weight)))
    return
  }
  if (current.length >= ARTIST_STYLE_LIMIT) {
    limitHintActive.value = true
    emit('limit-reached', ARTIST_STYLE_LIMIT)
    return
  }
  recordUsage([id])
  limitHintActive.value = false
  const opt = OPTIONS_BY_ID.get(id)
  if (!opt) return
  const next = [...current, { id, weight: 1, option: opt }]
  emit('update:selected', next.map(item => serializeArtistStyleItem(item.id, item.weight)))
}

function clearSelected() {
  limitHintActive.value = false
  emit('update:selected', [])
}

const activeArtistKey = computed(() => normalizeArtistStyleIds(props.selected).sort().join('\0'))
const comboCards = computed(() => ARTIST_COMBO_PRESETS.map(combo => {
  const targetKey = normalizeArtistStyleIds(combo.artistIds).sort().join('\0')
  return {
    ...combo,
    active: activeArtistKey.value === targetKey,
    thumbs: comboThumbs(combo.artistIds),
  }
}))

function isComboActive(artistIds: readonly string[]): boolean {
  const currentNorm = normalizeArtistStyleIds(props.selected).sort()
  const targetNorm = normalizeArtistStyleIds(artistIds).sort()
  if (currentNorm.length !== targetNorm.length) return false
  return currentNorm.every((val, idx) => val === targetNorm[idx])
}

function applyCombo(artistIds: readonly string[]) {
  if (isComboActive(artistIds)) {
    clearSelected()
  } else {
    const baseIds = artistIds.map(parseArtistStyleItem).filter(Boolean).map(x => x!.id)
    if (baseIds[0]) previewArtistId.value = baseIds[0]
    recordUsage(baseIds)
    limitHintActive.value = false
    emit('update:selected', [...artistIds])
  }
}
</script>

<style scoped src="@/assets/css/artist-style-picker.css"></style>
