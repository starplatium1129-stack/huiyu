<template>
  <aside class="character-directory" :class="{ 'directory-catalog': catalog, 'directory-compact': compactCatalog }" :data-fluid-glass="catalog ? undefined : 'sidebar'" :aria-label="t('directory')">
    <!-- Catalog searches stay fixed while the series and result lists scroll independently. -->
    <div v-if="catalog && !compactCatalog" class="directory-rail tw:flex tw:flex-col tw:gap-s-2 tw:min-w-0 tw:min-h-0 tw:pr-s-3">
      <label :for="seriesInputId" class="directory-rail-title tw:m-0 tw:text-muted tw:text-label-xs tw:font-semibold">{{ t('filterByWork') }}</label>
      <StudioSearch :id="seriesInputId" v-model="seriesQuery" class="directory-series-search" :label="t('searchSeries')" :placeholder="t('searchSeriesHint')" :clear-on-escape="false" @keydown="onSeriesSearchKeydown" />
      <div class="directory-series tw:flex tw:flex-col tw:gap-s-1 tw:min-h-0 tw:overflow-y-auto" role="group" :aria-label="t('browseSeries')" @keydown="onRailKeys">
        <MeasuredVirtualRows ref="railRows" :items="railItems" :item-key="group => group.key" :estimate="36" v-slot="{ item: group }">
          <button type="button" :data-series="group.key" :aria-pressed="series === group.key" @click="series = group.key">{{ group.label }} <span v-if="group.key">{{ group.count }}</span></button>
        </MeasuredVirtualRows>
      </div>
    </div>
    <div class="directory-main tw:flex tw:min-h-0">
      <div class="directory-tools">
        <label class="directory-heading" :for="inputId">{{ t('searchPeopleOrSeries') }} <span v-if="!catalog">{{ items.length }}</span></label>
        <StudioSearch :id="inputId" v-model="query" class="directory-search" :label="t('searchPeopleOrSeries')" :placeholder="t('searchPeopleHint')" :autofocus="catalog" :clear-on-escape="false" @keydown="onSearchKeydown" />
        <StudioSelect v-if="!catalog || compactCatalog" virtualize v-model="series" :label="t('workFilter')" :options="seriesOptions"
          :searchable="compactCatalog && groups.length > 6" :search-placeholder="t('searchSeriesHint')" />
        <div class="directory-count"><span role="status">{{ t('foundCharacters', { count: results.length }) }}</span><button v-if="query || series" type="button" @click="clearFilters">{{ t('clearFilters') }}</button></div>
      </div>
      <div ref="list" v-content-motion:fade="series" class="directory-list tw:min-h-[120px] tw:overflow-y-auto" role="group" :aria-label="t('characterList')" @keydown="onListKeys">
        <MeasuredVirtualRows ref="characterRows" :items="visibleResults" :item-key="item => item.id" :estimate="catalog ? (compactCatalog ? 68 : 230) : 72" :threshold="24" :keep-keys="tabStopId ? [tabStopId] : []" v-slot="{ item }">
        <button v-if="catalog" type="button" class="directory-item" :data-character="item.id" :tabindex="tabStopId === item.id ? 0 : -1" @focus="focusedId = item.id" :aria-pressed="selectedId === item.id" @click="emit('select', item.id)">
          <CharacterPortrait :src="resolveRuntimeUrl(item.image)" :name="localizeCharacterName(item.id, item.name)" :eager="Boolean(pageSize)" />
          <span class="directory-label">
            <strong>{{ localizeCharacterName(item.id, item.name) }}</strong>
              <small>{{ labelForSource(item.source) }}</small>
          </span>
          <span v-if="selectedId === item.id" class="directory-selected tw:ml-auto tw:text-primary" aria-hidden="true"><ArchiveIcon name="success" /></span>
        </button>
        <StudioTooltip v-else :content="labelForSource(item.source)">
        <button type="button" class="directory-item" :data-character="item.id" :tabindex="tabStopId === item.id ? 0 : -1" @focus="focusedId = item.id" :aria-pressed="selectedId === item.id" @click="emit('select', item.id)">
          <CharacterPortrait :src="resolveRuntimeUrl(item.image)" :name="localizeCharacterName(item.id, item.name)" />
          <span class="directory-label">
            <strong>{{ localizeCharacterName(item.id, item.name) }}</strong>
              <small>{{ labelForSource(item.source) }}</small>
          </span>
          <span v-if="selectedId === item.id" class="directory-selected tw:ml-auto tw:text-primary" aria-hidden="true"><ArchiveIcon name="success" /></span>
        </button>
        </StudioTooltip>
        </MeasuredVirtualRows>
        <div v-if="!results.length" class="directory-empty tw:text-muted tw:text-label">{{ t('noMatch') }}<br />{{ t('noMatchHint') }}</div>
      </div>
      <nav v-if="pageCount > 1" class="directory-pagination tw:text-secondary tw:text-label tw:shrink-0" :aria-label="t('characterPages')">
        <button class="directory-page-turn directory-page-prev" type="button" :aria-label="t('previous')" :disabled="page === 1" @click="page--"><ArchiveIcon name="chevron-down" /></button>
        <label class="directory-page-jump"><StudioSelect v-model.number="page" :label="t('jump')" inline size="sm" :options="pageOptions" /><span>/ {{ pageCount }}</span></label>
        <button class="directory-page-turn directory-page-next" type="button" :aria-label="t('next')" :disabled="page === pageCount" @click="page++"><ArchiveIcon name="chevron-down" /></button>
      </nav>
      <div class="directory-current tw:text-label-xs tw:text-secondary tw:shrink-0"><span>{{ t('currentSelection', { name: selected ? localizeCharacterName(selected.id, selected.name) : t('none') }) }}</span><button v-if="selected" type="button" @click="locateSelected">{{ t('locate') }}</button></div>
    </div>
  </aside>
