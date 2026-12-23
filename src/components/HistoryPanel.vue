<template>
  <section class="history-wrap" :aria-label="t('historyWrapAria')">
    <div class="history-head">
      <div class="history-heading">
        <h3 class="panel-title">{{ t('historyRecentTitle') }}</h3>
        <span v-if="items.length" class="history-count">{{ items.length }}</span>
      </div>
      <span v-if="selectedEntries.length" class="history-batch" role="group" :aria-label="t('historySelectedActionsAria')">
        <button class="btn btn-primary btn-sm" type="button" :disabled="transferBusy" :aria-busy="transferBusy" @click="$emit('to-shots-batch', selectedEntries)">
          <ArchiveIcon name="gallery" />{{ t('historyAddToShotsCount', { count: selectedEntries.length }) }}
        </button>
        <button class="btn btn-quiet btn-sm" type="button" @click="clearSelection">{{ t('historyCancel') }}</button>
      </span>
    </div>
    <div v-if="loading && !items.length" class="history-empty" role="status">{{ t('historyLoading') }}</div>
    <div v-else-if="error && !items.length" class="history-empty" role="status">
      <span>{{ error }}</span><button class="btn btn-ghost btn-sm" type="button" @click="$emit('retry')">{{ t('historyRetry') }}</button>
    </div>
    <div v-else-if="!items.length" class="history-empty" role="status">
      <ArchiveIcon name="image" class="history-empty-icon" />
      <span>{{ t('historyEmptyText') }}</span>
      <RouterLink to="/popular-scenes" class="btn btn-primary btn-sm tw:mt-s-2"><ArchiveIcon name="spark" />{{ t('historyBrowseCurated') }}</RouterLink>
    </div>
    <div v-if="error && items.length" class="history-empty" role="status">
      <span>{{ error }}</span><button class="btn btn-ghost btn-sm" type="button" :disabled="loading" @click="$emit('retry')">{{ loading ? t('historyLoadingShort') : t('historyRetry') }}</button>
    </div>
    <ArtworkHistoryThumbnails v-slot="{ thumbs, rejectThumbnail }" :items="items" :active="active" :demand="thumbnailDemand">
      <div v-if="items.length" ref="historyList" class="history-list">
        <article v-for="item in items" :key="item.id" ref="cards" class="history-item"
          @focusin="focused = String(item.id)" @focusout="focused = null" :data-artwork-id="item.id" :data-selected="selectedSet.has(item.id) || undefined">
          <div class="history-thumb">
            <button class="history-preview" type="button" :aria-label="t('historyViewArtworkAria', { title: item.sceneTitle || item.story || t('historyUntitled') })" @click="openPreview(item, $event)">
              <img :crossorigin="runtimeResourceCors()" v-if="thumbs.get(String(item.id))" :src="resolveRuntimeUrl(thumbs.get(String(item.id)))" :alt="t('historyThumbAlt')"
                :loading="isSupported && !previewItem && thumbnailDemand.has(String(item.id)) ? 'eager' : 'lazy'" @error="rejectThumbnail(item.id, $event)">
              <div v-else class="history-placeholder"><ArchiveIcon name="image" /><span>{{ t('historyNoPreview') }}</span></div>
              <span class="history-thumb-scrim" aria-hidden="true" />
            </button>
            <StudioCheckbox class="history-pick" :checked="selectedSet.has(item.id)"
              :label="t('historySelectArtworkAria', { title: item.sceneTitle || item.story || item.id })"
              @update:checked="setSelected(item.id, $event)" />
            <div class="history-thumb-pills" aria-hidden="true">
              <span v-if="item.favorite" class="history-fav-pill" :title="t('historyFavorited')"><ArchiveIcon name="love" /></span>
              <span v-if="item.engine === 'anima' && item.preview" class="history-preview-pill">{{ t('historyPreviewPill') }}</span>
              <span class="history-version-pill">v{{ item.version || 1 }}</span>
            </div>
          </div>
          <div class="history-main">
            <div class="history-title-row">
              <div class="history-card-title">{{ item.sceneTitle || item.story || t('historyUntitled') }}</div>
              <span v-if="item.favorite" class="sr-only">{{ t('historyFavorited') }}</span>
            </div>
            <div class="history-meta">
              <span v-if="item.engine === 'anima' || item.engine === 'krea2'" class="history-chip history-chip--engine">
                <i class="history-chip-dot" aria-hidden="true" />{{ engineSummary(item) }}
              </span>
              <span v-if="item.size" class="history-chip history-chip--mono">{{ item.size.replace('x', ' × ') }}</span>
              <span class="history-seed">Seed {{ item.seed ?? -1 }}</span>
            </div>
            <div class="history-footer" role="group" :aria-label="t('historyActionsAria')">
              <button class="btn btn-ghost btn-sm history-resume-btn" type="button" :disabled="item.engine === 'qwen-image' && !canOpenQwen" @click="resume(item, true)">
                <ArchiveIcon name="spark" /><span>{{ resumeLabel(item) }}</span>
              </button>
              <div class="history-tool-group">
                <StudioTooltip anchor :content="t('historyToShotsTooltip')">
                  <button class="btn btn-quiet btn-icon btn-sm history-tool-btn" type="button" :aria-label="t('historyToShotsAria')" :disabled="transferBusy" :aria-busy="transferBusy" @click="$emit('to-shots', item)"><ArchiveIcon name="gallery" /></button>
                </StudioTooltip>
                <StudioTooltip v-if="item.engine !== 'qwen-image'" :content="t('historyDuplicateRecipe')">
                  <button class="btn btn-quiet btn-icon btn-sm history-tool-btn" type="button" :aria-label="t('historyDuplicateRecipe')" @click="$emit('duplicate', item)"><ArchiveIcon name="copy" /></button>
                </StudioTooltip>
                <StudioTooltip v-else-if="item.image_id && originalTask(item)" anchor :content="t('historyOpenQwenTask')">
                  <button class="btn btn-quiet btn-icon btn-sm history-tool-btn" type="button" :aria-label="t('historyOpenQwenTask')" :disabled="!canOpenQwen" @click="resume(item)"><ArchiveIcon name="queue" /></button>
                </StudioTooltip>
                <StudioTooltip :content="t('historyDelete')">
                  <button class="btn btn-quiet btn-icon btn-sm history-tool-btn history-delete-btn" type="button" :aria-label="t('historyDelete')" @click="$emit('delete', item)"><ArchiveIcon name="trash" /></button>
                </StudioTooltip>
              </div>
            </div>
          </div>
        </article>
      </div>
      <SavedArtworkPreview v-if="previewItem && active" :item="previewItem" :items="items" :source="previewSource" :source-for="previewImageSource" :thumbnail="item => thumbs.get(String(item.id)) || ''" :request="previewRequest"
        :request-covers="requestCovers" @close="previewItem = null" @resume="resume" />
    </ArtworkHistoryThumbnails>
  </section>
