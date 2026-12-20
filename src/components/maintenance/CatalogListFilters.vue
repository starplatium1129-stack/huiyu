<script setup lang="ts">
import { listFiltersText } from '@/i18n/listFilters'

import { computed, nextTick, ref, useId, watch } from 'vue'
import type { CatalogPage } from '@/api/catalogApi'
import StudioPopover from '@/components/ui/StudioPopover.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { catalogCategory, catalogRating } from '@/composables/scene/catalogFields'

const props = defineProps<{
  facets?: CatalogPage['facets']
  characterNames: Record<string, string>
  visible: boolean
}>()
const search = defineModel<string>('search', { required: true })
const sort = defineModel<string>('sort', { required: true })
const character = defineModel<string>('character', { required: true })
const category = defineModel<string>('category', { required: true })
const rating = defineModel<string>('rating', { required: true })
const searchField = ref<InstanceType<typeof StudioSearch> | null>(null)
const filterButton = ref<HTMLButtonElement | null>(null)
const open = ref(false)
const prefix = useId()
const sortOptions = [
  { value: 'order', get label() { return listFiltersText('order') } }, { value: 'title', get label() { return listFiltersText('byName') } },
  { value: 'newest', get label() { return listFiltersText('newest') } }, { value: 'updated', get label() { return listFiltersText('updated') } },
]
const fields = computed(() => [
  { key: 'character', get label() { return listFiltersText('character') }, model: character, values: props.facets?.characters, format: (id: string) => props.characterNames[id] || id },
  { key: 'category', get label() { return listFiltersText('category') }, model: category, values: props.facets?.categories, format: catalogCategory },
  { key: 'rating', get label() { return listFiltersText('rating') }, model: rating, values: props.facets?.ratings, format: catalogRating },
].filter(field => field.model.value || field.values?.length))
const active = computed(() => fields.value.filter(field => field.model.value))
watch(() => props.visible, visible => { if (!visible) open.value = false })

function focusSearch() { searchField.value?.focus() }
function clearFilters() { character.value = ''; category.value = ''; rating.value = '' }
async function clearAll() {
  search.value = ''
  clearFilters()
  await nextTick()
  focusSearch()
}
async function removeFilter(field: typeof fields.value[number]) {
  field.model.value = ''
  await nextTick()
  if (document.activeElement === document.body) filterButton.value?.focus()
}
defineExpose({ clearAll, focusSearch })
</script>

<template>
  <div class="catalog-filter-bar">
    <StudioSearch ref="searchField" v-model="search" :label="listFiltersText('search')" :placeholder="listFiltersText('searchHint')" />
    <StudioSelect v-model="sort" :label="listFiltersText('sort')" :options="sortOptions" />
    <StudioPopover v-if="fields.length" v-model:open="open" :label="listFiltersText('filterContent')">
      <template #trigger>
        <button ref="filterButton" class="btn btn-ghost catalog-filter-button" type="button" :aria-label="active.length ? listFiltersText('activeCount', { length: active.length }) : listFiltersText('filters')">
          <ArchiveIcon name="filter" />{{ listFiltersText('filters') }}<span v-if="active.length">{{ active.length }}</span>
        </button>
      </template>
      <div class="catalog-filter-fields">
        <div v-for="field in fields" :key="field.key" class="catalog-filter-field">
          <label :for="prefix + field.key">{{ field.label }}</label>
          <StudioSelect :id="prefix + field.key" :model-value="field.model.value" :label="field.label"
            :options="[{ value: '', label: listFiltersText('all', { label: field.label }) }, ...(field.values ?? []).map(value => ({ value, label: field.format(value) || value }))]"
            @update:model-value="field.model.value = String($event)" />
        </div>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="!active.length" @click="clearFilters">{{ listFiltersText('clear') }}</button>
      </div>
    </StudioPopover>
  </div>
  <div v-if="active.length" class="catalog-applied-filters" role="group" :aria-label="listFiltersText('active')">
    <button v-for="field in active" :key="field.key" type="button" class="btn btn-quiet btn-sm"
      :aria-label="listFiltersText('remove', { label: field.label, value: (field.format(field.model.value) || field.model.value) })" @click="removeFilter(field)">
      <span>{{ field.format(field.model.value) || field.model.value }}</span><ArchiveIcon name="close" />
    </button>
  </div>
</template>
