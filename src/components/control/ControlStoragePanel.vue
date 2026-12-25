<script setup lang="ts">
import { controlStoragePanelText } from '@/i18n/controlStoragePanel'

import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import StudioDialog from '@/components/ui/StudioDialog.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { storageConfirmationToken } from '@/api/storageConfirmation'
import { uiLocale } from '@/i18n/runtime'
import { desktopRuntimeFetch, desktopRuntimeIdentity } from '@/platform/desktop/runtime'

const props = defineProps<{ active: boolean }>()
const kinds = computed(() => [
  ['models', controlStoragePanelText('models')], ['artwork', controlStoragePanelText('artwork')], ['video', controlStoragePanelText('video')],
  ['cache', controlStoragePanelText('cache')], ['database', controlStoragePanelText('database')], ['logs', controlStoragePanelText('logs')], ['otherMedia', controlStoragePanelText('media')],
] as const)
const colors: Record<string, string> = {
  models: 'var(--accent)', artwork: 'var(--palette-teal-400, var(--accent))',
  video: 'var(--palette-violet-500, var(--info))', cache: 'var(--warning)',
  database: 'var(--success)', logs: 'var(--text-muted)', otherMedia: 'var(--border-strong)',
}
type Size = { path: string; bytes: number }
type Disk = { totalBytes: number; totalFiles: number; partial: boolean;
  categories: Record<string, { files: number; bytes: number; largest: Size[] }> }
type Entry = Size & { id: string; reason: string; outputBytes?: number }
type Preview = { planId: string; items: Entry[]; partial: boolean }
type DuplicateFile = { id: string; path: string }
type Duplicate = { id: string; files: DuplicateFile[]; bytes: number; defaultOpen?: boolean }
type DuplicatePlan = { planId: string; groups: Duplicate[]; partial: boolean }
const data = shallowRef<Disk | null>(null)
const preview = shallowRef<Preview | null>(null)
const duplicates = shallowRef<Duplicate[] | null>(null)
const duplicatePlanId = ref('')
const duplicatesPartial = ref(false)
const keepByGroup = ref<Record<string, string>>({})
const selectedDupGroups = shallowRef<string[]>([])
const dupConfirmed = ref(false)
const selectedDupGroupSet = computed(() => new Set(selectedDupGroups.value))
const selected = shallowRef<string[]>([])
const checkedIds = computed(() => new Set(selected.value))
const dialog = ref(false), confirmed = ref(false)
const conversion = ref(false), minimumAge = ref(90)
const busy = ref(''), error = ref(''), notice = ref('')
const shown = computed(() => kinds.value.flatMap(([key, label]) => {
  const section = data.value?.categories[key]
  return section ? [{ key, label, ...section, percent: data.value?.totalBytes ? section.bytes / data.value.totalBytes * 100 : 0 }] : []
}))
const estimated = computed(() => {
  const ids = checkedIds.value
  return preview.value?.items.reduce((total, item) => ids.has(item.id) ? total + item.bytes - (item.outputBytes ?? 0) : total, 0) ?? 0
})
const reasons = computed<Record<string, string>>(() => ({ orphanThumbnail: controlStoragePanelText('orphan'), expiredTemp: controlStoragePanelText('temporary'), rotatedLog: controlStoragePanelText('rotated'), convertPng: controlStoragePanelText('webp') }))
let request: AbortController | undefined
let source = ''
const ready = () => desktopRuntimeIdentity()

