<template>
  <section class="character-bookshelf tw:min-w-0 tw:rounded-xl tw:text-primary" :class="{ 'is-keyboard-input': keyboardInput }" :aria-label="t('shelf')" @keydown.capture="keyboardInput = true" @pointerdown.capture="keyboardInput = false">
    <header class="bookshelf-header tw:flex tw:items-center tw:justify-between tw:gap-s-5">
      <p class="bookshelf-total tw:m-0 tw:text-secondary tw:text-body-sm"><span class="bookshelf-stat"><ArchiveIcon name="character" /><strong>{{ items.length }}</strong> {{ t('charactersUnit') }}</span><span class="bookshelf-stat"><ArchiveIcon name="book" /><strong>{{ groups.length }}</strong> {{ t('seriesUnit') }}</span></p>
      <div class="bookshelf-modes studio-segments tw:relative tw:isolate tw:flex tw:gap-s-1 tw:shrink-0 tw:p-s-1 tw:rounded-pill" data-fluid-glass role="group" :aria-label="t('browseMode')">
        <AnimatedSelection stretch />
        <button type="button" :aria-pressed="showingShelf" @click="switchMode('shelf')"><ArchiveIcon name="gallery" />{{ t('seriesShelf') }}</button>
        <button type="button" :aria-pressed="!showingShelf" @click="switchMode('characters')"><ArchiveIcon name="character" />{{ t('allCharacters') }}</button>
      </div>
    </header>

    <div class="bookshelf-search-row tw:flex tw:items-center tw:gap-s-4 tw:mt-s-4 tw:pb-s-4">
      <StudioSearch :id="searchId" ref="searchInput" v-model="query" class="bookshelf-search" :label="t('searchShelf')" :placeholder="t('searchShelfHint')" @keydown="onSearchKeydown" />
    </div>

    <div v-content-motion:[shelfMotionDir]="`${showingShelf}:${series}:${page}`">
    <template v-if="showingShelf">
      <div v-if="groups.length" ref="shelfGrid" class="bookshelf-grid tw:grid" role="group" :aria-label="t('seriesShelf')">
        <article v-for="(group, groupIndex) in visibleGroups" :key="group.key" class="bookshelf-work tw:min-w-0 tw:flex tw:flex-col tw:items-center tw:rounded-lg tw:cursor-pointer">
        <button type="button" class="bookshelf-open tw:w-full tw:flex tw:flex-col tw:items-center tw:p-0 tw:rounded-lg tw:cursor-pointer" :data-franchise="group.key" :aria-label="t('seriesCount', { series: group.label, count: group.count })" @click="enterGroup(group.key)">
          <span class="bookshelf-cover-stage tw:relative tw:block tw:w-full tw:mb-s-4 tw:isolate" :class="{ 'is-empty': !group.covers.length }" aria-hidden="true">
            <span v-for="(cover, index) in group.covers" :key="cover.id" class="bookshelf-cover tw:absolute tw:left-[21%] tw:top-[5%] tw:w-[58%] tw:h-[86%] tw:rounded-lg tw:overflow-hidden" :data-slot="coverSlot(group.key, index, group.covers.length)">
              <CharacterPortrait :preview="shelfPortrait(cover.image)" :src="cover.image" :fallback="cover.fullImage" :name="cover.name" :eager="groupIndex < 8 && index === 0" />
            </span>
            <span v-if="!group.covers.length" class="bookshelf-cover-placeholder tw:absolute tw:flex tw:flex-col tw:items-center tw:justify-center tw:gap-s-3 tw:rounded-lg tw:text-muted tw:text-label-xs"><ArchiveIcon name="gallery" /><span>{{ t('coverPending') }}</span></span>
          </span>
          <span class="bookshelf-work-caption"><span class="bookshelf-work-title tw:max-w-full tw:text-body tw:font-semibold tw:leading-body">{{ group.label }}</span><span class="bookshelf-work-count tw:flex tw:items-center tw:gap-s-2 tw:mt-s-2 tw:text-secondary tw:text-label">{{ t('characterCount', { count: group.count }) }}<ArchiveIcon name="chevron-down" /></span></span>
          <CardEdgeLight />
        </button>
        <div v-if="group.covers.length > 1" class="bookshelf-flip-row tw:flex tw:items-center tw:justify-center tw:gap-s-2 tw:w-full tw:mt-s-2 tw:text-secondary tw:text-label-xs">
          <span aria-live="polite">{{ activeCover(group.key, group.covers)?.name }}</span>
          <button type="button" :aria-label="t('nextCover', { series: group.label })" @click="advanceCover(group.key, group.covers.length)"><ArchiveIcon name="refresh" /><span>{{ coverOffset(group.key, group.covers.length) + 1 }} / {{ group.covers.length }}</span></button>
        </div>
        </article>
      </div>
      <p v-else class="bookshelf-empty tw:text-center tw:text-secondary" role="status">{{ t('emptyDirectory') }}</p>
    </template>

    <template v-else>
      <div class="bookshelf-results-heading tw:flex tw:items-center tw:gap-s-4 tw:flex-wrap">
        <button type="button" class="bookshelf-text-button bookshelf-back" @click="backToShelf"><ArchiveIcon name="chevron-down" />{{ t('backToShelf') }}</button>
        <h2 ref="resultsHeading" tabindex="-1">{{ term ? t('searchResults') : activeGroup?.label || t('allCharacters') }}</h2>
        <span role="status">{{ t('characterCount', { count: results.length }) }}</span>
      </div>
      <div ref="characterGrid" class="bookshelf-characters tw:grid" role="group" :aria-label="t('characterList')">
        <button v-for="(item, itemIndex) in visibleResults" :key="item.id" type="button" class="bookshelf-character tw:relative tw:flex tw:flex-col tw:items-stretch tw:min-w-0 tw:p-s-2 tw:rounded-lg tw:text-primary tw:text-left tw:cursor-pointer" :data-character="item.id" :data-list-key="item.id" :aria-pressed="selectedId === item.id" @click="emit('select', item.id)">
          <CharacterPortrait :preview="shelfPortrait(item.image)" :src="item.image" :fallback="item.fullImage" :name="item.name" :eager="itemIndex < 8" />
          <span class="bookshelf-character-copy tw:grid tw:gap-s-1"><strong>{{ item.name }}</strong><small>{{ franchiseLabel(franchiseKey(item.source)) || t('unknownSeries') }}</small></span>
          <span v-if="selectedId === item.id" class="bookshelf-selected tw:absolute tw:right-s-3 tw:top-s-3 tw:grid tw:w-[28px] tw:h-[28px] tw:rounded-pill tw:text-primary"><ArchiveIcon name="success" /><span class="sr-only">{{ t('selectedCharacter') }}</span></span>
          <CardEdgeLight />
        </button>
      </div>
      <div v-if="!results.length" class="bookshelf-empty tw:text-center tw:text-secondary" role="status">
        <ArchiveIcon name="search" /><p>{{ t('emptySearch') }}</p>
        <button type="button" class="bookshelf-text-button" @click="clearQuery">{{ t('clearSearch') }}</button>
      </div>
    </template>
    <StudioPagination v-if="pageCount > 1" class="tw:mt-s-6" :model-value="page" :pages="pageCount" :label="showingShelf ? t('shelfPages') : t('characterPages')" @update:model-value="changePage" />
    </div>
  </section>