</template>

<script setup lang="ts">
import { drawingPanelsText as t } from '@/i18n/drawingPanels'
import { resolveRuntimeUrl, runtimeResourceCors } from '@/platform/runtimeUrl'

import { computed, defineAsyncComponent, nextTick, onScopeDispose, reactive, ref, shallowRef, watch } from 'vue'
import { useIntersectionObserver } from '@vueuse/core'
import { observeWindowVisibility } from '@/platform/windowVisibility'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { artworkContinueTarget } from '@/utils/artworkNavigation'
import { useToast } from '@/composables/useToast'
const SavedArtworkPreview = defineAsyncComponent(() => import('@/components/gallery/SavedArtworkPreview.vue'))
import ArtworkHistoryThumbnails from '@/components/gallery/ArtworkHistoryThumbnails.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioCheckbox from '@/components/ui/StudioCheckbox.vue'
import { artworkTimestamp } from '@/application/artwork/artworkRepository'
import type { ArtworkRecord } from '@/types/artwork'
import { useSceneStore } from '@/stores/sceneStore'
import { localizeCharacterName } from '@/i18n/dataDisplay'

const sceneStore = useSceneStore()

const props = defineProps<{
  history: ArtworkRecord[]; active: boolean; transferBusy: boolean; loading: boolean; error: string
  canOpenEditor: boolean
  openQwen: (kind: 'artwork' | 'job', id: string) => Promise<boolean>
}>()
const emit = defineEmits<{
  retry: []
  resume: [entry: ArtworkRecord]
  duplicate: [entry: ArtworkRecord]
  delete: [entry: ArtworkRecord]
  'to-shots': [entry: ArtworkRecord]
  'to-shots-batch': [entries: ArtworkRecord[]]
}>()

const route = useRoute(), router = useRouter(), toast = useToast()
const openingQwen = ref(false)
const canOpenQwen = computed(() => props.active && props.canOpenEditor && !openingQwen.value
  && route.path === '/prompt-builder' && !route.query.editor && !route.query.job && !route.query.artwork && !route.query.preparedModel)

