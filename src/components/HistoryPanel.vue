<template>
  <section class="history-wrap" aria-label="作品历史">
    <div class="history-head">
      <h3 class="panel-title">最近作品</h3>
      <span v-if="selectedEntries.length" class="history-batch" role="group" aria-label="已选作品操作">
        <button class="btn btn-primary btn-sm" type="button" :disabled="transferBusy" :aria-busy="transferBusy" @click="$emit('to-shots-batch', selectedEntries)">
          <ArchiveIcon name="gallery" />加入分镜 ({{ selectedEntries.length }})
        </button>
        <button class="btn btn-quiet btn-sm" type="button" @click="clearSelection">取消选择</button>
      </span>
    </div>
    <div v-if="loading && !items.length" class="history-empty" role="status">正在读取最近作品…</div>
    <div v-else-if="error && !items.length" class="history-empty" role="status">
      <span>{{ error }}</span><button class="btn btn-ghost btn-sm" type="button" @click="$emit('retry')">重新读取</button>
    </div>
    <div v-else-if="!items.length" class="history-empty" role="status">
      <ArchiveIcon name="image" class="history-empty-icon" />
      <span>还没有保存的作品。生成后点“存入作品册”，把喜欢的这一刻留在这里。</span>
      <RouterLink to="/popular-scenes" class="btn btn-primary btn-sm tw:mt-s-2"><ArchiveIcon name="spark" />浏览精选场景</RouterLink>
    </div>
    <div v-if="error && items.length" class="history-empty" role="status">
      <span>{{ error }}</span><button class="btn btn-ghost btn-sm" type="button" :disabled="loading" @click="$emit('retry')">{{ loading ? '正在读取…' : '重新读取' }}</button>
    </div>
    <ArtworkHistoryThumbnails v-slot="{ thumbs }" :items="items" :active="active">
      <div v-if="items.length" ref="historyList" class="history-list">
        <article v-for="item in items" :key="item.id" class="history-item" :data-artwork-id="item.id" :data-selected="selectedSet.has(item.id) || undefined">
          <div class="history-thumb">
            <button class="history-preview" type="button" :aria-label="'查看完整作品：' + (item.sceneTitle || item.story || '未命名作品')" @click="openPreview(item, $event)">
            <img :crossorigin="runtimeResourceCors()" v-if="thumbs.get(String(item.id))" :src="resolveRuntimeUrl(thumbs.get(String(item.id)))" alt="历史作品缩略图" loading="lazy">
            <div v-else class="history-placeholder"><ArchiveIcon name="image" /><span>暂未载入预览</span></div>
            <span class="history-thumb-badge">v{{ item.version || 1 }}</span>
            </button>
            <StudioCheckbox class="history-pick" :checked="selectedSet.has(item.id)"
              :label="'选择作品：' + (item.sceneTitle || item.story || item.id)"
              @update:checked="setSelected(item.id, $event)" />
          </div>
          <div class="history-main">
            <div class="history-card-title">{{ item.sceneTitle || item.story || '未命名作品' }}</div>
            <div class="history-meta">
              <span v-if="item.engine === 'anima' && item.preview" class="history-preview-badge">实验预览</span>
              <span v-if="item.engine === 'anima' || item.engine === 'krea2'">{{ engineSummary(item) }}</span>
              <span class="history-seed">Seed {{ item.seed ?? -1 }}</span>
              <span aria-hidden="true">·</span>
              <span>{{ item.size || '未记录尺寸' }}</span>
            </div>
            <div class="history-side">
              <span v-if="item.favorite" class="history-favorite" role="img" aria-label="已收藏">
                <ArchiveIcon name="love" />
              </span>
              <div class="history-actions" role="group" aria-label="历史操作">
                <button class="btn btn-ghost btn-sm" type="button" @click="$emit('resume', item)">继续</button>
                <StudioTooltip anchor content="把这张图加入分镜短片待带入列表">
                <button class="btn btn-quiet btn-icon btn-sm" type="button" aria-label="加入分镜" :disabled="transferBusy" :aria-busy="transferBusy" @click="$emit('to-shots', item)"><ArchiveIcon name="gallery" /></button>
                </StudioTooltip>
                <StudioTooltip content="复制配方"><button class="btn btn-quiet btn-icon btn-sm" type="button" aria-label="复制配方" @click="$emit('duplicate', item)"><ArchiveIcon name="copy" /></button></StudioTooltip>
                <StudioTooltip content="删除历史"><button class="btn btn-danger btn-icon btn-sm" type="button" aria-label="删除历史" @click="$emit('delete', item)"><ArchiveIcon name="close" /></button></StudioTooltip>
              </div>
            </div>
          </div>
        </article>
      </div>
      <SavedArtworkPreview v-if="previewItem && active" :item="previewItem" :items="items" :source="previewSource" :source-for="previewImageSource" :thumbnail="item => thumbs.get(String(item.id)) || ''" :request="previewRequest"
        @close="previewItem = null" @resume="$emit('resume', $event)" />
    </ArtworkHistoryThumbnails>
  </section>