</template>

<script lang="ts">
import { computed, ref, watch, type MaybeRefOrGetter, toValue, nextTick, onScopeDispose, useId } from 'vue'
import type { DirectoryCharacter } from '@/components/library/CharacterDirectory.vue'
import { franchiseKey, franchiseLabel } from '@/utils/franchiseLabel'

const PAGE_SIZE = 24
const zhCollator = new Intl.Collator('zh-CN')
const labelCache = new Map<string, string>()
function cachedFranchiseLabel(key: string): string {
  let label = labelCache.get(key)
  if (label === undefined) {
    label = franchiseLabel(key) || ''
    labelCache.set(key, label)
  }
  return label
}

export interface CharacterBookshelfState {
  query: string
  mode: 'shelf' | 'characters'
  series: string | null
  page: number
}

export function useCharacterBookshelf(items: MaybeRefOrGetter<readonly DirectoryCharacter[]>, initial?: CharacterBookshelfState) {
  const query = ref(initial?.query ?? '')
  const mode = ref(initial?.mode ?? 'shelf')
  const series = ref(initial?.series ?? null)
  const page = ref(initial?.page ?? 1)
  const term = computed(() => query.value.trim().toLocaleLowerCase())
  const keyed = computed(() => toValue(items).map(item => ({ item, key: franchiseKey(item.source) })))
  const searchIndexed = computed(() => {
    if (!term.value) return null
    return keyed.value.map(({ item, key }) => ({
      item, key, name: item.name.toLocaleLowerCase(),
      text: [item.id, item.name, item.source, cachedFranchiseLabel(key), ...(item.aliases || [])].join(' ').toLocaleLowerCase(),
    }))
  })
  const groups = computed(() => {
    const grouped = new Map<string, DirectoryCharacter[]>()
    for (const { item, key } of keyed.value) {
      const members = grouped.get(key) || []
      members.push(item)
      grouped.set(key, members)
    }
    return [...grouped].map(([key, members]) => ({
      key, label: cachedFranchiseLabel(key) || t('unknownSeries'), count: members.length,
      // 只用目录已有画像；待生成占位不作为封面，也不复制少量画像来凑叠卡。
      covers: members.filter(item => item.image?.trim() && !item.image.includes('portrait-pending')).slice(0, 5),
    })).sort((a, b) => b.count - a.count || zhCollator.compare(a.label, b.label))
  })
  const activeGroup = computed(() => groups.value.find(group => group.key === series.value))
  const showingShelf = computed(() => mode.value === 'shelf' && !term.value && series.value === null)
  const results = computed(() => {
    const keyword = term.value, selectedSeries = series.value
    if (!keyword) {
      if (selectedSeries === null) return keyed.value.map(row => row.item)
      const list: DirectoryCharacter[] = []
      for (const row of keyed.value) if (row.key === selectedSeries) list.push(row.item)
      return list
    }
    const exact: DirectoryCharacter[] = [], remaining: DirectoryCharacter[] = []
    // Exact names come first; both groups retain the original catalogue order.
    for (const row of searchIndexed.value || []) {
      if (!row.text.includes(keyword)) continue
      if (row.name === keyword) exact.push(row.item)
      else remaining.push(row.item)
    }
    return exact.length ? exact.concat(remaining) : remaining
  })
  const pageCount = computed(() => Math.max(1, Math.ceil((showingShelf.value ? groups.value.length : results.value.length) / PAGE_SIZE)))
  const visibleGroups = computed(() => groups.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE))
  const visibleResults = computed(() => results.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE))
  watch([query, mode, series], () => { page.value = 1 })
  watch(pageCount, count => { page.value = Math.min(page.value, count) }, { immediate: true })

  function openGroup(key: string) { series.value = key; query.value = ''; mode.value = 'characters' }
  function changeMode(value: 'shelf' | 'characters') { mode.value = value; series.value = null; query.value = '' }
  function clearSearch() { query.value = '' }
  function snapshot(): CharacterBookshelfState { return { query: query.value, mode: mode.value, series: series.value, page: page.value } }

  return { query, mode, series, page, term, groups, visibleGroups, activeGroup, showingShelf, results, pageCount, visibleResults, openGroup, changeMode, clearSearch, snapshot }
}
</script>

