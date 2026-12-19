<template>
  <div class="trash-wall" :style="{ '--wall-cols': columnCount }" :aria-busy="trashClearing || trashLoading">
    <div v-if="trashItems.length || trashClearing" class="trash-toolbar">
      <span class="trash-hint">{{ g('deletedRetained') }}</span>
      <div class="trash-actions">
        <span class="trash-count" aria-live="polite">{{ trashLoading ? g('reading') : trashError ? g('countUnknown') : g('shortWorkCount', { count: trashItems.length }) }}</span>
        <button class="btn btn-ghost btn-danger btn-sm" type="button"
          :disabled="!trashItems.length || trashBusy !== null || trashClearing" @click="emit('clear')">
          <ArchiveIcon name="broom" />{{ trashClearing ? g('clearingTrash') : g('emptyTrash') }}
        </button>
      </div>
    </div>
    <ArchiveStatePanel v-if="trashLoading" kind="loading" heading-level="h2" :title="g('loadingTrash')" :compact="!!trashItems.length" />
    <ArchiveStatePanel v-else-if="trashError" kind="error" heading-level="h2" :title="g('trashFailed')" :message="trashError" :compact="!!trashItems.length">
      <button class="btn btn-primary" type="button" :disabled="trashClearing" @click="emit('reload')">{{ g('retry') }}</button>
    </ArchiveStatePanel>
    <ArtworkHistoryThumbnails v-if="trashItems.length" v-slot="{ thumbs }" :items="thumbnailItems" active>
      <article
        v-for="entry in visibleEntries"
        :key="entry.id"
        class="artwork trash-card"
        :class="{ 'artwork-pending': trashBusy === entry.id }"
      >
        <div class="artwork-media" style="--art-ratio: 1">
          <img :crossorigin="runtimeResourceCors()"
            v-if="thumbs.get(String(entry.id))"
            class="artwork-image"
            :src="resolveRuntimeUrl(thumbs.get(String(entry.id)))"
            :alt="trashPrompt(entry)"
            loading="lazy"
            decoding="async"
          />
          <div v-else class="artwork-placeholder"><ArchiveIcon name="image" /></div>
        </div>
        <div class="artwork-caption">
          <span class="artwork-name truncate">{{ trashPrompt(entry) }}</span>
          <span class="artwork-date">{{ g('deletedOn', { date: formatTrashTime(entry.deletedAt) }) }}</span>
        </div>
        <div class="artwork-tools">
          <StudioTooltip anchor :content="g('restoreWork')">
            <button class="btn btn-ghost btn-sm trash-restore" type="button" :disabled="trashBusy !== null || trashClearing"
              :aria-label="g('restoreWorkTitle', { title: trashPrompt(entry) })"
              @click="emit('restore', entry.id)">
              <ArchiveIcon name="spark" /><span>{{ trashBusy === entry.id ? g('restoring') : g('restore') }}</span>
            </button>
          </StudioTooltip>
        </div>
      </article>
    </ArtworkHistoryThumbnails>
    <StudioPagination
      v-if="pageCount > 1"
      v-model="page"
      :pages="pageCount"
      :disabled="trashClearing || trashLoading"
      class="trash-pagination"
      :label="g('trashPagination')"
    />
    <ArchiveStatePanel v-if="!trashItems.length && !trashLoading && !trashError" kind="empty" heading-level="h2" :title="g('trashEmpty')">
      <button class="btn btn-primary" type="button" @click="emit('back-to-gallery')">{{ g('backToArtwork') }}</button>
    </ArchiveStatePanel>
  </div>
</template>

<script setup lang="ts">
import { createTranslator } from '@/i18n/runtime'
import { computed, ref, watch } from 'vue'
import ArtworkHistoryThumbnails from './ArtworkHistoryThumbnails.vue'
import { resolveRuntimeUrl, runtimeResourceCors } from '@/platform/runtimeUrl'

import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import StudioPagination from '@/components/ui/StudioPagination.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import type { TrashEntry } from '@/storage/artworkRepository'
import { formatTrashTime, trashPrompt } from '@/composables/gallery/galleryHelpers'