</template>

<script setup lang="ts">
import { resolveRuntimeUrl, runtimeResourceCors } from '@/platform/runtimeUrl'

import { computed, defineAsyncComponent, nextTick, ref, shallowRef, watch } from 'vue'
import { RouterLink } from 'vue-router'
const SavedArtworkPreview = defineAsyncComponent(() => import('@/components/gallery/SavedArtworkPreview.vue'))
import ArtworkHistoryThumbnails from '@/components/gallery/ArtworkHistoryThumbnails.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioCheckbox from '@/components/ui/StudioCheckbox.vue'
import { artworkTimestamp } from '@/application/artwork/artworkRepository'
import type { ArtworkRecord } from '@/types/artwork'
import { useSceneStore } from '@/stores/sceneStore'

const sceneStore = useSceneStore()

const props = defineProps<{ history: ArtworkRecord[]; active: boolean; transferBusy: boolean; loading: boolean; error: string }>()
defineEmits<{
  retry: []
  resume: [entry: ArtworkRecord]
  duplicate: [entry: ArtworkRecord]
  delete: [entry: ArtworkRecord]
  'to-shots': [entry: ArtworkRecord]
  'to-shots-batch': [entries: ArtworkRecord[]]
}>()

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

function engineSummary(item: ArtworkRecord): string {
  const engineName = item.engine === 'krea2' ? 'Krea 2' : 'Anima'
  if (item.subject === 'popular' || item.characterId) {
    const popChar = sceneStore.popularCharacters.find(c => c.id === (item.characterId || item.character))
    return `${engineName} · ${popChar?.displayName || '热门角色'}`
  }
  const charLabel = item.character === 'natsume' ? '夏目' : item.character === 'triad' ? '宁宁与夏目' : '宁宁'
  return `${engineName} · ${charLabel}`
}

</script>