function originalTask(item: ArtworkRecord) {
  return typeof item.taskId === 'string' && item.taskId.trim() ? item.taskId : ''
}
function resumeLabel(item: ArtworkRecord) {
  if (item.engine !== 'qwen-image') return t('historyContinue')
  return item.image_id ? t('historyEditWithQwen') : artworkContinueTarget(item).label
}
async function resume(item: ArtworkRecord, editImage = false) {
  if (item.engine !== 'qwen-image') { emit('resume', item); return }
  if (openingQwen.value) return
  if (!canOpenQwen.value) { toast.show(t('historyFinishCurrentFirst'), 'warning'); return }
  openingQwen.value = true
  try {
    const job = originalTask(item)
    // The editor resolves the original media from the artwork ID, not the task ID.
    if (item.image_id && (editImage || !job)) {
      if (await props.openQwen('artwork', String(item.id))) return
    } else if (job) {
      if (await props.openQwen('job', job)) return
    } else if (!await router.push(artworkContinueTarget(item).to)) return
  } catch { /* A failed navigation is reported below, just like an aborted one. */ }
  finally { openingQwen.value = false }
  toast.show(t('historyOpenFailedRetry'), 'warning')
}

const selectedSet = ref(new Set<string | number>())
watch(() => props.history, history => {
  const ids = new Set(history.map(item => item.id))
  selectedSet.value = new Set([...selectedSet.value].filter(id => ids.has(id)))
}, { flush: 'sync' })
const historyList = ref<HTMLElement | null>(null)
const previewItem = shallowRef<ArtworkRecord | null>(null), previewSource = shallowRef<HTMLImageElement | null>(null)
const previewRequest = ref(0)
function previewImageSource(id: string | number) {
  return historyList.value?.querySelector<HTMLImageElement>(`.history-item[data-artwork-id="${CSS.escape(String(id))}"] .history-preview img`) ?? null
}
function openPreview(item: ArtworkRecord, event: MouseEvent) {
  previewSource.value = (event.currentTarget as HTMLElement).querySelector('img')
  previewItem.value = item
  previewRequest.value++
}
watch(() => props.active, active => { if (!active) previewItem.value = null })
async function clearSelection(event: MouseEvent) {
  const ownedFocus = document.activeElement === event.currentTarget
  const target = historyList.value?.querySelector<HTMLInputElement>('.history-item[data-selected] input[type="checkbox"]')
    ?? historyList.value?.querySelector<HTMLInputElement>('input[type="checkbox"]')
  selectedSet.value.clear()
  await nextTick()
  if (ownedFocus && props.active && target?.isConnected && document.activeElement === document.body) target.focus()
}
function setSelected(id: ArtworkRecord['id'], checked: boolean) {
  if (checked) selectedSet.value.add(id)
  else selectedSet.value.delete(id)
}
const selectedEntries = computed(() =>
  props.history.filter(entry => selectedSet.value.has(entry.id)))

const items = computed(() => props.history.toSorted((a, b) => artworkTimestamp(b) - artworkTimestamp(a)).slice(0, 12))

// Native img loading="lazy" only applies after a URL exists. Gate the storage
// read and 4K fallback decode too, while keeping all 12 cards keyboard reachable.
const cards = ref<HTMLElement[]>([])
const visible = reactive(new WeakSet<Element>())
const focused = ref<string | null>(null)
const windowVisible = ref(true)
const coverIds = shallowRef<string[]>([])
function requestCovers(ids: string[]) { coverIds.value = ids }
onScopeDispose(observeWindowVisibility(value => { windowVisible.value = value }))
const { isSupported } = useIntersectionObserver(cards, entries => {
  for (const entry of entries) {
    if (entry.isIntersecting) visible.add(entry.target)
    else visible.delete(entry.target)
  }
}, { rootMargin: '120px 0px' })
const thumbnailDemand = computed(() => {
  const ids = new Set<string>()
  if (!props.active || !windowVisible.value) return ids
  if (previewItem.value) return new Set(coverIds.value)
  for (const card of cards.value) {
    const id = card.dataset.artworkId
    if (id && (!isSupported.value || visible.has(card))) ids.add(id)
  }
  if (focused.value) ids.add(focused.value)
  return ids
})

function engineSummary(item: ArtworkRecord): string {
  const engineName = item.engine === 'krea2' ? 'Krea 2' : 'Anima'
  if (item.subject === 'popular' || item.characterId) {
    const popChar = sceneStore.popularCharacters.find(c => c.id === (item.characterId || item.character))
    return `${engineName} · ${popChar ? localizeCharacterName(popChar.id, popChar.displayName) : t('historyPopularFallback')}`
  }
  const charLabel = item.character === 'natsume' ? t('historyNatsumeShort') : item.character === 'triad' ? t('historyBothShort') : t('historyNeneShort')
  return `${engineName} · ${charLabel}`
}

