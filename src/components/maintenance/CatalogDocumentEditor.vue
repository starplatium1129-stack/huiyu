<template>
  <div class="catalog-document-editor">
    <template v-if="record.id === 'tags' && Array.isArray(record.data)">
      <StudioSearch ref="searchInput" v-model="query" :label="catalogDocumentText('search')" :placeholder="catalogDocumentText('searchHint')" />
      <p class="hint-sm">{{ catalogDocumentText('updateHint') }}</p>
      <p v-if="retiredCount" class="hint-sm">{{ catalogDocumentText('retired', { retiredCount }) }}</p>
      <div ref="tagPage" v-content-motion:right="page" class="catalog-tag-page"><div v-for="tag in pagedTags" :key="String(tag.id)" class="form-grid catalog-tag-row">
        <label v-for="field in tagFields" :key="field[0]" class="form-group"><span class="field-label">{{ field[1] }}</span><input v-model="tag[field[0]]" class="input" :disabled="disabled" /></label>
        <label class="form-group"><span class="field-label">{{ catalogDocumentText('weight') }}</span><input v-model.number="tag.weight" class="input" type="number" min="0.01" max="2" step="0.1" :disabled="disabled" /></label>
        <button class="btn btn-danger btn-sm" type="button" :disabled="disabled" @click="removeTag(tag, $event)">{{ catalogDocumentText('delete') }}</button>
      </div></div>
      <button class="btn btn-ghost" type="button" :disabled="disabled" @click="addTag">{{ catalogDocumentText('add') }}</button>
      <StudioPagination v-model="page" :pages="pages" :label="catalogDocumentText('pages')" />
    </template>
    <template v-else-if="record.id === 'curation'">
      <label v-for="field in curationFields" :key="field[0]" class="form-group catalog-curation-field"><span class="field-label">{{ field[1] }}</span><textarea class="input" rows="5" :value="list(field[0])" :disabled="disabled" @change="setList(field[0], ($event.target as HTMLTextAreaElement).value)"></textarea><span class="hint-sm">{{ catalogDocumentText('idHint') }}</span></label>
    </template>
    <p v-else-if="record.id === 'tag-dictionary-policy'" class="hint-sm">{{ catalogDocumentText('conflicts') }}</p>
    <p v-else class="hint-sm">{{ catalogDocumentText('readonly') }}</p>
  </div>
</template>
<script setup lang="ts">
import { catalogDocumentText } from '@/i18n/catalogDocument'

import { computed, nextTick, ref, watch } from 'vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioPagination from '@/components/ui/StudioPagination.vue'
import type { CatalogRecord } from '@/api/catalogApi'
defineProps<{ disabled: boolean }>()
const record = defineModel<CatalogRecord>('record', { required: true })
const tagRows = computed(() => Array.isArray(record.value.data) ? record.value.data as Array<Record<string, string | number>> : [])
const query = ref(''), page = ref(1)
const searchInput = ref<InstanceType<typeof StudioSearch> | null>(null), tagPage = ref<HTMLElement | null>(null)
const retiredCount = computed(() => tagRows.value.filter(tag => tag.status === 'retired').length)
const filtered = computed(() => {
  const keyword = query.value.trim().toLowerCase()
  return tagRows.value.filter(t => t.status !== 'retired' && (!keyword || [t.id, t.en, t.cn, t.cat].join(' ').toLowerCase().includes(keyword)))
})
const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / 24)))
const pagedTags = computed(() => filtered.value.slice((page.value - 1) * 24, page.value * 24))
watch(query, () => { page.value = 1 }, { flush: 'sync' })
watch(pages, total => { page.value = Math.min(page.value, total) })
const tagFields = computed(() => [['en', catalogDocumentText('keywords')], ['cn', catalogDocumentText('name')], ['cat', catalogDocumentText('category')]] as const)
function addTag() {
  const maximum = Math.max(0, ...tagRows.value.map(t => Number(String(t.id).replace(/^tag_/, '')) || 0))
  tagRows.value.push({ id: 'tag_' + String(maximum + 1).padStart(3, '0'), en: '', cn: '', cat: 'Scene', weight: 1 })
  query.value = ''; page.value = pages.value
}
async function removeTag(tag: Record<string, string | number>, event: MouseEvent) {
  const ownedFocus = document.activeElement === event.currentTarget
  const index = pagedTags.value.indexOf(tag)
  tagRows.value.splice(tagRows.value.indexOf(tag), 1)
  await nextTick()
  if (!ownedFocus || document.activeElement !== document.body) return
  const buttons = tagPage.value?.querySelectorAll<HTMLButtonElement>('.catalog-tag-row > button')
  const target = buttons?.[Math.min(index, buttons.length - 1)]
  ;(target || searchInput.value)?.focus({ preventScroll: true })
}
const curationFields = computed(() => [['personaCoreSceneIds', catalogDocumentText('core')], ['signatureSceneIds', catalogDocumentText('signature')], ['curatedSceneIds', catalogDocumentText('featured')], ['reviewSceneIds', catalogDocumentText('review')]] as const)
const list = (key: string) => ((record.value.data as Record<string, unknown>)[key] as string[] | undefined)?.join('\n') ?? ''
function setList(key: string, input: string) { (record.value.data as Record<string, unknown>)[key] = input.split('\n').map(s => s.trim()).filter(Boolean) }
</script>
