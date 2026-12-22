<template>
  <div class="collection-filters" role="group" :aria-label="t('filters')">
    <label class="collection-field"><span>{{ t('character') }}</span><StudioSelect v-model="character" :label="t('byCharacter')" :options="characterOptions" :searchable="characterOptions.length > 8" virtualize /></label>
    <label v-if="tags.length" class="collection-field"><span>{{ t('tags') }}</span><StudioSelect v-model="tag" :label="t('filterTags')" :options="[{value:'',label:t('allTags')}, ...tags]" :searchable="tags.length > 8" virtualize /></label>
    <button class="btn btn-quiet btn-sm collection-save" type="button" :disabled="disabled" @click="smartRule ? emit('edit') : emit('save')"><ArchiveIcon :name="smartRule ? 'book' : 'pin'" />{{ smartRule ? t('editSmart') : t('saveSmart') }}</button>
    <p v-if="smartRule" class="collection-rule"><ArchiveIcon name="refresh" /><span>{{ t('automatic', { value1: smartAlbumSummary(smartRule, characterName) }) }}</span></p>
  </div>
</template>
<script setup lang="ts">
import { galleryAlbumsText as t } from '@/i18n/galleryAlbums'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { computed } from 'vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import type { SmartAlbumRule } from '@/application/artwork/smartAlbums'
import { smartAlbumSummary } from '@/composables/gallery/galleryStorage'
const props = defineProps<{ characters: { value: string; label: string }[]; tags: { value: string; label: string }[]; smartRule?: SmartAlbumRule; characterName: (id: string) => string; disabled: boolean }>()
const emit = defineEmits<{ save: []; edit: [] }>()
const character = defineModel<string>('character', { required: true })
const tag = defineModel<string>('tag', { required: true })
const characterOptions = computed(() => [{value:'',label:t('allCharacters')}, ...props.characters,
  ...(character.value && !props.characters.some(item => item.value === character.value) ? [{value:character.value,label:`${props.characterName(character.value)} · 0`}] : [])])
</script>
<style scoped>
@reference "../../assets/css/tailwind.css";
.collection-filters { @apply tw:flex tw:items-end tw:flex-wrap tw:gap-s-3; }
.collection-field { display:grid; gap:var(--s-1); flex:1 1 180px; min-width:0; max-width:24rem; color:var(--text-secondary); font-size:var(--fs-label-sm); }
.collection-save { margin-left:auto; min-height:var(--control-height); }
.collection-rule { @apply tw:flex tw:items-center tw:gap-s-2 tw:m-0 tw:text-secondary tw:text-label-sm tw:leading-body; width:100%; overflow-wrap:anywhere; }
.collection-rule .archive-icon { @apply tw:w-[16px] tw:h-[16px] tw:shrink-0; }
.collection-filters button { max-width:100%; white-space:normal; overflow-wrap:anywhere; }
</style>