<script setup lang="ts">
import { characterLibraryText as t } from '@/i18n/characterLibrary'
import { captureScrollAnchor, restoreScrollAnchor, type ScrollAnchor } from '@/utils/scrollAnchor'
import { resolveRuntimeUrl } from '@/platform/runtimeUrl'
import { scheduleIdlePrewarm } from '@/utils/asyncPanelCache'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import CharacterPortrait, { warmCharacterPortraits } from './CharacterPortrait.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioPagination from '@/components/ui/StudioPagination.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import CardEdgeLight from '@/components/visual/CardEdgeLight.vue'
import { useListTransition } from '@/composables/useListTransition'
import { cancelSharedCoverFlight, captureSharedCover, playSharedCoverFlight } from '@/utils/sharedElementFlight'

const props = defineProps<{ items: readonly DirectoryCharacter[]; selectedId?: string; initialState?: CharacterBookshelfState }>()
const emit = defineEmits<{ select: [id: string] }>()
const searchId = useId()
const searchInput = ref<InstanceType<typeof StudioSearch> | null>(null)
const shelfGrid = ref<HTMLElement | null>(null)
const characterGrid = ref<HTMLElement | null>(null)
const resultsHeading = ref<HTMLElement | null>(null)
const keyboardInput = ref(false)
let shelfAnchor: ScrollAnchor | null = null
let shelfPage = props.initialState?.mode === 'shelf' ? props.initialState.page : 1
let cancelRestore = () => {}
let revision = 0
function interruptNavigation() { cancelRestore(); cancelSharedCoverFlight(); return ++revision }
onScopeDispose(interruptNavigation)
const coverOffsets = ref<Record<string, number>>({})
function shelfPortrait(source?: string) {
  if (source?.startsWith('/api/character-art/') && source.endsWith('/thumbnail.png')) {
    return source.slice(0, -'thumbnail.png'.length) + 'shelf.webp'
  }
}
function coverOffset(key: string, length: number) {
  return length > 0 ? (coverOffsets.value[key] || 0) % length : 0
}
function coverSlot(key: string, index: number, length: number) {
  if (length <= 1) return 0
  return (index - coverOffset(key, length) + length) % length
}
function activeCover(key: string, covers: readonly DirectoryCharacter[]) {
  return covers[coverOffset(key, covers.length)]
}
function advanceCover(key: string, length: number) {
  if (length <= 1) return
  coverOffsets.value[key] = (coverOffset(key, length) + 1) % length
}
const { query, series, page, term, groups, visibleGroups, activeGroup, showingShelf, results, pageCount, visibleResults, openGroup, changeMode, clearSearch, snapshot } = useCharacterBookshelf(() => props.items, props.initialState)
const shelfMotionDir = ref<'up' | 'fade'>('up')
watch([showingShelf, series, page], ([nextShelf, nextSeries], [prevShelf, prevSeries]) => {
  shelfMotionDir.value = nextShelf === prevShelf && nextSeries === prevSeries ? 'fade' : 'up'
}, { flush: 'sync' })
function portraitUrlFor(item: DirectoryCharacter): string {
  const raw = shelfPortrait(item.image) || item.image || item.fullImage || ''
  return raw && !raw.includes('portrait-pending') ? resolveRuntimeUrl(raw) : ''
}
watch([showingShelf, page, groups, results], (_, __, onCleanup) => {
  const urls: string[] = []
  const targets = [page.value + 1, page.value - 1].filter(p => p >= 1 && p <= pageCount.value)
  for (const targetPage of targets) {
    const start = (targetPage - 1) * PAGE_SIZE
    if (showingShelf.value) {
      for (const group of groups.value.slice(start, start + PAGE_SIZE)) {
        const lead = group.covers[0]
        if (lead) { const url = portraitUrlFor(lead); if (url) urls.push(url) }
      }
    } else {
      for (const item of results.value.slice(start, start + PAGE_SIZE)) {
        const url = portraitUrlFor(item)
        if (url) urls.push(url)
      }
    }
  }
  if (!urls.length) return
  onCleanup(scheduleIdlePrewarm([() => warmCharacterPortraits(urls)], 120))
}, { immediate: true })
useListTransition(characterGrid, () => visibleResults.value.map(item => item.id))