</script>

<style scoped>
/* The material drawer owns the outer panel; history owns its editorial card list. */
.history-wrap { display:grid; min-width:0; gap:var(--s-3); }
.history-head { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--s-2); min-width:0; }
.history-heading { display:inline-flex; align-items:center; gap:var(--s-2); min-width:0; }
.history-head .panel-title { margin:0; color:var(--text-secondary); font:600 var(--fs-label)/var(--lh-label) var(--font-sans); }
.history-count {
  display:inline-flex; align-items:center; justify-content:center; min-width:20px; height:20px; padding:0 var(--s-2);
  border:1px solid var(--border-soft); border-radius:var(--r-pill); background:var(--bg-elevated);
  color:var(--text-secondary); font:600 var(--fs-mono-xs)/1 var(--font-mono); font-variant-numeric:tabular-nums;
}
.history-batch { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); max-width:100%; }
.history-empty { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:var(--s-2); min-width:0; padding:var(--s-5) var(--s-4); border:1px dashed var(--border-soft); border-radius:var(--r-xl); background:var(--bg-base); color:var(--text-secondary); text-align:center; font:400 var(--fs-label)/var(--lh-body) var(--font-sans); }
.history-empty-icon { width:24px; height:24px; flex:none; color:var(--text-secondary); }
.history-list { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(250px,100%),1fr)); gap:var(--s-3); min-width:0; }
.history-item {
  display:flex; flex-direction:column; min-width:0; overflow:hidden;
  border:1px solid var(--border-soft); border-radius:var(--r-xl);
  background:var(--bg-surface); box-shadow:inset 0 1px 0 var(--glass-highlight);
  transition:transform var(--motion-hover) var(--ease-out),border-color var(--motion-hover) var(--ease-out);
}
.history-item[data-selected='true'] { border-color:var(--border-strong); box-shadow:var(--selection-shadow); }
.history-thumb { position:relative; aspect-ratio:4/3; overflow:hidden; background:var(--art-stage); }
.history-preview { position:relative; display:block; width:100%; height:100%; padding:0; border:0; background:transparent; color:inherit; cursor:var(--cursor-zoom-in, zoom-in); }
.history-preview:focus-visible { outline:2px solid var(--focus-color); outline-offset:-3px; }
.history-thumb img { display:block; width:100%; height:100%; object-fit:cover; object-position:center 18%; transition:transform var(--motion-surface) var(--ease-out); }
.history-thumb-scrim {
  position:absolute; inset:auto 0 0; height:36%; pointer-events:none;
  background:linear-gradient(180deg,transparent 0%,color-mix(in oklab,var(--ink-base) 42%,transparent) 100%);
}
.history-placeholder { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:var(--s-2); width:100%; height:100%; color:var(--text-secondary); font-size:var(--fs-label-xs); }
.history-placeholder > .archive-icon { width:24px; height:24px; }
.history-thumb-pills {
  position:absolute; top:var(--s-2); right:var(--s-2); z-index:var(--z-raised);
  display:inline-flex; align-items:center; gap:var(--s-1); pointer-events:none;
}
.history-version-pill,
.history-preview-pill,
.history-fav-pill {
  display:inline-flex; align-items:center; justify-content:center; height:22px; padding:0 var(--s-2);
  border:1px solid var(--on-art-line); border-radius:var(--r-pill);
  background:color-mix(in oklab,var(--art-scrim) 72%,transparent);
  color:var(--on-art-primary); font:600 var(--fs-mono-xs)/1 var(--font-mono);
  -webkit-backdrop-filter:var(--glass-filter-popover);
  backdrop-filter:var(--glass-filter-popover);
}
.history-fav-pill { width:22px; padding:0; color:var(--accent); }
.history-fav-pill > .archive-icon { width:12px; height:12px; }
.history-preview-pill { color:var(--warning-text); font-family:var(--font-sans); }
/* Keep the full hit area transparent; only the checkbox covers the artwork. */
.history-thumb > .history-pick { position:absolute; top:0; left:0; z-index:var(--z-raised); grid-template-columns:1fr; place-items:center; width:calc(var(--control-height) + var(--s-1)); height:calc(var(--control-height) + var(--s-1)); padding:0; }
.history-thumb > .history-pick :deep(.studio-checkbox-box) {
  width:22px; height:22px; border-radius:var(--r-sm);
  border-color:color-mix(in oklab,var(--on-art-primary) 78%,transparent);
  background:color-mix(in oklab,var(--art-scrim) 68%,transparent);
  color:var(--on-art-primary); box-shadow:0 1px 4px color-mix(in oklab,var(--ink-base) 38%,transparent);
  -webkit-backdrop-filter:var(--glass-filter-scrim);
  backdrop-filter:var(--glass-filter-scrim);
}
.history-thumb > .history-pick :deep(.studio-checkbox-input:checked + .studio-checkbox-box) { border-color:var(--on-art-primary); background:var(--on-art-primary); color:var(--art-stage); }
.history-thumb > .history-pick :deep(.studio-checkbox-input:focus-visible + .studio-checkbox-box) { box-shadow:0 0 0 2px var(--art-scrim), 0 0 0 4px var(--on-art-primary); }
.history-thumb > .history-pick :deep(.studio-checkbox-box .archive-icon) { width:14px; height:14px; }
.history-main { display:flex; flex-direction:column; flex:1; gap:var(--s-2); min-width:0; padding:var(--s-3); }
.history-title-row { display:flex; align-items:flex-start; justify-content:space-between; gap:var(--s-2); min-width:0; }
.history-card-title { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; overflow-wrap:anywhere; color:var(--text-primary); font:650 var(--fs-body)/1.35 var(--font-sans); letter-spacing:-.01em; }
.history-meta { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-1); min-width:0; }
.history-chip {
  display:inline-flex; align-items:center; gap:5px; max-width:100%; padding:2px var(--s-2);
  border:1px solid var(--border-soft); border-radius:var(--r-sm); background:var(--bg-base);
  color:var(--text-secondary); font:500 var(--fs-label-xs)/var(--lh-label) var(--font-sans);
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
}
.history-chip--mono { font-family:var(--font-mono); font-size:var(--fs-mono-xs); font-variant-numeric:tabular-nums; }
.history-chip-dot { width:5px; height:5px; flex:none; border-radius:50%; background:var(--character-accent,var(--accent)); }
.history-seed {
  margin-inline-start:2px; color:var(--text-muted);
  font:500 var(--fs-mono-xs)/var(--lh-label) var(--font-mono); font-variant-numeric:tabular-nums;
}
.history-footer {
  display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); min-width:0;
  margin-top:auto; padding-top:var(--s-2); border-top:1px solid var(--border-soft);
}
.history-resume-btn {
  flex:1 1 auto; justify-content:center; min-width:0; gap:var(--s-1);
  border-radius:var(--r-pill); background:var(--bg-elevated);
  border-color:var(--border-soft); color:var(--text-primary); font-weight:600;
}
.history-resume-btn > .archive-icon { width:14px; height:14px; color:var(--accent); flex:none; }
.history-tool-group { display:inline-flex; align-items:center; gap:2px; flex:none; }
.history-tool-btn { min-width:32px; min-height:32px; border-radius:var(--r-md); color:var(--text-secondary); }
.history-delete-btn:hover:not(:disabled),
.history-delete-btn:focus-visible { color:var(--danger-text); }
@media (hover:hover) and (pointer:fine) {
  .history-item:hover:not(:focus-within) { transform:translateY(-2px); border-color:var(--border-strong); box-shadow:var(--shadow-md); }
  .history-item:hover:not(:focus-within) .history-thumb img { transform:scale(1.035); }
  .history-resume-btn:hover:not(:disabled) { border-color:var(--border-strong); background:color-mix(in oklab,var(--accent) 10%,var(--bg-elevated)); }
}
@media (prefers-reduced-motion:reduce) { :root:not([data-motion='full']) :is(.history-item,.history-thumb img) { transition:none; transform:none; } }
:root:is([data-motion='reduce'],[data-motion='reduced']) :is(.history-item,.history-thumb img) { transition:none; transform:none; }
@media (forced-colors:active) {
  .history-item[data-selected='true'] { border-color:Highlight; outline:2px solid Highlight; outline-offset:-3px; }
  .history-version-pill,.history-preview-pill,.history-fav-pill { background:Canvas; color:CanvasText; border-color:CanvasText; backdrop-filter:none; }
  .history-thumb > .history-pick :deep(.studio-checkbox-box) { color:CanvasText; background:Canvas; border-color:CanvasText; box-shadow:none; backdrop-filter:none; }
  .history-thumb > .history-pick :deep(.studio-checkbox-input:checked + .studio-checkbox-box) { color:HighlightText; background:Highlight; border-color:Highlight; }
  .history-thumb > .history-pick :deep(.studio-checkbox-input:focus-visible + .studio-checkbox-box) { outline:2px solid Highlight; outline-offset:2px; box-shadow:none; }
}
</style>