// Keep the triggering button focusable while run() rejects repeat requests.
function scanButton(name: string) {
  const pending = busy.value === name
  return { disabled: Boolean(busy.value) && !pending, 'aria-disabled': pending || undefined, 'aria-busy': pending || undefined }
}
// Memoized rows must read the current selection, not an old v-model array.
function selectItem(id: string, event: Event) {
  const next = new Set(selected.value)
  if ((event.currentTarget as HTMLInputElement).checked) next.add(id)
  else next.delete(id)
  selected.value = [...next]
  confirmed.value = false
}
function releasePreview() {
  if (dialog.value || busy.value === 'apply') return
  preview.value = null; selected.value = []; confirmed.value = false
}
const numberFormat = computed(() => new Intl.NumberFormat(uiLocale.value, { maximumFractionDigits: 2 }))
const integerFormat = computed(() => new Intl.NumberFormat(uiLocale.value))
function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  return numberFormat.value.format(bytes / (bytes < 1024 ** 2 ? 1024 : bytes < 1024 ** 3 ? 1024 ** 2 : 1024 ** 3))
    + (bytes < 1024 ** 2 ? ' KiB' : bytes < 1024 ** 3 ? ' MiB' : ' GiB')
}
function formatPercent(percent: number) {
  if (percent <= 0) return '0%'
  if (percent < 1) return '<1%'
  return `${Math.round(percent)}%`
}
function splitPath(raw: string) {
  const parts = raw.replaceAll('\\', '/').split('/').filter(Boolean)
  const name = parts.pop() || raw
  const dir = parts.length ? parts[parts.length - 1] : ''
  return { dir, name }
}
async function call(action: string, signal: AbortSignal, body?: object) {
  const res = await desktopRuntimeFetch('/api/workspace/storage-diagnostics/' + action, {
    signal, method: body ? 'POST' : 'GET', cache: 'no-store',
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  if (!res.ok) {
    const payload = await res.json().catch(() => null)
    throw new Error(typeof payload?.message === 'string' ? payload.message : controlStoragePanelText('retry'))
  }
  return res
}
async function run<T>(name: string, work: (signal: AbortSignal) => Promise<T>, accept: (value: T) => void) {
  if (busy.value) return
  const identity = ready(), controller = new AbortController()
  request = controller; busy.value = name; error.value = ''; notice.value = ''
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(name === 'duplicates' || name === 'convert' || (name === 'apply' && conversion.value) ? 180_000 : 45_000)])
  try {
    const value = await work(signal)
    if (!signal.aborted && identity === ready() && request === controller) accept(value)
  } catch (e) {
    if (!controller.signal.aborted && request === controller) error.value = e instanceof Error ? e.message : controlStoragePanelText('incomplete')
  } finally { if (request === controller) { busy.value = ''; request = undefined } }
}
function refresh() {
  return run('overview', async signal => (await call('overview', signal)).json() as Promise<Disk>, result => { data.value = result; source = ready() })
}
function inspect() {
  return run('preview', async signal => (await call('cleanup', signal, { dryRun: true })).json() as Promise<Preview>, result => {
    conversion.value = false; preview.value = result; selected.value = []; confirmed.value = false; dialog.value = true
  })
}
function inspectConversion() {
  if (!Number.isSafeInteger(minimumAge.value) || minimumAge.value < 7 || minimumAge.value > 3650) {
    error.value = controlStoragePanelText('invalidAge'); return
  }
  return run('convert', async signal => (await call('convert', signal, { dryRun: true, days: minimumAge.value })).json() as Promise<Preview>, result => {
    conversion.value = true; preview.value = result; selected.value = []; confirmed.value = false; dialog.value = true
  })
}
function apply() {
  const planId = preview.value?.planId, entries = [...selected.value], converting = conversion.value
  if (!planId || !entries.length || !confirmed.value) return
  return run('apply', async signal => (await call(converting ? 'convert' : 'cleanup', signal, {
    dryRun: false, planId, confirmation: storageConfirmationToken(converting), selected: entries,
  })).json() as Promise<{ removed: string[]; converted: string[]; skipped: string[]; freedBytes: number }>, result => {
    const count = converting ? result.converted.length : result.removed.length
    notice.value = controlStoragePanelText('applied', { value: converting ? controlStoragePanelText('converted') : controlStoragePanelText('cleaned'), count, value2: size(result.freedBytes), value3: result.skipped.length ? controlStoragePanelText('skipped', { length: result.skipped.length }) : '' })
    dialog.value = false; preview.value = null; selected.value = []
    data.value = null
  })
}
const duplicateFilesToRemove = computed(() => {
  const list = duplicates.value ?? []
  const groupSet = selectedDupGroupSet.value
  const ids: string[] = []
  let bytes = 0
  for (const group of list) {
    if (!groupSet.has(group.id)) continue
    const keepId = keepByGroup.value[group.id] || group.files[0]?.id
    for (const file of group.files) {
      if (file.id !== keepId) {
        ids.push(file.id)
        bytes += group.bytes
      }
    }
  }
  return { ids, bytes }
})
const totalDuplicateReclaim = computed(() => (duplicates.value ?? []).reduce((sum, g) => sum + g.bytes * Math.max(0, g.files.length - 1), 0))
function toggleDupGroup(groupId: string, event: Event) {
  const next = new Set(selectedDupGroups.value)
  if ((event.currentTarget as HTMLInputElement).checked) next.add(groupId)
  else next.delete(groupId)
  selectedDupGroups.value = [...next]
  dupConfirmed.value = false
}
function setDupKeeper(groupId: string, fileId: string) {
  keepByGroup.value = { ...keepByGroup.value, [groupId]: fileId }
  dupConfirmed.value = false
}
function selectAllDuplicates() {
  selectedDupGroups.value = (duplicates.value ?? []).map(g => g.id)
  dupConfirmed.value = false
}
function clearDupSelection() {
  selectedDupGroups.value = []
  dupConfirmed.value = false
}
function checkDuplicates() {
  return run('duplicates', async signal => (await call('duplicates', signal, { dryRun: true })).json() as Promise<DuplicatePlan>, result => {
    duplicatePlanId.value = result.planId
    const defaultOpen = result.groups.length <= 5
    duplicates.value = result.groups.map(group => ({ ...group, defaultOpen }))
    duplicatesPartial.value = result.partial
    const keepers: Record<string, string> = {}
    for (const group of result.groups) keepers[group.id] = group.files[0]?.id ?? ''
    keepByGroup.value = keepers
    selectedDupGroups.value = []
    dupConfirmed.value = false
  })
}
function applyDuplicates() {
  const planId = duplicatePlanId.value
  const ids = duplicateFilesToRemove.value.ids
  if (!planId || !ids.length || !dupConfirmed.value) return
  return run('applyDuplicates', async signal => (await call('duplicates', signal, {
    dryRun: false, planId, confirmation: storageConfirmationToken(false), selected: ids,
  })).json() as Promise<{ removed: string[]; skipped: string[]; freedBytes: number }>, result => {
    notice.value = controlStoragePanelText('applied', {
      value: controlStoragePanelText('cleaned'),
      count: result.removed.length,
      value2: size(result.freedBytes),
      value3: result.skipped.length ? controlStoragePanelText('skipped', { length: result.skipped.length }) : '',
    })
    duplicates.value = null
    duplicatePlanId.value = ''
    selectedDupGroups.value = []
    dupConfirmed.value = false
    data.value = null
  })
}
function download() {
  return run('bundle', async signal => (await call('bundle', signal)).blob(), blob => {
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url; anchor.download = 'huiyu-diagnostics.zip'; anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 15_000)
    notice.value = controlStoragePanelText('bundleSaved')
  })
}
watch(() => props.active, active => {
  if (active && (!data.value || source !== ready())) {
    preview.value = null; dialog.value = false; void refresh()
  }
  if (!active && busy.value !== 'apply') {
    request?.abort(); request = undefined; busy.value = ''
    dialog.value = false; preview.value = null; selected.value = []
  }
}, { immediate: true })
onScopeDispose(() => request?.abort())
</script>

