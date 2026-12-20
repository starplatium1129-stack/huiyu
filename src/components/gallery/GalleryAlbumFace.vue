<template>
  <span class="gallery-album-cover artwork-album-cover" :data-covers="covers.length" :class="{ 'is-empty': !album.count && !album.countPending }" aria-hidden="true">
    <span v-for="cover in covers" :key="cover.id" class="gallery-album-picture artwork-album-picture tw:text-secondary">
      <RuntimeImage :src="cover.src" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">
        <template #fallback><ArchiveIcon name="image" /></template>
      </RuntimeImage>
    </span>
    <span v-if="visible && !covers.length"
      class="gallery-album-placeholder tw:flex tw:items-center tw:justify-center tw:flex-col tw:gap-s-2 tw:text-secondary">
      <ArchiveIcon name="gallery" />
      <span>{{ album.countPending ? t('countUnknown') : album.count ? t('openAlbum') : t('emptyAlbum') }}</span>
    </span>
  </span>
  <span class="gallery-album-caption artwork-album-caption">
    <span>
      <strong>{{ album.title }}</strong>
      <small>{{ label }} · {{ album.kind === 'smart' ? t('smartAlbum') : album.kind === 'character' ? t('characterCollection') : t('curated') }}</small>
    </span>
    <span class="artwork-album-mark" aria-hidden="true">
      <template v-if="visible"><ArchiveIcon name="chevron-down" /><ArchiveIcon name="success" /></template>
    </span>
  </span>
</template>

<script setup lang="ts">
import { galleryAlbumsText as t } from '@/i18n/galleryAlbums'
import { computed } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import type { GalleryProjectAlbum } from '@/composables/gallery/useGalleryCollections'

const props = defineProps<{ album: GalleryProjectAlbum; label: string; visibleIds: ReadonlySet<string> }>()
// Keep cached covers alive across scroll and album switches. Their URL leases
// stay with the workspace. Only the decorative icons wait for the viewport.
const covers = computed(() => props.album.covers)
const visible = computed(() => covers.value.length > 0 || props.visibleIds.has(props.album.id))
</script>

<style scoped>
@reference "../../assets/css/tailwind.css";
.gallery-album-cover.is-empty { aspect-ratio:auto; min-height:96px; }
.gallery-album-picture > .archive-icon { @apply tw:w-[26px] tw:h-[26px]; }
.gallery-album-placeholder { background:var(--bg-surface); font:400 var(--fs-label-xs) var(--font-sans); }
.gallery-album-placeholder > .archive-icon { @apply tw:w-[24px] tw:h-[24px]; }
</style>