</template>
<script lang="ts">
import { franchiseKey, franchiseLabel } from '@/utils/franchiseLabel'
import { localizeCharacterName } from '@/i18n/dataDisplay'

const sharedZhCollator = new Intl.Collator('zh-CN')

function labelForSource(source: string): string {
  return franchiseLabel(franchiseKey(source))
}
</script>
<script setup lang="ts">
import { characterLibraryText as t } from '@/i18n/characterLibrary'
import { resolveRuntimeUrl } from '@/platform/runtimeUrl'

import { computed, nextTick, onUnmounted, ref, useId, watch } from 'vue'
import { useMediaQuery } from '@vueuse/core'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import CharacterPortrait, { warmCharacterPortraits } from './CharacterPortrait.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import MeasuredVirtualRows from '@/components/ui/MeasuredVirtualRows.vue'
export interface DirectoryCharacter { id: string; name: string; source: string; image?: string; fullImage?: string; aliases?: string[] }
const props = withDefaults(defineProps<{ items: DirectoryCharacter[]; selectedId: string; catalog?: boolean; pageSize?: number }>(), { catalog: false, pageSize: 0 })
const emit = defineEmits<{ select: [id: string]; dismiss: [] }>()
const inputId = useId()
const seriesInputId = useId()
const compactViewport = useMediaQuery('(max-width: 640px)')
const compactCatalog = computed(() => props.catalog && compactViewport.value)
// The series rail and the compact select replace one another. Only repair
// focus if this swap removed the active control inside a still-open dialog.
watch(compactCatalog, async () => {
  const input = document.getElementById(inputId)
  const dialog = input?.closest('dialog[open]')
  const previous = document.activeElement
  if (!dialog || !previous || !dialog.contains(previous)) return
  await nextTick()
  if (!previous.isConnected && dialog.matches('[open]') && (document.activeElement === document.body || document.activeElement === dialog))
    input?.focus({ preventScroll: true })
})
const seriesQuery = ref('')
const query = defineModel<string>('search', { default: '' })
const series = ref('')
function pageOfSelected(items: readonly DirectoryCharacter[], id: string, size: number) {
  if (!size || !id) return 1
  const index = items.findIndex(item => item.id === id)
  return index >= 0 ? Math.floor(index / size) + 1 : 1
}
const page = ref(pageOfSelected(props.items, props.selectedId, props.pageSize))
const list = ref<HTMLElement | null>(null)
type RowNavigator = { reveal(index: number): Promise<HTMLElement | null> }
const railRows = ref<RowNavigator | null>(null), characterRows = ref<RowNavigator | null>(null)
const focusedId = ref(props.selectedId)
function clearFilters() {
  const previousFocus = document.activeElement
  query.value = ''; series.value = ''
  void nextTick(() => { if (previousFocus && !previousFocus.isConnected && document.activeElement === document.body) document.getElementById(inputId)?.focus() })
}
const selected = computed(() => props.items.find(item => item.id === props.selectedId))
let locateFrame = 0
let prewarmTimer: ReturnType<typeof setTimeout> | undefined
onUnmounted(() => {
  cancelAnimationFrame(locateFrame)
  clearTimeout(prewarmTimer)
})
const groups = computed(() => {
  const counts = new Map<string, number>()
  for (const item of props.items) {
    const key = franchiseKey(item.source)
    if (!key) continue
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  return [...counts].map(([key, count]) => {
    const label = franchiseLabel(key)
    return { key, count, label, text: [key, label].join(' ').toLocaleLowerCase() }
  }).sort((a, b) => (props.catalog ? b.count - a.count : 0) || sharedZhCollator.compare(a.label, b.label))
})
watch(groups, list => {
  if (series.value && !list.some(group => group.key === series.value)) series.value = ''
})
const indexed = computed(() => props.items.map(item => {
  const key = franchiseKey(item.source)
  return { item, key, name: item.name.toLocaleLowerCase(), text: [item.id, item.name, item.source, labelForSource(item.source), ...(item.aliases || [])].join(' ').toLocaleLowerCase() }
}))
const seriesOptions = computed(() => [{ value: '', label: t('allSeries') },
  ...groups.value.map(group => ({ value: group.key, label: `${group.label} · ${group.count}` }))])
const filteredGroups = computed(() => {
  const term = seriesQuery.value.trim().toLocaleLowerCase()
  return groups.value.filter(group => group.text.includes(term))
})
const railItems = computed(() => [{ key: '', label: t('allSeries'), count: 0 }, ...filteredGroups.value])
const results = computed(() => {
  const term = query.value.trim().toLocaleLowerCase()
  const selectedSeries = series.value
  if (!term && !selectedSeries) return props.items
  // Skip building the full lowercase search index when only filtering by series.
  if (!term) return props.items.filter(item => franchiseKey(item.source) === selectedSeries)
  const exact: DirectoryCharacter[] = [], remaining: DirectoryCharacter[] = []
  for (const row of indexed.value) {
    if (selectedSeries && row.key !== selectedSeries || !row.text.includes(term)) continue
    if (row.name === term) exact.push(row.item)
    else remaining.push(row.item)
  }
  return exact.length ? exact.concat(remaining) : remaining
})
/** 选中项变化时把结果区落到它所在的页并滚入视野：打开弹窗即可看到当前角色，不用先找页。 */
watch([() => props.selectedId, () => props.pageSize], async () => {
  const targetPage = pageOfSelected(results.value, props.selectedId, props.pageSize)
  if (props.pageSize && targetPage !== page.value) page.value = targetPage
  await nextTick()
  cancelAnimationFrame(locateFrame)
  // Position the supplemental directory after the main page's first paint;
  // scrollIntoView otherwise forces the whole newly mounted page to lay out.
  locateFrame = requestAnimationFrame(() => {
    locateFrame = requestAnimationFrame(() => {
      locateFrame = 0
      const container = list.value
      const activeEl = container?.querySelector<HTMLElement>('[aria-pressed="true"]')
      if (!container || !activeEl) return
      const box = activeEl.getBoundingClientRect(), host = container.getBoundingClientRect()
      if (box.top < host.top || box.bottom > host.bottom) activeEl.scrollIntoView({ block: 'nearest' })
    })
  })
}, { immediate: true })
const pageCount = computed(() => props.pageSize ? Math.max(1, Math.ceil(results.value.length / props.pageSize)) : 1)
/** 页码跳转选项：1 … pageCount，供 StudioSelect 渲染（原生分页 <select> 已迁移）。 */
const pageOptions = computed(() => Array.from({ length: pageCount.value }, (_, i) => ({ value: i + 1, label: String(i + 1) })))
const visibleResults = computed(() => props.pageSize ? results.value.slice((page.value - 1) * props.pageSize, page.value * props.pageSize) : results.value)
const tabStopId = computed(() => visibleResults.value.find(item => item.id === focusedId.value)?.id
  || visibleResults.value.find(item => item.id === props.selectedId)?.id || visibleResults.value[0]?.id || '')
watch(() => props.selectedId, id => { focusedId.value = id })
watch(visibleResults, async items => {
  // Only repair focus when the focused result disappears; typing/filter controls keep focus.
  const focused = document.activeElement as HTMLElement | null
  if (!focused || !list.value?.contains(focused) || items.some(item => item.id === focused.dataset.character)) return
  await nextTick()
  const replacement = list.value?.querySelector<HTMLButtonElement>('button[tabindex="0"]')
  ;(replacement || document.getElementById(inputId))?.focus({ preventScroll: true })
})
watch([query, series], () => { page.value = 1 })
watch(pageCount, count => { page.value = Math.min(page.value, count) })
watch(page, () => { if (list.value) list.value.scrollTop = 0 }, { flush: 'post' })
watch([() => props.catalog, () => props.pageSize, page, results], ([isCatalog, size, currentPage, listItems]) => {
  clearTimeout(prewarmTimer)
  if (!isCatalog || !size || !listItems.length) return
  prewarmTimer = setTimeout(() => {
    const urls: string[] = []
    for (const targetPage of [currentPage + 1, currentPage - 1]) {
      if (targetPage < 1 || targetPage > Math.ceil(listItems.length / size)) continue
      const slice = listItems.slice((targetPage - 1) * size, targetPage * size)
      for (const item of slice) if (item.image) urls.push(resolveRuntimeUrl(item.image))
    }
    warmCharacterPortraits(urls)
  }, 60)
}, { immediate: true })
let focusRevision = 0
async function focusRow(rows: RowNavigator | null, index: number) {
  const revision = ++focusRevision
  const previous = document.activeElement
  const cell = await rows?.reveal(index)
  if (revision === focusRevision && cell?.isConnected && document.activeElement === previous)
    cell.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
}
function focusFirst() { void focusRow(characterRows.value, 0) }
function onListKeys(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey
    || !(event.target instanceof HTMLButtonElement) || !event.target.matches('.directory-item') || !list.value?.contains(event.target)) return
  const items = visibleResults.value, current = event.target.dataset.character
  const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
  const index = step ? (items.findIndex(item => item.id === current) + step + items.length) % items.length
    : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : -1
  if (index >= 0) { event.preventDefault(); void focusRow(characterRows.value, index) }
}
function onRailKeys(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || !(event.target instanceof HTMLButtonElement)) return
  const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1
    : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 0
  if (!step) return
  event.preventDefault()
  const current = event.target.dataset.series, items = railItems.value
  void focusRow(railRows.value, (items.findIndex(group => group.key === current) + step + items.length) % items.length)
}
/**
 * 弹窗语境（catalog）下 Esc 关闭弹窗并保留搜索，而不是让 `<input type="search">`
 * 的原生「Esc 清空输入」抢先吃掉按键：那样第一次 Esc 只清空搜索、弹窗不关，
 * 与「Esc 关闭弹窗、关闭不丢搜索上下文」的既有约定冲突。
 * 非弹窗目录（角色档案、热门场景）没有 dismiss 监听，保持浏览器原生清空行为。
 */