<template>
  <section class="panel-card disk-panel" :aria-label="controlStoragePanelText('title')" :aria-busy="Boolean(busy)">
    <div v-if="data" v-memo="[data, shown, uiLocale]" class="disk-overview-hero">
      <div class="disk-overview-head">
        <strong class="disk-total-figure">{{ size(data.totalBytes) }}</strong>
        <span class="disk-total-files">{{ controlStoragePanelText('fileCount', { totalFiles: integerFormat.format(data.totalFiles) }) }}</span>
      </div>
      <div v-if="data.totalBytes" class="disk-meter" :aria-label="controlStoragePanelText('categoryUsage')">
        <span v-for="item in shown" :key="item.key" :title="`${item.label} · ${size(item.bytes)} · ${item.percent.toFixed(1)}%`"
          :style="{ flexGrow: item.bytes, backgroundColor: colors[item.key] }" />
      </div>
      <div v-if="shown.length" class="disk-legend">
        <span v-for="item in shown" :key="item.key" class="disk-legend-item">
          <span class="disk-swatch" :style="{ backgroundColor: colors[item.key] }" aria-hidden="true" />
          <span class="disk-legend-name">{{ item.label }}</span>
          <strong>{{ size(item.bytes) }}</strong>
        </span>
      </div>
    </div>
    <div class="disk-actions">
      <button class="btn btn-primary btn-sm" type="button" v-bind="scanButton('preview')" @click="inspect">{{ busy === 'preview' ? controlStoragePanelText('scanning') : controlStoragePanelText('previewCleanup') }}</button>
      <button class="btn btn-ghost btn-sm" type="button" v-bind="scanButton('duplicates')" @click="checkDuplicates">{{ busy === 'duplicates' ? controlStoragePanelText('checkingDuplicates') : controlStoragePanelText('findDuplicates') }}</button>
      <button class="btn btn-ghost btn-sm" type="button" v-bind="scanButton('overview')" @click="refresh">{{ busy === 'overview' ? controlStoragePanelText('refreshing') : controlStoragePanelText('refresh') }}</button>
      <button class="btn btn-quiet btn-sm disk-export-btn" type="button" :disabled="Boolean(busy)" @click="download"><ArchiveIcon name="download" />{{ controlStoragePanelText('export') }}</button>
    </div>
    <div v-if="data" v-memo="[data, shown, uiLocale]" class="disk-details">
      <div class="disk-categories">
        <details v-for="item in shown" :key="item.key" class="disk-category">
          <StudioDisclosureSummary>
            <span class="disk-category-main">
              <span class="disk-swatch" :style="{ backgroundColor: colors[item.key] }" aria-hidden="true" />
              <span class="disk-category-name">{{ item.label }}</span>
              <small class="disk-category-count">{{ controlStoragePanelText('itemCount', { files: integerFormat.format(item.files) }) }}</small>
            </span>
            <span class="disk-category-stats">
              <strong>{{ size(item.bytes) }}</strong>
              <small>{{ formatPercent(item.percent) }}</small>
            </span>
          </StudioDisclosureSummary>
          <ul v-if="item.largest.length" class="disk-file-list">
            <li v-for="file in item.largest" :key="file.path">
              <span class="disk-file-path" :title="file.path"><span v-if="splitPath(file.path).dir" class="disk-file-dir">{{ splitPath(file.path).dir }}/</span>{{ splitPath(file.path).name }}</span>
              <strong>{{ size(file.bytes) }}</strong>
            </li>
          </ul>
        </details>
      </div>
      <p v-if="data.partial" class="disk-note">{{ controlStoragePanelText('partial') }}</p>
    </div>
    <details class="disk-convert">
      <StudioDisclosureSummary>{{ controlStoragePanelText('convertOldPng') }}</StudioDisclosureSummary>
      <div class="disk-convert-body">
        <p class="disk-note">{{ controlStoragePanelText('conversionPolicy') }}</p>
        <div class="disk-convert-controls">
          <label class="disk-convert-age">
            <span>{{ controlStoragePanelText('minAge') }}</span>
            <input v-model.number="minimumAge" class="input" type="number" step="1" min="7" max="3650" :disabled="Boolean(busy)" />
            <span>{{ controlStoragePanelText('days') }}</span>
          </label>
          <button class="btn btn-ghost btn-sm" type="button" v-bind="scanButton('convert')" @click="inspectConversion">{{ busy === 'convert' ? controlStoragePanelText('checkingConversion') : controlStoragePanelText('previewConversion') }}</button>
        </div>
      </div>
    </details>
    <p v-if="busy" class="disk-note" role="status">{{ busy === 'apply' ? controlStoragePanelText('applying') : busy === 'bundle' ? controlStoragePanelText('bundling') : controlStoragePanelText('reading') }}</p>
    <p v-if="error && !dialog" class="disk-error" role="alert">{{ error }}</p>
    <p v-if="notice" class="disk-note" role="status">{{ notice }}</p>
    <div v-if="duplicates" class="disk-duplicates">
      <div class="disk-dup-head">
        <h3>{{ controlStoragePanelText('duplicatesTitle') }}</h3>
        <span v-if="duplicates.length" class="disk-dup-summary">{{ controlStoragePanelText('duplicateGroupCount', { groups: duplicates.length, value: size(totalDuplicateReclaim) }) }}</span>
        <div v-if="duplicates.length" class="disk-dup-bulk">
          <button class="btn btn-quiet btn-sm" type="button" :disabled="Boolean(busy)" @click="selectedDupGroups.length === duplicates.length ? clearDupSelection() : selectAllDuplicates()">
            {{ selectedDupGroups.length === duplicates.length ? controlStoragePanelText('duplicateClearSelection') : controlStoragePanelText('duplicateSelectAll') }}
          </button>
        </div>
      </div>
      <p v-if="duplicatesPartial" class="disk-note">{{ controlStoragePanelText('duplicateLimit') }}</p>
      <p v-if="!duplicates.length" class="disk-note">{{ controlStoragePanelText('noDuplicates') }}</p>
      <details v-for="group in duplicates" :key="group.id" class="disk-dup-group" :open="group.defaultOpen">
        <StudioDisclosureSummary>
          <span class="disk-dup-group-title">
            <input type="checkbox" :checked="selectedDupGroupSet.has(group.id)" :disabled="Boolean(busy)" :aria-label="controlStoragePanelText('copies', { value: size(group.bytes), length: group.files.length })" @click.stop @change="toggleDupGroup(group.id, $event)" />
            <span>{{ controlStoragePanelText('copies', { value: size(group.bytes), length: group.files.length }) }}</span>
            <strong class="disk-dup-reclaim">{{ controlStoragePanelText('duplicateReclaimable', { value: size(group.bytes * Math.max(0, group.files.length - 1)) }) }}</strong>
          </span>
        </StudioDisclosureSummary>
        <ul class="disk-dup-files">
          <li v-for="file in group.files" :key="file.id" :data-keep="keepByGroup[group.id] === file.id || undefined" :data-remove="selectedDupGroupSet.has(group.id) && keepByGroup[group.id] !== file.id || undefined">
            <label>
              <input type="radio" :name="`keep-${group.id}`" :checked="keepByGroup[group.id] === file.id" :disabled="Boolean(busy)" @change="setDupKeeper(group.id, file.id)" />
              <span class="disk-dup-path">{{ file.path }}</span>
              <span v-if="keepByGroup[group.id] === file.id || selectedDupGroupSet.has(group.id)" class="disk-dup-tag">{{ keepByGroup[group.id] === file.id ? controlStoragePanelText('duplicateKeep') : controlStoragePanelText('duplicateRemove') }}</span>
            </label>
          </li>
        </ul>
      </details>
      <div v-if="duplicateFilesToRemove.ids.length" class="disk-dup-footer">
        <label class="disk-confirm">
          <input v-model="dupConfirmed" type="checkbox" :disabled="Boolean(busy)" />
          {{ controlStoragePanelText('agreeDeleteDuplicates') }}
        </label>
        <div class="disk-dup-footer-actions">
          <span class="disk-total" role="status">{{ controlStoragePanelText('totalSelected', { length: duplicateFilesToRemove.ids.length, value: size(duplicateFilesToRemove.bytes) }) }}</span>
          <button class="btn btn-danger btn-sm" type="button" :disabled="!dupConfirmed || Boolean(busy)" @click="applyDuplicates">{{ busy === 'applyDuplicates' ? controlStoragePanelText('applying') : controlStoragePanelText('duplicateCleanupBtn') }}</button>
        </div>
      </div>
    </div>
  </section>
  <StudioDialog v-model:open="dialog" :title="conversion ? controlStoragePanelText('previewConversion') : controlStoragePanelText('cleanupTitle')" size="lg" :closedby="busy === 'apply' ? 'none' : 'closerequest'" :show-close="busy !== 'apply'" @close="releasePreview">
    <p>{{ controlStoragePanelText('previewPolicy') }}</p>
    <p v-if="preview?.partial">{{ controlStoragePanelText('moreCandidates') }}</p>
    <p v-if="!preview?.items.length">{{ controlStoragePanelText('noCandidates') }}</p>
    <!-- Render an empty list on close so v-memo releases the previous rows. -->
    <ul v-show="preview?.items.length" class="disk-select">
      <li v-for="item in preview?.items" :key="item.id" v-memo="[item, checkedIds.has(item.id), busy === 'apply', reasons, uiLocale]">
        <label><input :checked="checkedIds.has(item.id)" :value="item.id" type="checkbox" :disabled="busy === 'apply'" @change="selectItem(item.id, $event)" />
          <span>{{ reasons[item.reason] || item.reason }} · {{ item.path }}</span><strong>{{ size(item.bytes) }}<template v-if="item.outputBytes !== undefined"> → {{ size(item.outputBytes) }}</template></strong></label>
      </li>
    </ul>
    <label v-if="selected.length" class="disk-confirm"><input v-model="confirmed" type="checkbox" :disabled="busy === 'apply'" />{{ conversion ? controlStoragePanelText('agreeConvert') : controlStoragePanelText('agreeDelete') }}</label>
    <p v-if="error" role="alert">{{ error }}</p>
    <template #footer>
      <span class="disk-total" role="status">{{ controlStoragePanelText('totalSelected', { length: selected.length, value: size(estimated) }) }}</span>
      <button class="btn btn-quiet" type="button" :disabled="busy === 'apply'" @click="dialog = false">{{ controlStoragePanelText('close') }}</button>
      <button class="btn btn-danger" type="button" :disabled="!confirmed || !selected.length || Boolean(busy)" @click="apply">{{ conversion ? controlStoragePanelText('confirmConvert') : controlStoragePanelText('confirmCleanup') }}</button>
    </template>
  </StudioDialog>