<style scoped>
/* The material drawer owns the outer panel; history owns its list and cards. */
.history-wrap { display:grid; min-width:0; gap:var(--s-3); }
.history-head { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--s-2); min-width:0; }
.history-head .panel-title { margin:0; color:var(--text-secondary); font:600 var(--fs-label)/var(--lh-label) var(--font-sans); }
.history-batch { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); max-width:100%; }
.history-empty { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:var(--s-2); min-width:0; padding:var(--s-5) var(--s-4); border:1px dashed var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); color:var(--text-secondary); text-align:center; font:400 var(--fs-label)/var(--lh-body) var(--font-sans); }
.history-empty-icon { width:24px; height:24px; flex:none; color:var(--text-secondary); }
.history-list { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(250px,100%),1fr)); gap:var(--s-3); min-width:0; }
.history-item { display:flex; flex-direction:column; min-width:0; overflow:hidden; border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); transition:transform var(--motion-hover) var(--ease-out); }
.history-item[data-selected='true'] { border-color:var(--border-strong); box-shadow:var(--selection-shadow); }
.history-thumb { position:relative; aspect-ratio:16/10; overflow:hidden; background:var(--bg-base); }
.history-preview { display:block; width:100%; height:100%; padding:0; border:0; background:transparent; color:inherit; cursor:var(--cursor-zoom-in, zoom-in); }
.history-preview:focus-visible { outline:2px solid var(--focus-color); outline-offset:-3px; }
.history-thumb img { display:block; width:100%; height:100%; object-fit:cover; object-position:center 20%; transition:transform var(--motion-surface) var(--ease-out); }
.history-placeholder { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:var(--s-2); width:100%; height:100%; color:var(--text-secondary); font-size:var(--fs-label-xs); }
.history-placeholder > .archive-icon { width:24px; height:24px; }
.history-thumb-badge { position:absolute; left:var(--s-2); bottom:var(--s-2); padding:2px var(--s-2); border:1px solid var(--on-art-line); border-radius:var(--r-pill); background:var(--art-scrim); color:var(--on-art-primary); font:600 var(--fs-label-xs)/var(--lh-label) var(--font-mono); }
/* Keep the full hit area transparent; only the checkbox covers the artwork. */
.history-thumb > .history-pick { position:absolute; top:0; left:0; z-index:var(--z-raised); grid-template-columns:1fr; place-items:center; width:calc(var(--control-height) + var(--s-1)); height:calc(var(--control-height) + var(--s-1)); padding:0; }
.history-thumb > .history-pick :deep(.studio-checkbox-box) { width:24px; height:24px; border-color:var(--on-art-primary); background:var(--art-scrim); color:var(--on-art-primary); box-shadow:0 0 0 1px var(--art-scrim); }
.history-thumb > .history-pick :deep(.studio-checkbox-input:checked + .studio-checkbox-box) { border-color:var(--on-art-primary); background:var(--on-art-primary); color:var(--art-stage); }
.history-thumb > .history-pick :deep(.studio-checkbox-input:focus-visible + .studio-checkbox-box) { box-shadow:0 0 0 2px var(--art-scrim), 0 0 0 4px var(--on-art-primary); }
.history-thumb > .history-pick :deep(.studio-checkbox-box .archive-icon) { width:16px; height:16px; }
.history-main { display:flex; flex-direction:column; flex:1; gap:var(--s-2); min-width:0; padding:var(--s-3); }
.history-card-title { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; overflow-wrap:anywhere; color:var(--text-primary); font:600 var(--fs-body)/var(--lh-label) var(--font-sans); }
.history-meta { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-1) var(--s-2); color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-label); }
.history-preview-badge { color:var(--warning-text); }
.history-seed { font-family:var(--font-mono); }
.history-side { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); min-width:0; margin-top:auto; }
.history-favorite { display:inline-flex; align-items:center; color:var(--accent); }
.history-favorite > .archive-icon { width:16px; height:16px; }
.history-actions { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-1); min-width:0; max-width:100%; margin-inline-start:auto; }
@media (hover:hover) and (pointer:fine) {
  .history-item:hover:not(:focus-within) { transform:translateY(-2px); border-color:var(--border-strong); box-shadow:var(--shadow-sm); }
  .history-item:hover:not(:focus-within) .history-thumb img { transform:scale(1.025); }
}
@media (prefers-reduced-motion:reduce) { :root:not([data-motion='full']) :is(.history-item,.history-thumb img) { transition:none; transform:none; } }
:root:is([data-motion='reduce'],[data-motion='reduced']) :is(.history-item,.history-thumb img) { transition:none; transform:none; }
@media (forced-colors:active) {
  .history-item[data-selected='true'] { border-color:Highlight; outline:2px solid Highlight; outline-offset:-3px; }
  .history-thumb > .history-pick :deep(.studio-checkbox-box) { color:CanvasText; background:Canvas; border-color:CanvasText; box-shadow:none; }
  .history-thumb > .history-pick :deep(.studio-checkbox-input:checked + .studio-checkbox-box) { color:HighlightText; background:Highlight; border-color:Highlight; }
  .history-thumb > .history-pick :deep(.studio-checkbox-input:focus-visible + .studio-checkbox-box) { outline:2px solid Highlight; outline-offset:2px; box-shadow:none; }
}
</style>
