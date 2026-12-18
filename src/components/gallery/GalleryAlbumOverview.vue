<template>
  <div>
    <div v-if="!characters && !loading && !error" class="album-overview-actions">
      <button class="btn btn-ghost" type="button" @click="emit('smart')"><ArchiveIcon name="pin" />{{ g('newSmartAlbum') }}</button><button v-if="albums.length" class="btn btn-primary" type="button" @click="emit('manual')"><ArchiveIcon name="book" />{{ g('newAlbum') }}</button>
    </div>
    <GalleryProjectAlbums v-if="!loading && (!error || albums.length)" :albums="albums" :selected-id="selectedId" :characters="characters" :busy="busy || !!error" @select="emit('select',$event)" @edit="emit('edit',$event)" @remove="emit('remove',$event)" @visible="emit('visible',$event)" />
    <ArchiveStatePanel v-if="!loading && !indexLoading && !error && !albums.length" class="album-empty-state" compact heading-level="h2" kind="empty" :title="characters ? g('emptyCharacterAlbums') : g('emptyAlbums')">
      <template #illustration><img class="album-empty-art" :src="characters ? characterArt : collectionArt" width="512" height="512" alt="" decoding="async" draggable="false" /></template>
      <button v-if="!characters" class="btn btn-primary" type="button" :disabled="!hasHistory" @click="emit('manual')">{{ g('chooseForAlbum') }}</button><button class="btn btn-ghost" type="button" @click="emit('images')">{{ g('viewGalleryWall') }}</button>
    </ArchiveStatePanel>
    <ArchiveStatePanel v-if="loading || indexLoading || error" :heading-level="albums.length ? 'h3' : 'h2'" :kind="error ? 'error' : 'loading'" :title="error ? g('albumReadFailed') : g('loadingAlbums')" :message="error">
      <button v-if="error" class="btn btn-primary" type="button" @click="emit('retry')">{{ g('retry') }}</button>
    </ArchiveStatePanel>
  </div>
</template>
<script setup lang="ts">
import { createTranslator } from '@/i18n/runtime'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import GalleryProjectAlbums from './GalleryProjectAlbums.vue'
import type { GalleryProjectAlbum } from '@/composables/gallery/useGalleryCollections'
import characterOriginal from '@/assets/illustrations/atelier-character-spot.webp'
import collectionOriginal from '@/assets/illustrations/atelier-collection-spot.webp'
import { useThemeIllustration } from '@/composables/useThemeIllustration'

const g = createTranslator({
  newSmartAlbum: ['新建智能画册', 'New smart album', '新しいスマートアルバム'],
  newAlbum: ['新建画册', 'New album', '新しいアルバム'],
  emptyCharacterAlbums: ['还没有角色作品', 'No character artwork yet', 'キャラクター作品はまだありません'],
  emptyAlbums: ['还没有成册的作品', 'No artwork in albums yet', 'アルバムに追加された作品はまだありません'],
  chooseForAlbum: ['选择作品成册', 'Select artwork for an album', '作品を選んでアルバムに追加'],
  viewGalleryWall: ['查看作品展墙', 'View the artwork wall', '作品ギャラリーを見る'],
  albumReadFailed: ['画册读取失败', 'Could not load albums', 'アルバムを読み込めませんでした'],
  loadingAlbums: ['正在整理画册', 'Organizing albums', 'アルバムを整理中'],
  retry: ['重新读取', 'Try again', '再読み込み'],
})
const characterArt = useThemeIllustration(characterOriginal, 'character')
const collectionArt = useThemeIllustration(collectionOriginal, 'collection')
defineProps<{ albums: readonly GalleryProjectAlbum[]; selectedId: string; characters: boolean; loading: boolean; indexLoading: boolean; error: string; busy: boolean; hasHistory: boolean }>()
const emit = defineEmits<{ select: [id: string]; edit: [id: string]; remove: [id: string]; visible: [ids: string[]]; smart: []; manual: []; images: []; retry: [] }>()
</script>
<style scoped>
@reference "../../assets/css/tailwind.css";
.album-overview-actions { @apply tw:flex tw:items-center tw:justify-end tw:flex-wrap tw:gap-s-2 tw:mb-s-4; }
.album-empty-state { width:100%; max-width:none; }
.album-empty-art { display:block; width:clamp(180px,20vw,260px); height:auto; margin:auto; }
</style>
