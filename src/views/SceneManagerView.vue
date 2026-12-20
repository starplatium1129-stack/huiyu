<template>
  <article class="page catalog-studio" style="--page-max:1660px">
    <nav ref="navigation" class="catalog-sidebar" :aria-label="managerPageText('navigation')">
      <template v-if="compact">
        <label for="catalog-destination">{{ managerPageText('directory') }}</label>
        <StudioSelect id="catalog-destination" :model-value="section === 'records' ? kind : section"
          :groups="destinations" :label="managerPageText('directory')" :disabled="busy || switchingSection" @update:model-value="navigateTo(String($event))" />
      </template>
      <template v-else>
      <div class="catalog-sidebar-head">
        <span class="catalog-sidebar-mark" aria-hidden="true"><ArchiveIcon name="manager" /></span>
        <div class="catalog-sidebar-copy">
          <strong>{{ managerPageText('title') }}</strong>
          <span>{{ managerPageText('organizeBackUp') }}</span>
        </div>
      </div>
      <div class="catalog-nav-group">
        <span class="catalog-nav-caption">{{ managerPageText('materials') }}</span>
        <button v-for="entry in kinds" :key="entry.value" type="button" :aria-current="section === 'records' && kind === entry.value ? 'page' : undefined" :disabled="busy || switchingSection" @click="switchKind(entry.value)">
          <ArchiveIcon :name="entry.icon" /><span>{{ entry.label }}</span><small>{{ counts[entry.value] ?? '—' }}</small>
        </button>
      </div>
      <div class="catalog-nav-group catalog-nav-secondary">
        <span class="catalog-nav-caption">{{ managerPageText('tools') }}</span>
        <button v-for="tool in supportSections" :key="tool.value" type="button" :aria-current="section === tool.value ? 'page' : undefined"
          :disabled="busy || switchingSection" @pointerenter="prewarmSupportSection(tool.value)" @focus="prewarmSupportSection(tool.value)" @click="switchSection(tool.value)"><ArchiveIcon :name="tool.icon" /><span>{{ tool.label }}</span></button>
      </div>
      </template>
    </nav>
    <div class="catalog-main" data-route-arrive>
      <header class="catalog-page-head" :class="{ 'has-changes': dirty }" data-fluid-glass>
        <div class="catalog-heading">
          <p class="catalog-kicker">{{ section === 'records' ? managerPageText('materials') : managerPageText('tools') }}</p>
          <h1 ref="pageTitle" tabindex="-1" data-screentone-furniture>{{ sectionTitle }}</h1>
        </div>
        <div v-if="section === 'records' || dirty" class="catalog-head-actions">
          <span v-if="selected || dirty" class="catalog-save-status" :class="{ 'has-changes': dirty }" role="status" aria-atomic="true"><span class="catalog-status-dot" aria-hidden="true" /><span v-content-motion:down="saveStatus" class="catalog-save-status-content">{{ saveStatus }}</span></span>
          <button v-if="dirty" class="btn btn-ghost" type="button" :disabled="busy || detailLoading" @click="reviewEdits">{{ managerPageText('review') }}</button>
          <button v-if="selected || dirty" class="btn btn-primary" type="button" :disabled="busy || detailLoading || !dirty" :data-loading="busy || undefined" :aria-busy="busy" @click="saveEdits">{{ busy ? managerPageText('busy') : managerPageText('save') }}</button>
          <StudioPopover :label="managerPageText('more')">
            <template #trigger><button class="btn btn-ghost" type="button"><ArchiveIcon name="manager" />{{ managerPageText('actions') }}</button></template>
            <div class="catalog-more-menu">
              <button type="button" :disabled="busy" @click="refreshContent"><ArchiveIcon name="refresh" />{{ managerPageText('refresh') }}</button>
              <button type="button" @click="exportDraft"><ArchiveIcon name="download" />{{ managerPageText('backUpEdits') }}</button>
              <button type="button" :disabled="busy" @click="exportSnapshot"><ArchiveIcon name="download" />{{ managerPageText('downloadBackup') }}</button>
            </div>
          </StudioPopover>
        </div>
      </header>
      <p v-if="hint" class="catalog-feedback" role="status" aria-live="polite">{{ hint }}</p>
      <div v-if="lastOnboardedCharacter" class="catalog-feedback catalog-onboarding-next" role="status"><span>{{ managerPageText('characterSaved', { value: characterNames[lastOnboardedCharacter] || lastOnboardedCharacter }) }}</span><button class="btn btn-primary btn-sm" type="button" :disabled="busy || dirty" @click="addBlueprintFor(lastOnboardedCharacter)">{{ managerPageText('createBlueprint') }}</button><button class="btn btn-quiet btn-sm" type="button" @click="lastOnboardedCharacter = ''">{{ managerPageText('later') }}</button></div>
      <div v-if="section === 'portraits'" v-content-motion="section" class="catalog-support-surface"><AsyncPanel :loader="loadCharacterArt" :label="managerPageText('portraitsPanel')" v-slot="{ component }"><component :is="component" ref="artManager" :initial-character-id="typeof route.query.character === 'string' ? route.query.character : undefined" /></AsyncPanel></div>
      <div v-else-if="section === 'media'" v-content-motion="section" class="catalog-support-surface"><AsyncPanel :loader="loadCatalogMedia" :label="managerPageText('samplePanel')" v-slot="{ component }"><component :is="component" :record="selected" :character-names="characterNames" /></AsyncPanel></div>
      <section v-else-if="section === 'tools'" v-content-motion="section" class="catalog-support-surface" :aria-busy="checking">
        <div class="catalog-tool-options">
          <button type="button" class="catalog-tool-card card-glint" :disabled="busy" @click="exportSnapshot"><span class="catalog-tool-icon" aria-hidden="true"><ArchiveIcon name="download" /></span><strong>{{ managerPageText('downloadBackup') }}</strong><small>{{ managerPageText('snapshotHint') }}</small></button>
          <button type="button" class="catalog-tool-card card-glint" :disabled="checking" :data-loading="checking || undefined" @click="listBackups"><span class="catalog-tool-icon" aria-hidden="true"><ArchiveIcon name="image" /></span><strong>{{ managerPageText('viewBackups') }}</strong><small>{{ managerPageText('backupsHint') }}</small></button>
          <button type="button" class="catalog-tool-card card-glint" :disabled="checking" :data-loading="checking || undefined" @click="checkContent"><span class="catalog-tool-icon" aria-hidden="true"><ArchiveIcon name="manager" /></span><strong>{{ managerPageText('checkRefs') }}</strong><small>{{ managerPageText('refsHint') }}</small></button>
        </div>
        <p class="catalog-feedback" role="status" aria-live="polite">{{ toolHint() }}</p>
        <div v-for="entry in backups" :key="entry.id" class="catalog-history-row"><span>{{ entry.label }} · {{ catalogDate(entry.createdAt) }}</span><small>{{ managerPageText('fileCount', { fileCount: entry.fileCount }) }}</small></div>
      </section>
      <section v-else-if="section === 'bulk'" v-content-motion="section" class="catalog-support-surface">
        <label class="catalog-file-picker"><ArchiveIcon name="upload" /><strong>{{ managerPageText('chooseFile') }}</strong><span>{{ managerPageText('acceptedFiles') }}</span><input type="file" accept="application/json,.json" :aria-label="managerPageText('chooseFile')" @change="readBulkFile" /></label>
        <details class="catalog-advanced"><StudioDisclosureSummary>{{ managerPageText('enterChanges') }}</StudioDisclosureSummary><div data-disclosure-content><textarea v-model="bulkInput" class="input catalog-bulk-input" rows="10" :aria-label="managerPageText('changeData')"></textarea><button class="btn btn-ghost" type="button" :disabled="busy" @click="loadBulk">{{ managerPageText('loadChanges') }}</button></div></details>
        <p v-if="bulkError" role="alert" class="catalog-error">{{ bulkError }}</p>
        <button v-if="selected && dirtyEditor" class="btn btn-ghost" type="button" @click="resumeEditor">{{ managerPageText('resumeDraft') }}</button>
        <div v-if="importSnapshot" class="catalog-actions"><span>{{ managerPageText('readCount', { length: importSnapshot.records.length }) }}</span><button class="btn btn-ghost" type="button" :disabled="busy || dirty" @click="importContent(true)">{{ managerPageText('previewImport') }}</button><button class="btn btn-primary" type="button" :disabled="busy || dirty || !importPreview" @click="importContent(false)">{{ managerPageText('confirmImport') }}</button></div>
      </section>
      <template v-else>
        <div v-content-motion="`${section}:${kind}`" class="catalog-workspace" :class="{ 'is-editing': showEditor }">
          <section v-show="libraryVisible" ref="libraryPane" class="catalog-library" :aria-label="managerPageText('contentList')" :aria-busy="loading">
            <header class="catalog-library-head">
              <div><h2>{{ managerPageText('records') }}</h2><span role="status">{{ listStatus }}</span></div>
              <div class="catalog-library-actions">
                <button v-if="selected && !showEditor" class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="resumeEditor">{{ managerPageText('resume') }}</button>
                <button v-if="kind === 'character'" class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="newRecord(true)">{{ managerPageText('addCharacter') }}</button>
                <button v-if="kind !== 'document'" class="btn btn-primary btn-sm" type="button" :disabled="busy" @click="newRecord()"><ArchiveIcon name="plus" />{{ managerPageText('newRecord', { sectionTitle }) }}</button>
              </div>
            </header>
            <CatalogListFilters ref="listFilters" v-model:search="search" v-model:sort="sort" v-model:character="character"
              v-model:category="category" v-model:rating="rating" :facets="listMatchesKind ? result?.facets : undefined"
              :character-names="characterNames" :visible="libraryVisible" />
            <ArchiveStatePanel v-if="error" compact kind="error" :title="managerPageText('loadFailed')" :message="error"><button class="btn btn-ghost btn-sm" type="button" @click="load">{{ managerPageText('retry') }}</button></ArchiveStatePanel>
            <div v-else-if="!loading && characterNamesUnavailable" class="catalog-actions" role="alert">
              <span>{{ managerPageText('namesPending') }}</span>
              <button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="retryCharacterNames">{{ managerPageText('reloadNames') }}</button>
            </div>
            <div ref="recordList" v-content-motion:right="loading ? false : listScope" class="catalog-record-list">
              <ArchiveStatePanel v-if="loading && !listMatchesKind" compact kind="loading" :title="managerPageText('loading')" />
              <StudioTooltip
                v-for="item in listMatchesKind ? result?.items : []"
                :key="item.kind + ':' + item.id"
                anchor
                :content="`${catalogTitle(item.kind, item.id, item.title)} · ${rowSubtitle(item)}`"
              >
                <button class="catalog-record-row card-glint" type="button" :aria-pressed="selected?.id === item.id && selected.kind === item.kind" :disabled="busy" @click="openContent(item, $event)">
                  <span class="catalog-row-art"><RuntimeImage v-if="rowImage(item)" :src="rowImage(item)" v-slot="{ image, failed }"><img v-if="image.src && !failed" v-bind="image" loading="lazy" alt="" :class="{ 'is-mature': rowSampleRating(item) === 'R18' }" /><ArchiveIcon v-else :name="kindIcon(item.kind)" /></RuntimeImage><ArchiveIcon v-else :name="kindIcon(item.kind)" /></span>
                  <span class="catalog-row-copy"><strong>{{ catalogTitle(item.kind, item.id, item.title) }}</strong><small>{{ rowSubtitle(item) }}</small></span>
                  <span v-if="pendingIds.has(item.id) || selected?.id === item.id && selected.kind === item.kind" class="catalog-row-state"><ArchiveIcon v-if="selected?.id === item.id && selected.kind === item.kind" name="success" /><small v-if="pendingIds.has(item.id)">{{ managerPageText('staged') }}</small></span>
                </button>
              </StudioTooltip>
              <ArchiveStatePanel v-if="!loading && !error && listMatchesKind && !result?.items.length" compact :kind="filtered ? 'filtered' : 'empty'" :title="filtered ? managerPageText('noMatches') : managerPageText('emptySection', { sectionTitle })"><button v-if="filtered" class="btn btn-ghost btn-sm" type="button" @click="listFilters?.clearAll()">{{ managerPageText('clear') }}</button></ArchiveStatePanel>
            </div>
            <StudioPagination v-if="totalPages > 1" v-model="page" :pages="totalPages" :disabled="loading" :label="managerPageText('pagination')" />
          </section>
          <section v-show="showEditor" ref="editorPane" v-content-motion:fade="detailLoading ? false : editorSession" class="catalog-editor-pane" tabindex="-1" :aria-label="managerPageText('editor')" :aria-busy="detailLoading">
            <button class="btn btn-quiet btn-sm catalog-back" type="button" @click="returnToList"><ArchiveIcon name="chevron-down" />{{ managerPageText('back') }}</button>
            <ArchiveStatePanel v-if="detailLoading" compact kind="loading" :title="managerPageText('opening')" />
            <template v-else-if="selected">
              <div class="catalog-editor-preview-strip" :aria-label="managerPageText('recordPreview')">
                <span class="catalog-preview-strip-thumb">
                  <RuntimeImage v-if="selectedPreviewImage" :src="selectedPreviewImage" v-slot="{ image, failed }">
                    <img v-if="image.src && !failed" v-bind="image" alt="" :class="{ 'is-mature': selectedPreviewAdult }" />
                    <ArchiveIcon v-else :name="kindIcon(selected.kind)" />
                  </RuntimeImage>
                  <ArchiveIcon v-else :name="kindIcon(selected.kind)" />
                </span>
                <div class="catalog-preview-strip-copy">
                  <div class="catalog-preview-strip-badges">
                    <span class="catalog-preview-badge">{{ kindLabel(selected.kind) }}</span>
                    <span v-if="selectedCharacterLabel" class="catalog-preview-badge is-character">{{ selectedCharacterLabel }}</span>
                    <span v-if="selectedCategoryLabel" class="catalog-preview-badge">{{ selectedCategoryLabel }}</span>
                    <span v-if="selectedPreviewAdult" class="catalog-preview-badge is-adult">{{ managerPageText('adultRating') }}</span>
                  </div>
                  <strong class="catalog-preview-strip-title">{{ recordTitle(selected) }}</strong>
                </div>
              </div>
              <p v-if="editorPendingNotice" class="catalog-feedback" role="status">{{ editorPendingNotice }}</p>
              <CatalogRecordEditor :key="editorSession" v-model:record="selected" :advanced="advanced" :advanced-error="advancedError" :field-error="fieldError" :editor-session="editorSession" @advanced="updateAdvanced" @apply-advanced="applyAdvanced" @discard-advanced="discardAdvanced" @field-input="clearFieldError" :disabled="busy || !!editorPendingNotice" :character-names="characterNames" :pending="pending" :dirty="dirtyEditor" @stage="stage" @duplicate="add(true)" @remove="archiveContent" />
              <details v-if="selected.revision" class="catalog-history" :aria-busy="historyLoading">
                <StudioDisclosureSummary>{{ managerPageText('history') }}</StudioDisclosureSummary>
                <p v-if="historyLoading" role="status">{{ managerPageText('historyLoading') }}</p>
                <div v-else-if="historyError" class="catalog-error" role="alert"><p>{{ managerPageText('historyFailed', { historyError }) }}</p><button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="retryHistory">{{ managerPageText('reloadHistory') }}</button></div>
                <p v-else-if="!history.length" class="catalog-note">{{ managerPageText('noHistory') }}</p>
                <div v-for="entry in history" :key="entry.revision" class="catalog-history-row"><span>{{ catalogDate(entry.at) }}</span><button class="btn btn-ghost btn-sm" type="button" :disabled="busy || !!editorPendingNotice" @click="restore(entry.revision)">{{ managerPageText('restore') }}</button></div>
                <button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="compareCurrent">{{ managerPageText('viewLatest') }}</button>
              </details>
              <section v-if="currentServer" class="catalog-conflict"><h3>{{ currentServer.revision === selected.revision ? managerPageText('latest') : managerPageText('conflict') }}</h3><p>{{ managerPageText('versions', { revision: selected.revision, revision2: currentServer.revision }) }}</p><details><StudioDisclosureSummary>{{ managerPageText('viewSaved') }}</StudioDisclosureSummary><pre>{{ JSON.stringify(currentServer.data, null, 2) }}</pre></details><button v-if="currentServer.revision !== selected.revision" class="btn btn-ghost" type="button" :disabled="busy || !!editorPendingNotice" @click="adoptRevision">{{ managerPageText('continue') }}</button></section>
            </template>
          </section>
        </div>
      </template>
      <section v-if="pending.length" ref="pendingArea" class="catalog-review-area">
        <details :open="pendingOpen" @toggle="pendingOpen = ($event.target as HTMLDetailsElement).open"><StudioDisclosureSummary>{{ managerPageText('pending', { length: pending.length }) }}</StudioDisclosureSummary><div data-disclosure-content><div v-for="(change, index) in pending" :key="change.kind + ':' + change.id" class="catalog-history-row"><span>{{ kindLabel(change.kind) }} · {{ pendingTitle(change) }} <small>{{ change.remove ? managerPageText('archiving') : change.expectedRevision ? managerPageText('edited') : managerPageText('newItem') }}</small></span><button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="withdrawPending(change, index)">{{ managerPageText('undo') }}</button></div></div></details>
      </section>
      <div v-if="preview" ref="reviewArea" tabindex="-1" :aria-label="managerPageText('preview')" role="region"><CatalogChangePreview :preview="preview" /></div>
    </div>
  </article>