const g = createTranslator({
  deletedRetained: ['删除内容保留 30 天', 'Deleted items are kept for 30 days', '削除した作品は 30 日間保持されます'],
  shortWorkCount: ['{count} 幅', '{count}', '{count} 点'],
  clearingTrash: ['清理中…', 'Emptying…', '削除中…'],
  emptyTrash: ['清空回收站', 'Empty trash', 'ごみ箱を空にする'],
  loadingTrash: ['正在读取回收站', 'Loading trash', 'ごみ箱を読み込み中'],
  trashFailed: ['回收站读取失败', 'Could not load trash', 'ごみ箱を読み込めませんでした'],
  deletedOn: ['删除于 {date}', 'Deleted {date}', '削除日：{date}'],
  restoreWork: ['恢复作品', 'Restore artwork', '作品を元に戻す'],
  restoreWorkTitle: ['恢复作品：{title}', 'Restore artwork: {title}', '作品を元に戻す：{title}'],
  restoring: ['恢复中…', 'Restoring…', '復元中…'],
  restore: ['恢复', 'Restore', '元に戻す'],
  trashPagination: ['回收站分页', 'Trash pagination', 'ごみ箱のページ切り替え'],
  trashEmpty: ['回收站为空', 'Trash is empty', 'ごみ箱は空です'],
  backToArtwork: ['返回作品', 'Back to artwork', '作品一覧に戻る'],
  reading: ['读取中…', 'Loading…', '読み込み中…'],
  countUnknown: ['数量待确认', 'Count unconfirmed', '件数確認中'],
  retry: ['重新读取', 'Try again', '再読み込み'],
})

const props = defineProps<{
  columnCount: number
  trashItems: TrashEntry[]
  trashBusy: string | number | null
  trashClearing: boolean
  trashLoading: boolean
  trashError: string
}>()

const PAGE_SIZE = 12
const page = ref(1)
const pageCount = computed(() => Math.max(1, Math.ceil(props.trashItems.length / PAGE_SIZE)))
watch(pageCount, count => { page.value = Math.min(page.value, count) }, { flush: 'sync' })
const visibleEntries = computed(() => props.trashItems.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE))
// Metadata stays complete for restore/clear; only the visible page owns image reads.
const thumbnailItems = computed(() => visibleEntries.value.map(entry => ({ id: entry.id, image_id: entry.imageIds?.[0] })))

const emit = defineEmits<{
  (e: 'restore', id: string | number): void
  (e: 'clear'): void
  (e: 'reload'): void
  (e: 'back-to-gallery'): void
}>()
</script>

<style scoped>
@reference "../../assets/css/tailwind.css";
.trash-wall { margin:0 auto; @apply tw:grid; grid-template-columns:repeat(var(--wall-cols,4),minmax(0,1fr)); @apply tw:gap-s-4; align-items:start; }
.trash-wall > :not(.trash-card) { grid-column:1 / -1; }
.trash-toolbar { @apply tw:flex tw:flex-wrap tw:items-center tw:justify-between tw:gap-s-3 tw:text-secondary; }
.trash-hint { @apply tw:text-body-sm; }
.trash-actions { @apply tw:flex tw:items-center tw:gap-s-3; }
.trash-pagination { display:flex; align-items:center; justify-content:center; flex-wrap:wrap; gap:var(--s-3); color:var(--text-secondary); font-size:var(--fs-label-xs); }
.trash-count { @apply tw:font-medium tw:text-primary tw:text-body-sm; white-space:nowrap; }
.trash-card { @apply tw:relative tw:m-0 tw:min-w-0 tw:rounded-lg tw:overflow-hidden; border:1px solid var(--border-soft); background:var(--bg-surface); }
.artwork-media { @apply tw:relative tw:w-full tw:overflow-hidden; aspect-ratio:1; background:var(--art-mat); }
.artwork-image { @apply tw:block tw:w-full tw:h-full tw:object-contain; }
.artwork-caption { padding:var(--s-2) var(--s-3) var(--s-3); @apply tw:text-primary; }
.artwork-name { @apply tw:block tw:text-body-sm tw:font-semibold tw:overflow-hidden tw:text-ellipsis tw:whitespace-nowrap; line-height:1.4; }
.artwork-date { @apply tw:block tw:mt-s-1 tw:text-label-xs tw:text-secondary; }
.artwork-tools { @apply tw:flex tw:items-center; margin:0 var(--s-3) var(--s-3); }
.artwork-placeholder { @apply tw:absolute tw:inset-0 tw:grid tw:text-tertiary; place-items:center; }
.trash-restore :deep(.archive-icon) { @apply tw:w-[14px] tw:h-[14px]; }
</style>
