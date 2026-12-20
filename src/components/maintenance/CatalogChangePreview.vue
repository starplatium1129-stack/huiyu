<template>
  <section v-content-motion:up="preview" class="catalog-change-preview" :aria-label="catalogDiffText('title')">
    <header><h2>{{ catalogDiffText('title') }}</h2></header>
    <p v-if="preview.promptReview?.checkedFields" class="catalog-note">{{ catalogDiffText('result', { checkedFields: preview.promptReview.checkedFields }) }}</p>
    <details v-for="diff in diffs" :key="diff.kind + ':' + diff.id" open>
      <StudioDisclosureSummary>{{ diff.after ? recordTitle(diff.after) : diff.before ? recordTitle(diff.before) : catalogDiffText('pending') }} <small>{{ !diff.before ? catalogDiffText('added') : !diff.after ? catalogDiffText('archived') : catalogDiffText('edited') }}</small></StudioDisclosureSummary>
      <div data-disclosure-content>
        <p v-for="issue in preview.promptReview?.issues.filter(item => item.kind === diff.kind && item.id === diff.id) ?? []" :key="issue.field + issue.code" class="catalog-note">{{ catalogDiffText('review', { field: issue.field, message: issue.message }) }}</p>
        <div v-for="field in diff.fields" :key="field.path" class="catalog-change-row">
          <strong>{{ field.label }}</strong><div><span>{{ catalogDiffText('before') }}</span><p>{{ field.before || catalogDiffText('empty') }}</p></div><div><span>{{ catalogDiffText('after') }}</span><p>{{ field.after || catalogDiffText('empty') }}</p></div>
        </div>
        <p v-if="diff.before && diff.after && diff.before.sortOrder !== diff.after.sortOrder" class="catalog-note">{{ catalogDiffText('reordered') }}</p>
        <details class="catalog-advanced" @toggle="($event.target as HTMLDetailsElement).open && revealedDiffs.add(diff.kind + ':' + diff.id)"><StudioDisclosureSummary>{{ catalogDiffText('full') }}</StudioDisclosureSummary><div data-disclosure-content class="catalog-diff"><template v-if="revealedDiffs.has(diff.kind + ':' + diff.id)"><pre>{{ JSON.stringify(diff.before?.data ?? null, null, 2) }}</pre><pre>{{ JSON.stringify(diff.after?.data ?? null, null, 2) }}</pre></template></div></details>
      </div>
    </details>
    <details v-for="record in preview.retiredImports ?? []" :key="record.kind + ':' + record.id" open>
      <StudioDisclosureSummary>{{ recordTitle(record) }} <small>{{ catalogDiffText('identity') }}</small></StudioDisclosureSummary>
      <div data-disclosure-content>
        <p class="catalog-note">{{ CATALOG_LABELS[record.kind] }} · <code>{{ record.id }}</code></p>
        <p class="catalog-note">{{ catalogDiffText('keep') }}</p>
      </div>
    </details>
  </section>
</template>
<script setup lang="ts">
import { catalogDiffText } from '@/i18n/catalogDiff'

import { computed, reactive } from 'vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import type { CatalogReceipt, CatalogRecord } from '@/api/catalogApi'
import { CATALOG_FIELDS, fieldValue } from '@/composables/scene/catalogFields'
import { CATALOG_LABELS, recordTitle } from '@/composables/scene/catalogFields'
const props = defineProps<{ preview: CatalogReceipt }>()
const revealedDiffs = reactive(new Set<string>())
const diffs = computed(() => props.preview.diffs.map(diff => ({ ...diff, fields: changedFields(diff.before, diff.after) })))
function changedFields(before: CatalogRecord | null, after: CatalogRecord | null) {
  const kind = (after || before)!.kind
  return CATALOG_FIELDS[kind].map(field => {
    const old = before ? fieldValue(before.data, field.path) : undefined, next = after ? fieldValue(after.data, field.path) : undefined
    const display = (v: unknown) => v === true ? catalogDiffText('yes') : v === false ? catalogDiffText('no') : Array.isArray(v) ? v.join('、') : v && typeof v === 'object' ? JSON.stringify(v) : String(v ?? '')
    return { path: field.path, label: field.label, before: display(old), after: display(next), changed: JSON.stringify(old) !== JSON.stringify(next) }
  }).filter(field => field.changed)
}
</script>