</template>
<script setup lang="ts">
import { managerPageText } from '@/i18n/managerPage'

import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useMediaQuery } from '@vueuse/core'
import { useRoute } from 'vue-router'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import ArchiveIcon, { type ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioPagination from '@/components/ui/StudioPagination.vue'
import StudioPopover from '@/components/ui/StudioPopover.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import CatalogRecordEditor from '@/components/maintenance/CatalogRecordEditor.vue'
import CatalogListFilters from '@/components/maintenance/CatalogListFilters.vue'
const CatalogChangePreview = defineAsyncComponent(() => import('@/components/maintenance/CatalogChangePreview.vue'))
import { useCatalogMaintenance } from '@/composables/scene/useCatalogMaintenance'
import { catalogTitle, catalogRating, catalogCategory, catalogDate, recordTitle } from '@/composables/scene/catalogFields'
import type { CatalogChange, CatalogKind, CatalogSummary } from '@/api/catalogApi'
import { catalogApi } from '@/api/catalogApi'
import type { BackupEntry } from '@/api/maintenanceApi'
import { popularPortraitSrc } from '@/utils/popularPortraitSource'
import { prefetchAsyncPanel } from '@/utils/asyncPanelCache'
import { catalogShowcaseId } from '@/utils/showcaseManifest'
import { useShowcaseAssets } from '@/composables/scene/useShowcaseAssets'
import { scrollBehavior } from '@/utils/motionPreference'
import { createDeadlockFreeQueue, createLinearizer } from '@/utils/concurrencyContract'
import '@/assets/css/catalog-maintenance.css'
const section = ref('records'), route = useRoute(), editorPane = ref<HTMLElement | null>(null)
const recordList = ref<HTMLElement | null>(null)
const libraryPane = ref<HTMLElement | null>(null), reviewArea = ref<HTMLElement | null>(null)
const navigation = ref<HTMLElement | null>(null)
const listFilters = ref<InstanceType<typeof CatalogListFilters> | null>(null)
const compact = useMediaQuery('(max-width: 820px)')
const browsing = ref(true)
const pageTitle = ref<HTMLElement | null>(null), pendingArea = ref<HTMLElement | null>(null), pendingOpen = ref(false)
const loadCharacterArt = () => import('@/components/maintenance/CharacterArtManager.vue')
const artManager = ref<InstanceType<typeof import('@/components/maintenance/CharacterArtManager.vue')['default']> | null>(null)
const switchingSection = ref(false)
const loadCatalogMedia = () => import('@/components/maintenance/CatalogMediaManager.vue')
function prewarmSupportSection(value: string) {
  if (value === 'portraits') prefetchAsyncPanel(loadCharacterArt)
  else if (value === 'media') prefetchAsyncPanel(loadCatalogMedia)
}
const checking = ref(false), toolHint = ref<() => string>(() => ''), backups = ref<BackupEntry[]>([])
const kinds = computed<Array<{ value: CatalogKind; label: string; icon: ArchiveIconName }>>(() => [
  { value: 'character', label: managerPageText('characters'), icon: 'character' }, { value: 'outfit', label: managerPageText('outfits'), icon: 'wardrobe' },
  { value: 'scene', label: managerPageText('scenes'), icon: 'scene' }, { value: 'blueprint', label: managerPageText('blueprints'), icon: 'spark' }, { value: 'document', label: managerPageText('tags'), icon: 'manager' },
])
const supportSections = computed(() => [
  { value: 'portraits', label: managerPageText('portraits'), icon: 'character' }, { value: 'media', label: managerPageText('samples'), icon: 'gallery' },
  { value: 'bulk', label: managerPageText('bulk'), icon: 'upload' }, { value: 'tools', label: managerPageText('files'), icon: 'download' },
] as const)
function kindLabel(key: CatalogKind) { return kinds.value.find(item => item.value === key)!.label }
const { kind, changeKind, search, character, category, rating, sort, page, result, listScope, listMatchesKind, counts, loading, error, hint, selected, currentServer, detailLoading, pending, busy, preview, history, historyLoading, historyError, loadHistory, advanced, advancedError, fieldError, editorSession, updateAdvanced, applyAdvanced, discardAdvanced, dirtyEditor, dirty, editorPendingNotice, totalPages, bulkInput, bulkError, importSnapshot, importPreview, importContent, load, select, add, stage, remove, withdrawPending: withdrawChange, submit, compareCurrent, adoptRevision, lastOnboardedCharacter, restore, loadBulk, readBulkFile: readBulkSource, exportDraft, exportSnapshot, characterNames, characterNamesUnavailable } = useCatalogMaintenance(editorPane)
watch(listScope, () => { recordList.value?.scrollTo(0, 0) }, { flush: 'post' })
const needsSamples = computed(() => section.value === 'records' && (kind.value === 'scene' || kind.value === 'blueprint'))
const { entryFor, thumbUrl, reload: reloadAssets } = useShowcaseAssets(undefined, () => needsSamples.value)
watch(preview, value => { if (value) pendingOpen.value = true })
const sectionTitle = computed(() => section.value === 'records' ? kindLabel(kind.value) : supportSections.value.find(tool => tool.value === section.value)?.label || '')
const destinations = computed(() => [
  { label: managerPageText('materials'), options: kinds.value.map(item => ({ value: item.value, label: item.label + (counts.value[item.value] === undefined ? '' : ' · ' + counts.value[item.value]) })) },
  { label: managerPageText('tools'), options: supportSections.value },
])
const showEditor = computed(() => !!selected.value && !browsing.value)
const libraryVisible = computed(() => !compact.value || !showEditor.value)
const filtered = computed(() => !!(search.value || character.value || category.value || rating.value))
const pendingIds = computed(() => new Set(pending.value.filter(change => change.kind === kind.value).map(change => change.id)))
const listStatus = computed(() => {
  if (loading.value) return managerPageText('loadingEllipsis')
  if (detailLoading.value && !showEditor.value) return managerPageText('openingEllipsis')
  if (!listMatchesKind.value || !result.value) return ''
  return managerPageText(filtered.value ? 'matched' : 'total', { count: result.value.total })
})
const saveStatus = computed(() => busy.value ? managerPageText('busy') : dirtyEditor.value ? managerPageText('unsaved') : pending.value.length ? managerPageText('awaitingSave', { count: pending.value.length }) : selected.value?.revision ? managerPageText('saved') : managerPageText('draft'))
function kindIcon(value: CatalogKind): ArchiveIconName { return kinds.value.find(entry => entry.value === value)!.icon }
function refreshContent() { void load(); if (needsSamples.value) void reloadAssets().catch(() => {}) }
async function focusEditor() {
  await nextTick()
  if (section.value !== 'records' || !showEditor.value) return
  editorPane.value?.focus({ preventScroll: true })
  editorPane.value?.scrollIntoView({ block: 'start', behavior: 'instant' })
}
async function resumeEditor() {
  if (!await switchSection('records')) return
  browsing.value = false
  await focusEditor()
}
async function newRecord(popular = false) {
  if (await add(false, popular)) await resumeEditor()
}
async function returnToList() {
  browsing.value = true
  await nextTick()
  const row = recordList.value?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]:enabled')
  if (row) row.focus()
  else listFilters.value?.focusSearch()
}
watch(compact, async value => {
  if (value && showEditor.value && libraryPane.value?.contains(document.activeElement)) browsing.value = true
  if (navigation.value?.contains(document.activeElement)) {
    await nextTick()
    navigation.value?.querySelector<HTMLElement>('[role="combobox"], [aria-current="page"]')?.focus({ preventScroll: true })
  }
})
function rowImage(item: CatalogSummary) {
  if (item.kind === 'character') return popularPortraitSrc(item.id)
  if (item.kind === 'outfit') return popularPortraitSrc(item.characterId)
  if (item.kind === 'scene' || item.kind === 'blueprint') return thumbUrl(catalogShowcaseId(item))
  return ''
}
function rowSampleRating(item: CatalogSummary) {
  return item.kind === 'scene' || item.kind === 'blueprint' ? entryFor(catalogShowcaseId(item))?.rating ?? item.rating : item.rating
}
const selectedDataRecord = computed(() => (selected.value?.data && typeof selected.value.data === 'object' ? selected.value.data as Record<string, unknown> : null))
const selectedCharacterId = computed(() => {
  if (!selected.value) return ''
  if (selected.value.kind === 'character') return selected.value.id
  const raw = selectedDataRecord.value?.characterId
  return typeof raw === 'string' ? raw : ''
})
const selectedCharacterLabel = computed(() => {
  const id = selectedCharacterId.value
  return id ? (characterNames.value[id] || id) : ''
})
const selectedCategoryLabel = computed(() => {
  const raw = selectedDataRecord.value?.category
  return typeof raw === 'string' && raw ? catalogCategory(raw) : ''
})
const selectedSampleId = computed(() => {
  const record = selected.value
  if (record?.kind !== 'scene' && record?.kind !== 'blueprint') return ''
  return catalogShowcaseId({ kind: record.kind, id: record.id, characterId: selectedCharacterId.value })
})
const selectedPreviewImage = computed(() => {
  if (selected.value?.kind === 'character') return popularPortraitSrc(selected.value.id)
  if (selected.value?.kind === 'outfit') return popularPortraitSrc(selectedCharacterId.value)
  return selectedSampleId.value ? thumbUrl(selectedSampleId.value) : ''
})
const selectedPreviewAdult = computed(() => {
  const sampleRating = selectedSampleId.value ? entryFor(selectedSampleId.value)?.rating : undefined
  return (sampleRating ?? selectedDataRecord.value?.rating) === 'R18'
})
function rowSubtitle(item: CatalogSummary) {
  if (item.kind === 'document') return ({ tags: managerPageText('keywords'), curation: managerPageText('featured'), 'tag-dictionary-policy': managerPageText('synonyms'), 'prompt-pinned-scenes': managerPageText('verified'), loras: managerPageText('resources'), 'retired-scenes': managerPageText('archived') } as Record<string, string>)[item.id] || managerPageText('materials')
  const role = item.kind !== 'character' ? characterNames.value[item.characterId] : ''
  return [role, catalogCategory(item.category), item.rating === 'R18' ? catalogRating(item.rating) : ''].filter(Boolean).join(' · ') || kindLabel(item.kind)
}
function retryCharacterNames(event: MouseEvent) {
  if (document.activeElement === event.currentTarget) listFilters.value?.focusSearch()
  void load()
}
function retryHistory(event: MouseEvent) {
  const button = event.currentTarget
  if (button instanceof HTMLButtonElement && document.activeElement === button) button.closest('details')?.querySelector<HTMLElement>(':scope > summary')?.focus({ preventScroll: true })
  void loadHistory()
}
function pendingTitle(change: CatalogChange) {
  if (change.data) return recordTitle({ kind: change.kind, id: change.id, revision: change.expectedRevision, sortOrder: 0, createdAt: null, updatedAt: null, data: change.data })
  return catalogTitle(change.kind, change.id, result.value?.items.find(row => row.kind === change.kind && row.id === change.id)?.title || change.id)
}
async function openContent(item: CatalogSummary, event: MouseEvent) {
  if (selected.value?.revision && !detailLoading.value && selected.value.kind === item.kind && selected.value.id === item.id) {
    await resumeEditor()
    return
  }
  const intent = new AbortController()
  let interrupted = false
  const interrupt = (event: Event) => {
    if (event.target instanceof Element && event.target.closest('[role="alertdialog"]')) return
    interrupted = true
  }
  // Loading can shrink a long editor and clamp scrollY. Only subsequent input
  // indicates that the user has moved on; layout changes must not cancel entry.
  for (const name of ['wheel', 'touchstart', 'pointerdown', 'keydown']) window.addEventListener(name, interrupt, { passive: true, signal: intent.signal })
  try {
    if (!await select(item)) return
    if (interrupted || section.value !== 'records') return
    browsing.value = false
    await nextTick()
    if (compact.value || event.detail === 0) await focusEditor()
    else editorPane.value?.scrollIntoView({ block: 'start', behavior: scrollBehavior() })
  } finally { intent.abort() }
}
async function archiveContent() {
  const source = document.activeElement
  await remove()
  await nextTick()
  if (!selected.value && source && !source.isConnected && document.activeElement === document.body)
    listFilters.value?.focusSearch()
}
async function withdrawPending(change: CatalogChange, index: number) {
  const previousFocus = document.activeElement
  if (!withdrawChange(change)) return
  const editor = selected.value, changes = pending.value, currentKind = kind.value, currentSection = section.value
  await nextTick()
  if (selected.value !== editor || pending.value !== changes || kind.value !== currentKind || section.value !== currentSection || detailLoading.value || busy.value) return
  if (!previousFocus || previousFocus.isConnected || document.activeElement !== document.body) return
  const buttons = pendingArea.value?.querySelectorAll<HTMLButtonElement>('button')
  const target = buttons?.[Math.min(index, buttons.length - 1)] || pageTitle.value
  target?.focus()
  if (target === pageTitle.value) target?.scrollIntoView({ block: 'center', behavior: 'instant' })
}
async function prepareEdits() {
  if (!dirtyEditor.value) return true
  if (!await switchSection('records')) return false
  browsing.value = false
  await nextTick()
  return stage()
}
async function saveEdits() { if (await prepareEdits()) await submit(false) }
async function addBlueprintFor(characterId: string) {
  if (busy.value || dirty.value || !await switchSection('records')) return
  kind.value = 'blueprint'; character.value = characterId
  if (await add() && selected.value?.kind === 'blueprint') {
    (selected.value.data as Record<string, unknown>).characterId = characterId
    lastOnboardedCharacter.value = ''
    await resumeEditor()
  }
}
function clearFieldError() { fieldError.value = null }
async function reviewEdits() {
  if (!await prepareEdits()) return
  await submit(true)
  await nextTick()
  if (!preview.value) return
  reviewArea.value?.focus({ preventScroll: true })
  reviewArea.value?.scrollIntoView({ block: 'start', behavior: scrollBehavior() })
}
const TOOL_ACTION_TIMEOUT_MS = 15_000
const toolLinearizer = createLinearizer()
const toolQueue = createDeadlockFreeQueue()
async function checkContent() {
  if (checking.value) return
  const token = toolLinearizer.begin()
  checking.value = true
  try {
    await toolQueue.enqueue(() => catalogApi.check(), { timeoutMs: TOOL_ACTION_TIMEOUT_MS })
    token.commit(() => { toolHint.value = () => managerPageText('refsOk') })
  } catch (e) {
    token.commit(() => { toolHint.value = () => (e as Error).message })
  } finally {
    token.commit(() => { checking.value = false })
  }
}
async function listBackups() {
  if (checking.value) return
  const token = toolLinearizer.begin()
  checking.value = true
  try {
    const entries = await toolQueue.enqueue(async () => {
      const { maintenanceApi } = await import('@/api/maintenanceApi')
      return (await maintenanceApi.listBackups()).entries
    }, { timeoutMs: TOOL_ACTION_TIMEOUT_MS })
    token.commit(() => {
      backups.value = entries
      toolHint.value = () => managerPageText('found', { count: entries.length })
    })
  } catch (e) {
    token.commit(() => { toolHint.value = () => (e as Error).message })
  } finally {
    token.commit(() => { checking.value = false })
  }
}
async function switchSection(value: string) {
  if (busy.value || switchingSection.value) return false
  if (value === section.value) return true
  switchingSection.value = true
  try {
    if (artManager.value && !await artManager.value.canLeave()) return false
    section.value = value
    return true
  } finally { switchingSection.value = false }
}
async function switchKind(value: CatalogKind) {
  if (busy.value || switchingSection.value) return
  switchingSection.value = true
  try {
    if (artManager.value && !await artManager.value.canLeave()) return
    if (!await changeKind(value)) return
    section.value = 'records'
    browsing.value = true
  } finally { switchingSection.value = false }
}
function navigateTo(value: string) {
  const entry = kinds.value.find(item => item.value === value)
  if (entry) void switchKind(entry.value)
  else void switchSection(value)
}
async function readBulkFile(event: Event) { const file = (event.target as HTMLInputElement).files?.[0]; if (file) await readBulkSource(file) }
onMounted(() => {
  if (route.query.tab === 'portraits') section.value = 'portraits'
  if (typeof route.query.created === 'string') {
    const id = route.query.created
    kind.value = /^sc\d+$/.test(id) ? 'scene' : 'blueprint'
    search.value = id
    void select({ kind: kind.value, id }).then(opened => { if (opened) browsing.value = false })
  }
})
onBeforeUnmount(() => {
  toolLinearizer.invalidate()
  checking.value = false
})
</script>