function onSearchKeydown(event: KeyboardEvent) {
  // 组合输入的确认、取消和候选导航由输入法处理，不触发角色选择或关闭。
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Escape' && props.catalog) {
    event.preventDefault()
    emit('dismiss')
  } else if (event.key === 'Enter' && visibleResults.value[0]) {
    event.preventDefault()
    emit('select', visibleResults.value[0].id)
  } else if (event.key === 'ArrowDown') {
    event.preventDefault()
    focusFirst()
  }
}
async function locateSelected() {
  query.value = ''; series.value = ''; seriesQuery.value = ''; await nextTick()
  const index = results.value.findIndex(item => item.id === props.selectedId)
  page.value = props.pageSize && index >= 0 ? Math.floor(index / props.pageSize) + 1 : 1
  await nextTick()
  await focusRow(characterRows.value, visibleResults.value.findIndex(item => item.id === props.selectedId))
}
function onSeriesSearchKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Escape') { event.preventDefault(); emit('dismiss') }
  else if (event.key === 'ArrowDown') { event.preventDefault(); void focusRow(railRows.value, 0) }
}
</script>
<style scoped>
@reference "../../assets/css/tailwind.css";
.character-directory { @apply tw:sticky tw:flex tw:flex-col; top:calc(var(--desktop-chrome-height,0px) + var(--app-navigation-visible-height,80px) + var(--s-2)); max-height:calc(100dvh - var(--desktop-chrome-height,0px) - var(--app-navigation-visible-height,80px) - var(--s-5)); border:1px solid var(--border-soft); @apply tw:rounded-lg; background:var(--bg-surface); @apply tw:overflow-hidden; }
.directory-main { @apply tw:flex-col; flex: 1 1 auto; }
.directory-tools { @apply tw:p-s-4 tw:grid tw:gap-s-3 tw:shrink-0; }
.directory-heading { @apply tw:flex tw:justify-between tw:text-body-sm tw:font-semibold; }
.directory-heading span, .directory-count { @apply tw:text-muted tw:text-label-xs; }
.directory-search { width:100%; min-width:0; }
/* 原生 <select> 已迁移为 StudioSelect：外观由组件统一提供；布局（宽度）落在 wrapper。 */
.directory-tools .studio-select-wrapper { @apply tw:w-full tw:min-w-0 tw:min-h-[40px]; }
.directory-count, .directory-current { @apply tw:flex tw:justify-between tw:items-center tw:gap-s-2; }
.directory-count button, .directory-current button { @apply tw:min-h-[32px] tw:px-s-2 tw:py-s-1 tw:rounded-md tw:shrink-0; border: 0; background: transparent; @apply tw:text-accent tw:cursor-pointer; font: inherit; }
.directory-count button:hover, .directory-current button:hover { background:transparent; }
.directory-list { flex: 1 1 auto; overscroll-behavior: contain; padding: 0 var(--s-2) var(--s-2); scrollbar-width: thin; scroll-padding-block: var(--s-2); }
.directory-item { @apply tw:w-full tw:flex tw:items-center tw:gap-s-3 tw:p-s-2 tw:mb-s-1 tw:text-left; background: transparent; border: 1px solid transparent; @apply tw:rounded-md tw:text-primary tw:cursor-pointer; }
.directory-item:hover { background: var(--bg-hover); }
.directory-item[aria-pressed="true"] { background:var(--bg-elevated); }
.directory-label { @apply tw:min-w-0 tw:grid tw:gap-s-1; }
.directory-label strong { @apply tw:text-body-sm tw:font-semibold; }
.directory-label small { @apply tw:text-label-xs tw:text-secondary tw:overflow-hidden tw:text-ellipsis tw:whitespace-nowrap; }
.directory-current { padding: var(--s-3) var(--s-4); border-top: 1px solid var(--border-soft); }
.directory-empty { padding: var(--s-5) var(--s-3); }
@media (max-width: 900px) { .character-directory { @apply tw:static tw:max-h-[360px]; } }
@media (prefers-reduced-motion: reduce) { :root:not([data-motion='full']) .directory-item { transition: none; } }