function focusResults() {
  const heading = resultsHeading.value
  if (!heading) return
  heading.focus({ preventScroll: true })
  const offset = Number.parseFloat(getComputedStyle(heading).scrollMarginTop)
  if (heading.getBoundingClientRect().top < offset) heading.scrollIntoView({ block: 'start', behavior: 'instant' })
}
async function enterGroup(key: string) {
  const group = groups.value.find(item => item.key === key)
  const leadId = group ? activeCover(key, group.covers)?.id : undefined
  const coverEl = shelfGrid.value?.querySelector<HTMLElement>(`[data-franchise="${CSS.escape(key)}"] .bookshelf-cover[data-slot="0"]`)
  const cover = captureSharedCover(coverEl)
  const version = interruptNavigation(); shelfAnchor = captureScrollAnchor()
  shelfPage = page.value
  openGroup(key); await nextTick()
  if (version !== revision) return
  focusResults()
  if (cover) {
    const targetCard = (leadId && characterGrid.value?.querySelector<HTMLElement>(`[data-character="${CSS.escape(leadId)}"] .character-portrait`))
      || characterGrid.value?.querySelector<HTMLElement>('.bookshelf-character .character-portrait')
    playSharedCoverFlight(cover, targetCard)
  }
}
async function switchMode(value: 'shelf' | 'characters') {
  if (value === 'shelf' && showingShelf.value || value === 'characters' && !showingShelf.value && series.value === null && !term.value) return
  const version = interruptNavigation()
  if (showingShelf.value) { shelfAnchor = captureScrollAnchor(); shelfPage = page.value }
  changeMode(value); await nextTick()
  if (version !== revision) return
  if (value === 'shelf') { page.value = Math.min(shelfPage, pageCount.value); await nextTick() }
  if (version !== revision) return
  if (value === 'shelf' && shelfAnchor) cancelRestore = restoreScrollAnchor(shelfAnchor, { immediate: true, shouldContinue: () => version === revision && showingShelf.value })
  searchInput.value?.focus({ preventScroll: true })
}
async function backToShelf() {
  const key = series.value
  const group = key ? groups.value.find(item => item.key === key) : undefined
  const leadId = key && group ? activeCover(key, group.covers)?.id : undefined
  const sourcePortrait = (leadId && characterGrid.value?.querySelector<HTMLElement>(`[data-character="${CSS.escape(leadId)}"] .character-portrait`))
    || characterGrid.value?.querySelector<HTMLElement>('.bookshelf-character .character-portrait')
  const cover = captureSharedCover(sourcePortrait)
  const version = interruptNavigation()
  changeMode('shelf')
  await nextTick()
  if (version !== revision) return
  page.value = Math.min(shelfPage, pageCount.value)
  await nextTick()
  if (version !== revision) return
  if (shelfAnchor) cancelRestore = restoreScrollAnchor(shelfAnchor, { immediate: true, shouldContinue: () => version === revision && showingShelf.value })
  const origin = [...(shelfGrid.value?.querySelectorAll<HTMLButtonElement>('[data-franchise]') || [])].find(button => button.dataset.franchise === key)
  ;(origin || searchInput.value)?.focus({ preventScroll: true })
  if (cover && origin) {
    const targetCover = origin.querySelector<HTMLElement>('.bookshelf-cover[data-slot="0"]') ?? origin
    playSharedCoverFlight(cover, targetCover)
  }
}
async function clearQuery() { const version = interruptNavigation(); clearSearch(); await nextTick(); if (version === revision) searchInput.value?.focus() }
async function changePage(value: number) {
  const version = interruptNavigation(); page.value = value; await nextTick()
  if (version !== revision) return
  if (showingShelf.value) {
    const target = shelfGrid.value?.querySelector<HTMLButtonElement>('[data-franchise]')
    target?.focus({ preventScroll: true }); target?.scrollIntoView({ block: 'center', behavior: 'instant' })
  } else focusResults()
}
function onSearchKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    ;(showingShelf.value ? shelfGrid.value : characterGrid.value)?.querySelector<HTMLButtonElement>('button')?.focus()
  }
  if (event.key === 'Enter' && term.value && visibleResults.value[0]) {
    event.preventDefault()
    emit('select', visibleResults.value[0].id)
  }
}
async function focusSelected() {
  await nextTick()
  const selected = [...(characterGrid.value?.querySelectorAll<HTMLButtonElement>('[data-character]') || [])].find(button => button.dataset.character === props.selectedId)
  ;(selected || searchInput.value)?.focus({ preventScroll: true })
}
defineExpose({ focusSelected, snapshot })
</script>

