<template>
  <section v-if="albums.length" ref="root" class="gallery-albums tw:mb-s-4" :aria-label="characters ? t('characterAlbums') : t('myAlbums')">
    <header class="gallery-albums-heading tw:mb-s-3">
      <h2>{{ characters ? t('characterAlbums') : t('myAlbums') }} <span>{{ characters ? (countsPending ? t('shownCharacters', { count: albums.length }) : t('characterCount', { count: albums.length })) : (countsPending ? t('shownAlbums', { count: albums.length }) : t('groupCount', { count: albums.length })) }}</span></h2>
    </header>
    <div ref="listRoot" class="gallery-albums-track artwork-albums-track" role="group" :aria-label="characters ? t('browseCharacters') : t('browseAlbums')">
      <div v-for="album in albums" :key="album.id" class="gallery-album-entry" :data-list-key="album.id">
      <button class="gallery-album artwork-album tw:rounded-lg" type="button" :aria-pressed="selectedId === album.id"
        :data-album-id="album.id" :aria-label="`${album.title}，${countLabel(album)}`" @click="emit('select', album.id)">
        <GalleryAlbumFace :album="album" :label="countLabel(album)" :visible-ids="visibleIds" />
      </button>
      <template v-if="album.kind === 'smart'"><p class="gallery-album-rule">{{ album.ruleSummary }}</p><div class="gallery-album-actions"><button type="button" :disabled="busy" :aria-label="t('editNamed', { title: album.title })" @click="emit('edit',album.id)">{{ t('editRule') }}</button><button type="button" :disabled="busy" :aria-label="t('removeNamed', { title: album.title })" @click="emit('remove',album.id)">{{ t('removeAlbum') }}</button></div></template>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { galleryAlbumsText as t } from '@/i18n/galleryAlbums'
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import GalleryAlbumFace from './GalleryAlbumFace.vue'
import { useListTransition } from '@/composables/useListTransition'
import type { GalleryProjectAlbum } from '@/composables/gallery/useGalleryCollections'
import '@/assets/css/album-cards.css'

const props = withDefaults(defineProps<{ albums: readonly GalleryProjectAlbum[]; selectedId: string; characters?: boolean; busy?: boolean }>(), { characters: false, busy: false })
const emit = defineEmits<{ select: [id: string]; edit: [id: string]; remove: [id: string]; visible: [ids: string[]] }>()
const countsPending = computed(() => props.albums.some(album => album.countPending))
function countLabel(album: GalleryProjectAlbum) { return album.countPending ? t('countUnknown') : t('workCount', { count: album.count }) }
const root = ref<HTMLElement | null>(null)
const listRoot = ref<HTMLElement | null>(null)
useListTransition(listRoot, () => props.albums.map(album => album.id))
// Paint likely first rows immediately. Individual faces subscribe to their own
// membership, so scrolling or a thumbnail reply never invalidates the full grid.
const visibleIds = reactive(new Set<string>())
let observer: IntersectionObserver | null = null
let disposed = false, observationVersion = 0
async function observeCovers() {
  const version = ++observationVersion
  observer?.disconnect(); visibleIds.clear(); emit('visible', [])
  if (typeof IntersectionObserver === 'undefined') {
    for (const album of props.albums) visibleIds.add(album.id)
    // Preserve the static fallback without asking for every image in the library.
    return
  }
  // Prime only the icons, not the thumbnail demand. Drop the guess before
  // forwarding even a partial first observer delivery.
  for (const album of props.albums.slice(0, 16)) visibleIds.add(album.id)
  let first = true
  await nextTick()
  if (disposed || version !== observationVersion) return
  observer = new IntersectionObserver(entries => {
    if (disposed || version !== observationVersion) return
    if (first) { visibleIds.clear(); first = false }
    for (const entry of entries) {
      const id = (entry.target as HTMLElement).dataset.albumId!
      if (entry.isIntersecting) visibleIds.add(id)
      else visibleIds.delete(id)
    }
    emit('visible', [...visibleIds])
  }, { rootMargin: '300px 0px' })
  root.value?.querySelectorAll('[data-album-id]').forEach(element => observer!.observe(element))
}
watch(() => JSON.stringify(props.albums.map(album => album.id)), observeCovers, { immediate: true })
onBeforeUnmount(() => { disposed = true; observationVersion++; observer?.disconnect(); observer = null })
</script>

<style scoped>
@reference "../../assets/css/tailwind.css";
.gallery-albums-heading h2 { @apply tw:flex tw:items-baseline tw:gap-s-2 tw:text-primary; margin:0; font:600 var(--fs-body-sm) var(--font-sans); }
.gallery-albums-heading h2 span { @apply tw:text-secondary; font:400 var(--fs-label-sm) var(--font-sans); }
.gallery-album-entry { min-width:0; }
.gallery-album-rule { @apply tw:text-secondary tw:text-label-xs tw:leading-body; margin:0 0 var(--s-2); display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; overflow-wrap:anywhere; }
.gallery-album-actions { @apply tw:flex tw:gap-s-2; }
.gallery-album-actions button { @apply tw:text-secondary tw:text-label-sm tw:cursor-pointer; min-height:32px; padding:var(--s-1) var(--s-2); background:var(--bg-surface); border:1px solid var(--border-soft); border-radius:var(--r-md); }
.gallery-album-actions button:hover { color:var(--text-primary); border-color:var(--border-strong); }
.gallery-album-actions button:disabled { color:var(--text-disabled); }
.gallery-albums button:focus-visible { outline: none; box-shadow: var(--focus-shadow); }
</style>