/* catalog：作品筛选侧栏 + 角色结果区，滚动职责分别归属筛选栏与结果列表。 */
.directory-catalog { @apply tw:static; max-height: none; @apply tw:min-h-0; flex: 1 1 auto; @apply tw:grid; grid-template-columns: minmax(0, 208px) minmax(0, 1fr); @apply tw:gap-s-4; border: 0; background: transparent; }
.directory-rail { border-right: 1px solid var(--border-soft); }
.directory-series-search { flex-shrink:0; width:100%; min-width:0; }
.directory-series { display:block; --virtual-gap:var(--s-1); overscroll-behavior: contain; padding: var(--s-1) var(--s-1) var(--s-2); scrollbar-width: thin; scroll-padding-block: var(--s-1); }
.directory-series button { border: 1px solid transparent; @apply tw:rounded-md; padding: var(--s-2) var(--s-3); @apply tw:min-h-[36px] tw:text-secondary; background: var(--bg-deep); font: inherit; @apply tw:text-label tw:cursor-pointer; }
.directory-pagination .studio-select-wrapper { @apply tw:min-h-[36px]; }
.directory-series button { @apply tw:flex tw:items-center tw:justify-between tw:gap-s-2 tw:w-full tw:min-w-0 tw:shrink-0 tw:text-left tw:leading-body; overflow-wrap: anywhere; }
.directory-series button[aria-pressed="false"]:not(:disabled):hover { background:var(--bg-hover); color:var(--text-primary); }
.directory-series button[aria-pressed="true"] { background:var(--bg-elevated); @apply tw:text-primary tw:border-strong; }
.directory-series button span { @apply tw:text-muted tw:shrink-0; }
/* 分页行给结果滚动区一个明确的下边界，让「未滚到底」与「被裁切」可区分。 */
.directory-pagination { display:grid; grid-template-columns:32px minmax(0,1fr) 32px; align-items:center; gap:var(--s-2); padding:var(--s-2) var(--s-3); border-top:1px solid var(--border-soft); }
.directory-page-jump { display:flex; align-items:center; justify-content:center; gap:var(--s-2); min-width:0; white-space:nowrap; font-variant-numeric:tabular-nums; }
.directory-page-jump .studio-select-wrapper { flex:0 1 56px; width:56px; min-width:0; }
.directory-page-jump > span { flex:none; }
.directory-page-turn { display:grid; place-items:center; width:32px; height:32px; padding:0; border:0; border-radius:var(--r-sm); background:transparent; color:var(--text-secondary); font:inherit; cursor:pointer; }
.directory-page-turn:not(:disabled):hover { background:var(--bg-hover); color:var(--text-primary); }
.directory-page-prev .archive-icon { transform:rotate(90deg); }
.directory-page-next .archive-icon { transform:rotate(-90deg); }
.directory-page-turn:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.directory-pagination button:disabled { @apply tw:text-disabled tw:cursor-default; }
.directory-catalog button:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.directory-catalog .directory-tools { padding: var(--s-3) 0 0; }
.directory-catalog .directory-list { @apply tw:min-h-0; --virtual-column-width:144px; --virtual-gap:var(--s-2); padding:var(--s-1) var(--s-1) var(--s-3); align-content:start; }
.directory-catalog .directory-item { @apply tw:relative tw:flex tw:flex-col tw:items-stretch tw:gap-s-3 tw:m-0 tw:min-w-0 tw:p-s-2; background: var(--bg-surface); @apply tw:rounded-lg; }
.directory-catalog .directory-item :deep(.character-portrait) { @apply tw:w-full tw:h-[170px]; border: 0; @apply tw:rounded-md; background: var(--bg-elevated); }
.directory-catalog .directory-item :deep(.character-portrait img) { transform: none; object-position: center 20%; }
.directory-catalog .directory-label { padding: 0 var(--s-1) var(--s-2); }
.directory-catalog .directory-label small { @apply tw:whitespace-normal tw:leading-body; }
.directory-catalog .directory-selected { @apply tw:absolute tw:top-s-3 tw:right-s-3 tw:grid; place-items: center; @apply tw:w-[28px] tw:h-[28px]; border:1px solid var(--border-strong); @apply tw:rounded-pill; background:var(--bg-surface); }
.directory-catalog .directory-item:hover { @apply tw:border-strong; }
.directory-catalog .directory-item[aria-pressed="true"] { background:var(--bg-elevated); border-color:var(--border-strong); }
.directory-catalog .directory-item[aria-pressed="true"]:not(:focus-visible) { box-shadow:var(--shadow-sm); }
.directory-catalog .directory-label strong { overflow-wrap: anywhere; @apply tw:leading-body; }
.directory-catalog .directory-empty { grid-column: 1 / -1; }
.directory-catalog .directory-current { padding-inline: 0; }
/* Tablet catalogs retain a separate series rail; compact dialogs use the existing select. */
@media (max-width:900px) { .directory-catalog { grid-template-columns:minmax(140px,170px) minmax(0,1fr); gap:var(--s-3); } .directory-rail { padding-right:var(--s-2); } }
/* At 900×500 the catalogue has ~128px of result height for ~275px cover cards.
   They only fit from roughly 650px tall; 680px leaves room for focus and paging.
   The studio picker also has a subtitle, so compact rows stay near 82px. */