<style scoped>
@reference "../../assets/css/tailwind.css";
.character-bookshelf { padding: clamp(20px, 2.5vw, 32px); border: 1px solid var(--border-soft); background: var(--bg-surface); }
.bookshelf-total { display:flex; flex-wrap:wrap; gap:var(--s-3); }
.bookshelf-stat { display:inline-flex; align-items:center; gap:var(--s-2); padding:var(--s-2) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-base); }
.bookshelf-stat > .archive-icon { width:18px; height:18px; color:var(--accent); }
.bookshelf-total strong { color:var(--text-primary); font:600 var(--fs-body)/var(--lh-label) var(--font-mono); }
.bookshelf-modes { --selection-radius:var(--r-pill); border: 1px solid transparent; background: var(--bg-base); }
.bookshelf-modes button { @apply tw:relative; z-index:var(--z-raised); @apply tw:inline-flex tw:items-center tw:justify-center tw:gap-s-2; border: 1px solid transparent; @apply tw:rounded-pill; padding: var(--s-2) var(--s-4); @apply tw:min-h-[40px]; background: transparent; @apply tw:text-secondary; font: inherit; @apply tw:text-label tw:cursor-pointer; }
.bookshelf-modes button[aria-pressed="true"] { @apply tw:text-primary; }
.bookshelf-search-row { border-bottom: 0; }
.bookshelf-search { flex:1; @apply tw:max-w-[620px]; }
.bookshelf-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); column-gap: clamp(20px, 3vw, 48px); @apply tw:gap-y-s-6; padding: var(--s-5) 0 var(--s-3); }
.bookshelf-open { position:relative; isolation:isolate; padding:var(--s-2); border:1px solid var(--border-soft); background:var(--bg-base); color:inherit; font:inherit; box-shadow:inset 0 1px 0 var(--glass-highlight); }
.bookshelf-open::before { content:''; position:absolute; inset:0; z-index:-1; border-radius:inherit; background:var(--bg-hover); opacity:0; transition:opacity var(--motion-route) var(--ease-out); }
.bookshelf-flip-row > span { @apply tw:min-w-0 tw:max-w-[60%] tw:overflow-hidden tw:text-ellipsis tw:whitespace-nowrap; }
.bookshelf-flip-row button { @apply tw:flex tw:items-center tw:gap-s-1 tw:shrink-0 tw:min-h-[36px]; padding:var(--s-1) var(--s-2); border:1px solid transparent; @apply tw:rounded-md; background:transparent; @apply tw:text-secondary; font:inherit; @apply tw:cursor-pointer; }
.bookshelf-flip-row button:hover { background:var(--bg-base); @apply tw:text-primary; }
.bookshelf-work { padding: var(--s-2) 0 var(--s-4); border: 0; background: transparent; color: inherit; font: inherit; }
.bookshelf-cover-stage { aspect-ratio: 1.15; }
.bookshelf-cover { border:3px solid var(--bg-surface); background:var(--bg-elevated); box-shadow:var(--shadow-md); transform-origin:center 85%; transition:transform var(--motion-art-hover) var(--spring-soft); }
.bookshelf-cover :deep(.character-portrait) { @apply tw:w-full tw:h-full; border: 0; border-radius: 0; }
.bookshelf-cover :deep(img) { transform: none; }
.bookshelf-cover[data-slot="0"] { --cover-rest:translateY(-3%) scale(1); z-index:calc(var(--z-base) + 4); }
.bookshelf-cover[data-slot="1"] { --cover-rest:translate(-12%,2%) rotate(-6deg) scale(0.96); z-index:calc(var(--z-base) + 3); }
.bookshelf-cover[data-slot="2"] { --cover-rest:translate(12%,3%) rotate(6deg) scale(0.96); z-index:calc(var(--z-base) + 2); }
.bookshelf-cover[data-slot="3"] { --cover-rest:translate(-17%,6%) rotate(-10deg) scale(0.92); z-index:calc(var(--z-base) + 1); }
.bookshelf-cover[data-slot="4"] { --cover-rest:translate(17%,6%) rotate(10deg) scale(0.92); z-index:var(--z-base); }
.bookshelf-cover { transform:var(--cover-rest); }
.bookshelf-work-caption { display:grid; width:100%; min-width:0; padding:0 var(--s-3) var(--s-3); text-align:left; }
.bookshelf-work-title { overflow-wrap:anywhere; }
.bookshelf-work-count { justify-content:space-between; }
.bookshelf-work-count .archive-icon { width:24px; height:24px; padding:4px; border:1px solid var(--border-soft); border-radius:var(--r-pill); transform:rotate(-90deg); color:var(--accent); transition:transform var(--motion-route) var(--spring-soft); }
.bookshelf-cover-placeholder { inset: 5% 21% 9%; border: 1px dashed var(--border-soft); background: var(--bg-base); }
.bookshelf-cover-placeholder > .archive-icon { @apply tw:text-glyph; }
.bookshelf-text-button { @apply tw:inline-flex tw:items-center tw:justify-center tw:gap-s-2 tw:min-h-[40px] tw:p-s-2; border: 0; @apply tw:rounded-sm; background: transparent; @apply tw:text-accent; font: inherit; @apply tw:text-label tw:cursor-pointer tw:shrink-0; }
.bookshelf-text-button:hover { background: transparent; }
.bookshelf-results-heading { margin: var(--s-5) 0 var(--s-4); }
.bookshelf-results-heading h2 { @apply tw:m-0 tw:text-body-lg tw:leading-body tw:font-semibold; scroll-margin-top:calc(var(--desktop-chrome-height,0px) + var(--app-navigation-height,80px) + var(--s-4)); }
.bookshelf-results-heading > span { @apply tw:ml-auto tw:text-muted tw:text-label; }
.bookshelf-back .archive-icon { transform: rotate(90deg); }
.bookshelf-characters { grid-template-columns: repeat(6, minmax(0, 1fr)); gap: var(--s-5) var(--s-4); }
.bookshelf-character { border:1px solid var(--border-soft); background:var(--bg-base); font:inherit; box-shadow:inset 0 1px 0 var(--glass-highlight); }
/* A quiet card edge; fade a prepainted shadow instead of animating its blur. */
.bookshelf-character::before { content: ''; position: absolute; inset: -1px; border: 1px solid var(--border-strong); border-radius: inherit; box-shadow: var(--shadow-sm); opacity: 0; pointer-events: none; }
.bookshelf-character:focus-visible::before { opacity: 1; }
.bookshelf-character :deep(.character-portrait) { @apply tw:w-full tw:h-auto; aspect-ratio:.78; border:0; @apply tw:rounded-md; transition:transform var(--motion-route) var(--spring-soft); }
.bookshelf-character :deep(img) { transform:none; transition:transform var(--motion-art-hover) var(--spring-soft); }
.bookshelf-character-copy { padding: var(--s-3) var(--s-1) var(--s-1); overflow-wrap: anywhere; }
.bookshelf-character-copy strong { @apply tw:text-body-sm tw:font-semibold tw:leading-label; }
.bookshelf-character-copy small { @apply tw:text-secondary tw:text-label-xs tw:leading-body; display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; }
.bookshelf-character[aria-pressed="true"] { @apply tw:border-strong; background: var(--bg-elevated); box-shadow: var(--selection-shadow); }
.bookshelf-selected { place-items: center; border: 1px solid var(--border-strong); background: var(--bg-surface); box-shadow: var(--shadow-sm); }
.bookshelf-empty { padding: var(--s-8) var(--s-4); }
.bookshelf-empty > .archive-icon { @apply tw:text-title; }
.bookshelf-empty p { margin-block: var(--s-3); }
.character-bookshelf button:focus-visible, .bookshelf-results-heading h2:focus-visible { outline: none; box-shadow: var(--focus-shadow); }
.sr-only { @apply tw:absolute tw:w-[1px] tw:h-[1px] tw:p-0 tw:m-[-1px] tw:overflow-hidden; clip-path: inset(50%); @apply tw:whitespace-nowrap; border: 0; }
@media (hover: hover) and (pointer: fine) {
  .bookshelf-open:where(:hover:not(:focus-visible)) .bookshelf-cover[data-slot="0"] { transform:translateY(-9%); }
  .bookshelf-open:where(:hover:not(:focus-visible)) .bookshelf-cover[data-slot="1"] { transform:translate(-22%,1%) rotate(-12deg); }
  .bookshelf-open:where(:hover:not(:focus-visible)) .bookshelf-cover[data-slot="2"] { transform:translate(22%,2%) rotate(12deg); }
  .bookshelf-open:where(:hover:not(:focus-visible)) .bookshelf-cover[data-slot="3"] { transform:translate(-26%,6%) rotate(-15deg); }
  .bookshelf-open:where(:hover:not(:focus-visible)) .bookshelf-cover[data-slot="4"] { transform:translate(26%,6%) rotate(15deg); }
  .bookshelf-open:hover::before { opacity:1; }
  .bookshelf-open:where(:hover:not(:focus-visible)) .bookshelf-work-count .archive-icon { transform:translateX(3px) rotate(-90deg); }
  .bookshelf-character:where(:hover:not(:focus-visible)) :deep(.character-portrait) { transform:translateY(-6px); }
  .bookshelf-character:where(:hover:not(:focus-visible)) :deep(img) { transform:scale(1.06); }
}
@media (hover: hover) and (pointer: fine) {
  .bookshelf-character:hover::before { opacity: 1; }
}
.character-bookshelf.is-keyboard-input .bookshelf-cover { transition:none; transform:var(--cover-rest); }
.bookshelf-character:focus-visible :deep(.character-portrait),.bookshelf-character:focus-visible :deep(img) { transition:none; transform:none; }
.bookshelf-open:focus-visible .bookshelf-work-count .archive-icon { transition:none; }
@media (max-width: 1200px) {
  .bookshelf-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .bookshelf-characters { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .bookshelf-header { @apply tw:items-start; }
}
@media (max-width: 768px) {
  .character-bookshelf { @apply tw:p-s-5; }
  .bookshelf-header { @apply tw:flex-col tw:gap-s-4; }
  .bookshelf-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); @apply tw:gap-x-s-4; }
  .bookshelf-characters { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (max-width: 480px) {
  .character-bookshelf { @apply tw:p-s-4 tw:rounded-xl; }
  .bookshelf-grid { @apply tw:gap-x-s-3 tw:gap-y-s-4; }
  .bookshelf-work-title { @apply tw:text-body-sm; }
  .bookshelf-cover { border-width: 2px; @apply tw:rounded-md; }
  .bookshelf-cover-stage { @apply tw:mb-s-2; }
  .bookshelf-characters { grid-template-columns: repeat(2, minmax(0, 1fr)); @apply tw:gap-s-3; }
  .bookshelf-search-row { @apply tw:gap-s-1 tw:mt-s-4; }
  .bookshelf-results-heading { @apply tw:gap-s-2; }
}
@media (prefers-reduced-motion:reduce) {
  :root:not([data-motion='full']) .character-bookshelf :is(.bookshelf-cover,.bookshelf-work-count .archive-icon),:root:not([data-motion='full']) .bookshelf-character :deep(.character-portrait),:root:not([data-motion='full']) .bookshelf-character :deep(img),:root:not([data-motion='full']) .bookshelf-open::before { transition:none; }
  :root:not([data-motion='full']) .character-bookshelf .bookshelf-cover { transform:var(--cover-rest); }
  :root:not([data-motion='full']) .bookshelf-character :deep(.character-portrait),:root:not([data-motion='full']) .bookshelf-character :deep(img) { transform:none; }
}
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .character-bookshelf :is(.bookshelf-cover,.bookshelf-work-count .archive-icon),:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .bookshelf-character :deep(.character-portrait),:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .bookshelf-character :deep(img),:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .bookshelf-open::before { transition:none; }
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .character-bookshelf .bookshelf-cover { transform:var(--cover-rest); }
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .bookshelf-character :deep(.character-portrait),:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .bookshelf-character :deep(img) { transform:none; }
@media (forced-colors:active) { .bookshelf-open::before { display:none; } .bookshelf-open,.bookshelf-character { border-color:ButtonText; } }
</style>