</template>

<style scoped>
.disk-panel,.disk-details,.disk-duplicates { display:grid; gap:var(--s-3); }
.disk-overview-hero { display:grid; gap:var(--s-3); padding:var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); }
.disk-overview-head { display:flex; align-items:baseline; gap:var(--s-3); flex-wrap:wrap; }
.disk-total-figure { font-size:var(--fs-title-sm); font-weight:600; line-height:1.1; font-variant-numeric:tabular-nums; color:var(--text-primary); }
.disk-total-files { font-size:var(--fs-label-sm); color:var(--text-secondary); font-variant-numeric:tabular-nums; }
.disk-meter { display:flex; block-size:0.625rem; overflow:hidden; border-radius:var(--r-pill); background:var(--bg-elevated); }
.disk-meter span { flex-basis:0; min-width:0; }
.disk-legend { display:grid; grid-template-columns:repeat(auto-fill, minmax(12.5rem, 1fr)); gap:var(--s-2) var(--s-5); }
.disk-legend-item { display:flex; align-items:center; gap:var(--s-2); min-width:0; font-size:var(--fs-label-xs); color:var(--text-secondary); font-variant-numeric:tabular-nums; }
.disk-legend-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.disk-legend-item strong { color:var(--text-primary); font-weight:600; flex-shrink:0; }
.disk-swatch { inline-size:8px; block-size:8px; border-radius:var(--r-pill); flex:none; }
.disk-actions { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); }
.disk-export-btn { margin-inline-start:auto; }
@media (max-width:540px) { .disk-export-btn { margin-inline-start:0; } }
.disk-categories { display:grid; gap:var(--s-2); }
.disk-category,.disk-convert { border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-base); transition:border-color var(--motion-hover) var(--ease-out); }
.disk-category:hover,.disk-convert:hover { border-color:var(--border-strong); }
.disk-category > summary,.disk-convert > summary { padding:var(--s-2) var(--s-3); font-size:var(--fs-body-sm); color:var(--text-primary); cursor:pointer; }
.disk-category-main { display:inline-flex; align-items:center; gap:var(--s-2); min-width:0; flex:1; }
.disk-category-name { font-weight:500; color:var(--text-primary); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.disk-category-count { font-size:var(--fs-label-xs); color:var(--text-muted); font-variant-numeric:tabular-nums; flex-shrink:0; }
.disk-category-stats { display:inline-flex; align-items:baseline; gap:var(--s-2); margin-inline-start:auto; padding-inline-end:var(--s-1); font-variant-numeric:tabular-nums; flex-shrink:0; }
.disk-category-stats strong { font-size:var(--fs-body-sm); font-weight:600; color:var(--text-primary); }
.disk-category-stats small { min-inline-size:2.4rem; text-align:right; font-size:var(--fs-label-xs); color:var(--text-muted); }
.disk-file-list { list-style:none; margin:0 var(--s-3) var(--s-3); padding:var(--s-1) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-sm); background:var(--bg-surface); }
.disk-file-list li { display:flex; align-items:center; justify-content:space-between; gap:var(--s-3); padding:var(--s-1) 0; font-size:var(--fs-label-sm); border-bottom:1px solid var(--border-soft); }
.disk-file-list li:last-child { border-bottom:0; }
.disk-file-path { min-width:0; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--text-primary); font-family:var(--font-mono); font-size:var(--fs-mono-xs); }
.disk-file-dir { color:var(--text-muted); }
.disk-file-list strong { flex-shrink:0; font-variant-numeric:tabular-nums; font-size:var(--fs-label-xs); font-weight:600; color:var(--text-secondary); }
.disk-convert-body { display:grid; gap:var(--s-2); padding:0 var(--s-3) var(--s-3); }
.disk-convert-controls { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-3); }
.disk-convert-age { display:inline-flex; align-items:center; gap:var(--s-2); font-size:var(--fs-label-sm); color:var(--text-secondary); }
.disk-convert-age input { inline-size:5rem; min-block-size:2rem; padding:var(--s-1) var(--s-2); font-variant-numeric:tabular-nums; }
.disk-note { color:var(--text-secondary); font-size:var(--fs-label-sm); margin:0; }
.disk-error { color:var(--danger); font-size:var(--fs-label-sm); margin:0; }
/* Duplicate cleanup (from main e46148bd0), aligned with the compact category cards. */
.disk-dup-head { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2) var(--s-3); padding-inline:var(--s-1); }
.disk-dup-head h3 { margin:0; font-size:var(--fs-body-sm); font-weight:600; color:var(--text-primary); }
.disk-dup-summary { font-size:var(--fs-label-xs); color:var(--text-secondary); font-variant-numeric:tabular-nums; }
.disk-dup-bulk { margin-inline-start:auto; }
.disk-dup-group { border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-base); transition:border-color var(--motion-hover) var(--ease-out); }
.disk-dup-group:hover { border-color:var(--border-strong); }
.disk-dup-group > summary { padding:var(--s-2) var(--s-3); font-size:var(--fs-body-sm); color:var(--text-primary); cursor:pointer; }
.disk-dup-group-title { display:inline-flex; align-items:center; gap:var(--s-2); min-width:0; flex:1; }
.disk-dup-group-title input[type='checkbox'] { flex:none; margin:0; }
.disk-dup-reclaim { margin-inline-start:auto; padding-inline-end:var(--s-1); font-size:var(--fs-label-xs); font-weight:600; color:var(--text-secondary); font-variant-numeric:tabular-nums; white-space:nowrap; }
.disk-dup-files { list-style:none; margin:0 var(--s-3) var(--s-3); padding:var(--s-1); border:1px solid var(--border-soft); border-radius:var(--r-sm); background:var(--bg-surface); display:grid; gap:2px; }
.disk-dup-files li label { display:grid; grid-template-columns:auto minmax(0,1fr) auto; gap:var(--s-2); align-items:center; padding:var(--s-1) var(--s-2); border-radius:var(--r-sm); cursor:pointer; font-size:var(--fs-label-sm); }
.disk-dup-files li[data-keep='true'] label { background:color-mix(in srgb, var(--success) 10%, transparent); }
.disk-dup-files li[data-remove='true'] label { background:color-mix(in srgb, var(--danger) 10%, transparent); }
.disk-dup-path { min-width:0; overflow-wrap:anywhere; font-family:var(--font-mono); font-size:var(--fs-mono-xs); color:var(--text-primary); }
.disk-dup-tag { font-size:var(--fs-label-xs); font-weight:600; color:var(--text-muted); white-space:nowrap; }
.disk-dup-files li[data-keep='true'] .disk-dup-tag { color:var(--success-text); }
.disk-dup-files li[data-remove='true'] .disk-dup-tag { color:var(--danger-text); }
.disk-dup-footer { display:grid; gap:var(--s-2); padding:var(--s-2) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-surface); font-size:var(--fs-label-sm); }
.disk-dup-footer-actions { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); }
.disk-select { list-style:none; padding:0; display:grid; gap:var(--s-3); }
.disk-select label { display:flex; gap:var(--s-2); align-items:start; justify-content:space-between; }
.disk-select label span { flex:1; overflow-wrap:anywhere; }
.disk-select strong { flex-shrink:0; }
.disk-total { margin-inline-end:auto; font-variant-numeric:tabular-nums; }
@media (max-width:540px) { .disk-total { flex-basis:100%; } }
.disk-confirm { display:flex; align-items:center; gap:var(--s-2); }
</style>
