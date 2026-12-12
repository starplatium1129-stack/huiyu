<template>
  <div class="dock-recent">
    <p v-if="loading" role="status">正在读取近期作品…</p>
    <p v-else-if="error" role="alert">{{ error }}</p>
    <p v-else-if="!works.length">这里会显示最近入册的作品。</p>
    <ArtworkHistoryThumbnails v-else :items="works" :active="true" v-slot="{ thumbs }">
      <ul role="list">
        <StudioDockRecipeCard v-for="item in works" :key="item.id"
          :title="String(item.sceneTitle || item.title || item.scene || '未命名作品')"
          :detail="item.character || item.engine" :image="thumbs.get(String(item.id))"
          :recipe="{ kind: 'artwork', artworkId: String(item.id) }" />
      </ul>
    </ArtworkHistoryThumbnails>
    <div class="dock-recent-actions">
      <button type="button" class="btn btn-ghost btn-sm" :disabled="loading" @click="revision++">刷新</button>
      <RouterLink class="btn btn-ghost btn-sm" to="/gallery">打开作品册</RouterLink>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, shallowRef, watch } from 'vue'
import { artworkRepository } from '@/storage/artworkRepository'
import { artworkTimestamp } from '@/application/artwork/artworkRepository.ts'
import type { ArtworkRecord } from '@/types/artwork'
import { imageMediaSession } from '@/platform/imageMediaSession'
import ArtworkHistoryThumbnails from '@/components/gallery/ArtworkHistoryThumbnails.vue'
import StudioDockRecipeCard from './StudioDockRecipeCard.vue'

const works = shallowRef<ArtworkRecord[]>([])
const revision = ref(0), loading = ref(false), error = ref('')
const LIMIT = 8
watch([revision, imageMediaSession], ([_revision, owner], _, onCleanup) => {
  const repository = artworkRepository, controller = new AbortController()
  onCleanup(() => controller.abort())
  const current = () => !controller.signal.aborted && imageMediaSession() === owner && artworkRepository === repository
  loading.value = true; error.value = ''; works.value = []
  const read = repository.readRecentHistory
    ? repository.readRecentHistory(controller.signal, LIMIT)
    : repository.readHistory(controller.signal).then(items => [...items].sort((a, b) => artworkTimestamp(b) - artworkTimestamp(a)).slice(0, LIMIT))
  void read.then(items => { if (current()) works.value = items.slice(0, LIMIT) })
    .catch(() => { if (current()) error.value = '近期作品暂时无法读取。' })
    .finally(() => { if (current()) loading.value = false })
}, { immediate: true })
</script>

<style scoped>
.dock-recent { display:grid; gap:var(--s-2); }
.dock-recent ul { display:grid; gap:var(--s-2); margin:0; padding:0; list-style:none; }
.dock-recent p { margin:0; }
.dock-recent-actions { display:flex; flex-wrap:wrap; gap:var(--s-1); }
</style>