@media (max-height:680px) {
  .directory-catalog .directory-list { --virtual-column-width:240px; }
  .directory-catalog .directory-item { display:grid; grid-template-columns:64px minmax(0,1fr) 24px; align-items:center; gap:var(--s-3); min-height:82px; }
  .directory-catalog .directory-item :deep(.character-portrait) { width:64px; height:64px; }
  .directory-catalog .directory-label { padding:0; }
  .directory-catalog .directory-label strong { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; line-height:var(--lh-label); }
  .directory-catalog .directory-label small { white-space:nowrap; line-height:var(--lh-label); }
  .directory-catalog .directory-selected { position:static; grid-column:3; grid-row:1; justify-self:end; width:24px; height:24px; margin:0; }
}
.directory-catalog.directory-compact { grid-template-columns:minmax(0,1fr); }
.directory-compact .directory-tools { padding:0; gap:var(--s-2); }
.directory-compact .directory-list { --virtual-column-width:180px; }
.directory-compact .directory-item { display:grid; grid-template-columns:44px minmax(0,1fr) auto; align-items:center; min-height:56px; gap:var(--s-2); }
.directory-compact .directory-item :deep(.character-portrait) { width:44px; height:48px; }
.directory-compact .directory-selected { position:static; grid-column:3; grid-row:1; width:22px; height:22px; }
.directory-compact .directory-label { padding:0; }
@media (max-height:520px) {
  /* If the fixed tools and pager would leave no rows, scroll them together. */
  .directory-compact .directory-main { overflow-y:auto; overscroll-behavior:contain; }
  .directory-compact .directory-list { flex:none; overflow:visible; }
}
</style>
