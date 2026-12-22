<template>
  <section class="character-art-manager" aria-labelledby="character-art-title">
    <header class="character-art-heading">
      <div class="character-art-heading-copy">
        <h2 id="character-art-title">{{ portraitManagerText('title') }}</h2>
        <div v-if="profiles.length" class="character-art-stats">
          <span>{{ portraitManagerText('rosterCount', { count: profiles.length }) }}</span>
          <span v-if="customTotal > 0" class="is-custom">{{ portraitManagerText('customCount', { count: customTotal }) }}</span>
        </div>
      </div>
      <div class="character-art-head-actions">
        <button class="btn btn-ghost btn-sm" type="button" :disabled="loading || saving" @click="load"><ArchiveIcon name="refresh" />{{ portraitManagerText('reload') }}</button>
        <template v-if="profiles.length">
          <button class="btn btn-ghost btn-sm" type="button" :disabled="!custom || !ready || saving || reading" @click="reset">{{ portraitManagerText('restore') }}</button>
          <button class="btn btn-primary btn-sm" type="button" :disabled="!fileReady || !ready || saving || reading" :data-loading="saving || undefined" @click="save">{{ saving ? portraitManagerText('syncing') : portraitManagerText('apply') }}</button>
        </template>
      </div>
    </header>

    <p v-if="loading" class="character-art-note" role="status">{{ portraitManagerText('loading') }}</p>
    <p v-if="error" class="character-art-error" role="alert">{{ error }}</p>
    <p v-if="feedback" class="character-art-success" role="status">{{ feedback }}</p>

    <div v-if="profiles.length" class="character-art-layout">
      <!-- 左侧角色名册：充分利用桌面宽屏，直接预览与切换角色；窄屏退化为可搜索下拉 -->
      <aside v-if="!compactRoster" class="character-art-roster" :aria-label="portraitManagerText('select')">
        <StudioSearch v-model="rosterQuery" class="character-art-search" :label="portraitManagerText('select')" :placeholder="portraitManagerText('searchPlaceholder')" />
        <div class="character-art-roster-list" role="listbox" :aria-label="portraitManagerText('select')">
          <MeasuredVirtualRows v-if="filteredProfiles.length" :items="filteredProfiles" :item-key="item => item.id" :estimate="58" :threshold="20" :keep-keys="selectedId ? [selectedId] : []" v-slot="{ item }">
            <button
              type="button"
              role="option"
              class="character-art-roster-item"
              :aria-selected="selectedId === item.id"
              :disabled="saving || reading"
              @click="selectCharacter(item.id)"
            >
              <CharacterPortrait class="character-art-roster-thumb" :src="rosterThumb(item)" :name="item.name" />
              <span class="character-art-roster-copy">
                <strong>{{ item.name }}</strong>
                <small>{{ rosterSubtitle(item) }}</small>
              </span>
              <span class="character-art-badge" :class="characterArtEntry(item.id) ? 'is-custom' : 'is-builtin'">
                {{ characterArtEntry(item.id) ? portraitManagerText('custom') : portraitManagerText('builtin') }}
              </span>
            </button>
          </MeasuredVirtualRows>
          <p v-else class="character-art-roster-empty" role="status">{{ portraitManagerText('noMatches') }}</p>
        </div>
      </aside>
      <div v-else class="character-art-compact-select">
        <StudioSelect
          :model-value="selectedId"
          :label="portraitManagerText('select')"
          :options="selectOptions"
          :searchable="profiles.length > 8"
          virtualize
          :disabled="saving || reading"
          @update:model-value="value => selectCharacter(String(value))"
        />
      </div>

      <!-- 右侧双栏等高立绘对比舞台 -->
      <div v-content-motion:fade="selectedId" class="character-art-workspace">
        <div class="character-art-subject">
          <div class="character-art-subject-title">
            <strong>{{ current?.name || selectedId }}</strong>
            <span class="character-art-badge" :class="custom ? 'is-custom' : 'is-builtin'">{{ custom ? portraitManagerText('custom') : portraitManagerText('builtin') }}</span>
            <span v-if="currentSourceLabel" class="character-art-subject-source">{{ currentSourceLabel }}</span>
          </div>
          <span v-if="custom" class="character-art-meta">{{ custom.width }} × {{ custom.height }} · {{ custom.hasTransparency ? portraitManagerText('transparent') : portraitManagerText('opaque') }}</span>
        </div>

        <div class="character-art-grid">
          <section class="character-art-card">
            <header class="character-art-card-head">
              <h3>
                <span>{{ portraitManagerText('current') }}</span>
                <span class="character-art-badge" :class="custom ? 'is-custom' : 'is-builtin'">{{ custom ? portraitManagerText('custom') : portraitManagerText('builtin') }}</span>
              </h3>
              <div class="studio-segments studio-segments--compact character-art-mode" role="group" :aria-label="portraitManagerText('viewMode')">
                <AnimatedSelection />
                <button type="button" class="filter-pill" :class="{ active: !showParticles }" :aria-pressed="!showParticles" @click="showParticles = false">{{ portraitManagerText('portraitTab') }}</button>
                <button type="button" class="filter-pill" :class="{ active: showParticles }" :aria-pressed="showParticles" @click="showParticles = true">{{ portraitManagerText('particleTab') }}</button>
              </div>
            </header>
            <div class="character-art-stage" :class="{ 'is-particles': showParticles }">
              <div v-if="showParticles" v-content-motion:fade="showParticles" class="character-art-particles">
                <AsyncPanel :loader="loadParticleField" :label="portraitManagerText('particles')" v-slot="{ component }">
                  <component :is="component" :shape="particleTheme.shape" :portrait-id="selectedId" :label="portraitManagerText('savedParticles', { value: current?.name || '' })" density="ambient" />
                </AsyncPanel>
              </div>
              <template v-else>
                <RuntimeImage v-if="originalUrl" :src="originalUrl" v-slot="{ image, failed }">
                  <img v-if="image.src && !failed" v-bind="image" class="character-art-image" :alt="portraitManagerText('portrait', { value: current?.name || '' })" />
                  <ArchiveStatePanel v-else compact :kind="failed ? 'error' : 'loading'" :title="failed ? portraitManagerText('unavailable') : portraitManagerText('loadingCurrent')" :message="failed ? portraitManagerText('retryHint') : ''" />
                </RuntimeImage>
                <ArchiveStatePanel v-else compact kind="empty" :title="portraitManagerText('empty')" />
              </template>
            </div>
          </section>

          <section
            class="character-art-card"
            :class="{ 'is-drop-active': draggingFile }"
            @dragenter.prevent="onDragEnter"
            @dragover.prevent="onDragOver"
            @dragleave="onDragLeave"
            @drop.prevent="onDrop"
          >
            <header class="character-art-card-head">
              <h3 ref="replacementHeading" tabindex="-1">
                <span>{{ portraitManagerText('replacement') }}</span>
                <span v-if="file" class="character-art-badge is-candidate">{{ fileReady ? portraitManagerText('candidate') : portraitManagerText('checkOrigin') }}</span>
              </h3>
              <div v-if="file" class="character-art-card-tools">
                <button class="btn btn-quiet btn-sm" type="button" :disabled="!ready || saving || reading || !local" @click="chooseFile">{{ portraitManagerText('rechoose') }}</button>
                <button class="btn btn-quiet btn-sm" type="button" :disabled="saving" @click="cancelReplacement">{{ portraitManagerText('cancel') }}</button>
              </div>
            </header>
            <input ref="fileInput" hidden type="file" accept="image/png,image/jpeg,image/webp" @change="onFile" />
            <div class="character-art-stage" :class="{ 'is-empty-drop': !previewUrl }">
              <RuntimeImage v-if="previewUrl" :src="previewUrl" v-slot="{ image, failed }">
                <img v-if="image.src && !failed" v-bind="image" class="character-art-image" :alt="portraitManagerText('newPortrait')" />
                <ArchiveStatePanel v-else compact :kind="failed ? 'error' : 'loading'" :title="failed ? portraitManagerText('previewFailed') : portraitManagerText('loadingPreview')" :message="failed ? portraitManagerText('reselect') : ''" />
              </RuntimeImage>
              <div v-else class="character-art-dropzone">
                <span class="character-art-drop-icon" aria-hidden="true"><ArchiveIcon name="upload" /></span>
                <strong>{{ draggingFile ? portraitManagerText('dropActive') : portraitManagerText('noImage') }}</strong>
                <p class="character-art-note">{{ portraitManagerText('dropHint') }}</p>
                <button class="btn btn-primary btn-sm" type="button" :disabled="!ready || saving || reading || !local" @click="chooseFile"><ArchiveIcon name="image" />{{ reading ? portraitManagerText('checking') : portraitManagerText('choose') }}</button>
                <div class="character-art-spec-list">
                  <p class="character-art-note">{{ portraitManagerText('limits') }}</p>
                  <p class="character-art-note">{{ portraitManagerText('transparentHint') }}</p>
                </div>
              </div>
            </div>
            <footer v-if="file" class="character-art-file-bar">
              <span class="character-art-file-name">{{ file.name }}</span>
              <span class="character-art-meta">{{ formatBytes(file.size) }}</span>
            </footer>
          </section>
        </div>
      </div>
    </div>
  </section>
</template>

<script lang="ts">
import { portraitManagerText } from '@/i18n/portraitManager'

import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { useSceneStore } from '@/stores/sceneStore'
import { parseCharacterProfiles, type CharacterProfile } from '@/utils/characterProfiles'
import { isPopularPortraitPending, popularPortraitFullSrc, popularPortraitSrc } from '@/utils/popularPortraitSource'
import { franchiseKey, franchiseLabel } from '@/utils/franchiseLabel'
import { resolveRuntimeUrl } from '@/platform/runtimeUrl'
import { withinImageDecodeBudget } from '@/utils/imageThumb'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { confirmAction } from '@/composables/useConfirm'
import { characterArtApi } from '@/api/characterArtApi'
import { characterArtManifest, characterArtEntry } from '@/platform/characterArtState'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'

function useCharacterArtManager(initialId: () => string | undefined) {
  const store = useSceneStore()
  const selectedId = ref(''), previewUrl = ref(''), feedback = ref(''), error = ref('')
  const loading = ref(false), saving = ref(false), reading = ref(false), ready = ref(false)
  const file = shallowRef<File | null>(null)
  const fileReady = ref(false)
  const local = isLocalStudioHost()
  const profiles = computed(() => parseCharacterProfiles(store.characters))
  const current = computed(() => profiles.value.find(item => item.id === selectedId.value))
  const custom = computed(() => characterArtEntry(selectedId.value))
  const originalUrl = computed(() => {
    if (custom.value) return custom.value.portraitUrl
    if (isPopularPortraitPending(selectedId.value)) return popularPortraitFullSrc(selectedId.value)
    return current.value?.portrait?.image?.replace(/^\.\.\//, '/') || ''
  })
  const abort = new AbortController()
  let reader: FileReader | null = null
  let alive = true
  let readRevision = 0
  let saveAttempted = false
  const newSource = () => ({ session: imageMediaSession(), controller: new AbortController() })
  let source = newSource()
  type Source = typeof source
  let picker: { source: Source; id: string; revision: number } | undefined
  const ownsSource = (expected: Source) => alive && expected === source && !expected.controller.signal.aborted
    && expected.session === imageMediaSession()
  function syncSource() {
    if (source.session === imageMediaSession()) return
    source.controller.abort(); source = newSource()
    readRevision++; picker = undefined; reader?.abort()
    ready.value = false; fileReady.value = false; feedback.value = ''
    error.value = portraitManagerText('sourceChanged')
  }
  const stopRuntime = onRuntimeChange(syncSource)
  const stopResource = watch(runtimeResourceIdentity, syncSource, { flush: 'sync' })

  function discard() {
    readRevision++; picker = undefined
    reader?.abort(); reader = null
    if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
    previewUrl.value = ''; file.value = null; fileReady.value = false; saveAttempted = false
  }
  const releaseMaintenance = registerMaintenanceParticipant(() => {
    if (saving.value || file.value) throw new Error('UNSAVED_CHARACTER_ART')
  })
  onBeforeUnmount(() => { alive = false; stopRuntime(); stopResource(); source.controller.abort(); abort.abort(); discard(); releaseMaintenance() })
  async function canLeave() {
    const unapplied = fileReady.value && !saveAttempted
    return !saving.value && (!file.value || await confirmAction({
      title: unapplied ? portraitManagerText('discardTitle') : portraitManagerText('discardCandidate'),
      message: unapplied ? portraitManagerText('leaveUnsent')
        : portraitManagerText('leaveSubmitted'),
      confirmLabel: unapplied ? portraitManagerText('discard') : portraitManagerText('discardLeave'),
    }))
  }
  onBeforeRouteLeave(canLeave)

  async function selectCharacter(id: string) {
    if (saving.value || reading.value || id === selectedId.value || !profiles.value.some(item => item.id === id)) return
    const expected = source, previousId = selectedId.value, previousFile = file.value
    if (file.value && !await confirmAction({ title: portraitManagerText('switchTitle'),
      message: fileReady.value && !saveAttempted ? undefined : portraitManagerText('switchHint'),
      confirmLabel: portraitManagerText('switchCharacter'), signal: expected.controller.signal })) return
    if (!ownsSource(expected) || previousId !== selectedId.value || previousFile !== file.value || saving.value || reading.value) return
    discard(); selectedId.value = id; feedback.value = ''; error.value = ''
  }
  watch(initialId, id => { if (id) void selectCharacter(id) })

  async function load() {
    if (loading.value || saving.value) return
    const expected = source, signal = AbortSignal.any([abort.signal, expected.controller.signal])
    loading.value = true; error.value = ''
    try {
      if (!local) throw new Error(portraitManagerText('localOnly'))
      await Promise.all([
        store.loadCharacterShell(), characterArtApi.get({ signal }),
      ])
      if (!ownsSource(expected)) return
      ready.value = true
      if (file.value && !fileReady.value) error.value = portraitManagerText('rebind')
      if (!selectedId.value) selectedId.value = profiles.value.some(item => item.id === initialId())
        ? initialId()! : profiles.value[0]?.id || ''
    } catch (cause) { if (ownsSource(expected)) { ready.value = false; error.value = cause instanceof Error ? cause.message : portraitManagerText('readFailed') } }
    finally { loading.value = false }
  }
  onMounted(load)

  function beginPick() {
    if (!alive || !ready.value || saving.value || reading.value || !local || !selectedId.value || !ownsSource(source)) return false
    picker = { source, id: selectedId.value, revision: ++readRevision }
    return true
  }
  async function pick(candidate: File) {
    const selected = picker; picker = undefined
    const current = () => !!selected && ownsSource(selected.source) && selected.id === selectedId.value && selected.revision === readRevision
    if (!current() || saving.value || reading.value) return
    error.value = ''; feedback.value = ''; reading.value = true
    try {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(candidate.type)) throw new Error(portraitManagerText('formats'))
      if (candidate.size > 15 * 1024 * 1024) throw new Error(portraitManagerText('sizeLimit'))
      if (!await withinImageDecodeBudget(candidate)) throw new Error(portraitManagerText('invalidDimensions'))
      if (!current()) return
      discard()
      file.value = candidate; fileReady.value = true; previewUrl.value = URL.createObjectURL(candidate)
    } catch (cause) { if (current()) error.value = cause instanceof Error ? cause.message : portraitManagerText('imageFailed') }
    finally { reading.value = false }
  }
  function dataUrl(image: Blob, signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const selected = new FileReader(); reader = selected
      const cancel = () => selected.abort()
      function finish(error?: Error) {
        signal.removeEventListener('abort', cancel)
        selected.onload = selected.onerror = selected.onabort = null
        if (reader === selected) reader = null
        if (error) reject(error); else resolve(String(selected.result || ''))
      }
      selected.onload = () => finish()
      selected.onerror = () => finish(new Error(portraitManagerText('imageFailed')))
      selected.onabort = () => finish(new Error(portraitManagerText('readCancelled')))
      signal.addEventListener('abort', cancel, { once: true })
      try { selected.readAsDataURL(image) } catch { finish(new Error(portraitManagerText('imageFailed'))) }
    })
  }
  async function commit(reset = false) {
    if (!ready.value || saving.value || reading.value || !selectedId.value || (!reset && (!file.value || !fileReady.value))) return
    const id = selectedId.value, candidate = file.value, expected = source, baseVersion = characterArtManifest.value.version
    const ownsIntent = () => ownsSource(expected) && id === selectedId.value
    let posted = false
    saving.value = true
    try {
      if (reset && !await confirmAction({ title: portraitManagerText('confirmRestore', { value: current.value?.name || portraitManagerText('thisCharacter') }),
        message: portraitManagerText('restoreHint'), confirmLabel: portraitManagerText('restoreBuiltin'), signal: expected.controller.signal })) return
      if (!ownsIntent()) return
      error.value = ''; feedback.value = ''
      const payload = reset ? { id, baseVersion, reset: true as const } : { id, baseVersion, image: await dataUrl(candidate!, expected.controller.signal) }
      if (!ownsIntent()) return
      // Source retirement stops preparation, not an already accepted write.
      posted = true
      saveAttempted = true
      await characterArtApi.save(payload, { signal: abort.signal })
      if (!alive) return
      if (!ownsIntent()) { error.value = ''; feedback.value = portraitManagerText('savedElsewhere'); return }
      discard()
      feedback.value = reset ? portraitManagerText('restored') : portraitManagerText('replaced')
    } catch (cause) {
      if (!alive) return
      if (!ownsIntent()) {
        if (posted) error.value = portraitManagerText('unconfirmed')
        return
      }
      error.value = cause instanceof Error ? cause.message : portraitManagerText('saveFailed')
      // Re-read the authority after conflicts or a lost acknowledgement; keep the candidate.
      try { await characterArtApi.get({ signal: AbortSignal.any([abort.signal, expected.controller.signal]) }) }
      catch { ready.value = false }
    } finally { reader = null; saving.value = false }
  }
  return { selectedId, previewUrl, feedback, error, loading, saving, reading, ready, file, fileReady,
    profiles, current, custom, originalUrl, local, load, selectCharacter, beginPick, pick, discard, canLeave,
    save: () => commit(), reset: () => commit(true) }
}
</script>

<script setup lang="ts">
import { useMediaQuery } from '@vueuse/core'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import MeasuredVirtualRows from '@/components/ui/MeasuredVirtualRows.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import CharacterPortrait from '@/components/library/CharacterPortrait.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import { characterParticleTheme } from '@/utils/characterTheme'
const props = defineProps<{ initialCharacterId?: string }>()
const { selectedId, previewUrl, feedback, error, loading, saving, reading, ready, file, fileReady,
  profiles, current, custom, originalUrl, local, load, selectCharacter, beginPick, pick, discard, save, reset, canLeave } = useCharacterArtManager(() => props.initialCharacterId)
defineExpose({ canLeave })
const loadParticleField = () => import('@/components/visual/SemanticParticleField.vue')
const fileInput = ref<HTMLInputElement | null>(null), showParticles = ref(false)
const replacementHeading = ref<HTMLElement | null>(null)
const rosterQuery = ref('')
const draggingFile = ref(false)
let dragDepth = 0
const compactRoster = useMediaQuery('(max-width: 1080px)')
const particleTheme = computed(() => characterParticleTheme(selectedId.value))
const customTotal = computed(() => profiles.value.filter(item => Boolean(characterArtEntry(item.id))).length)
const currentSourceLabel = computed(() => current.value?.source ? franchiseLabel(franchiseKey(current.value.source)) || current.value.source : '')
const selectOptions = computed(() => profiles.value.map(item => ({
  value: item.id,
  label: `${item.name}${characterArtEntry(item.id) ? ` · ${portraitManagerText('custom')}` : ''}`,
})))
const filteredProfiles = computed(() => {
  const term = rosterQuery.value.trim().toLocaleLowerCase()
  if (!term) return profiles.value
  return profiles.value.filter(item => {
    const source = item.source ? franchiseLabel(franchiseKey(item.source)) : ''
    return [item.name, item.id, item.source || '', source].join(' ').toLocaleLowerCase().includes(term)
  })
})
function rosterThumb(item: CharacterProfile): string {
  const entry = characterArtEntry(item.id)
  if (entry?.thumbnailUrl) return resolveRuntimeUrl(entry.thumbnailUrl)
  if (entry?.portraitUrl) return resolveRuntimeUrl(entry.portraitUrl)
  if (isPopularPortraitPending(item.id)) return resolveRuntimeUrl(popularPortraitSrc(item.id))
  const localPath = item.portrait?.image?.replace(/^\.\.\//, '/') || ''
  return localPath ? resolveRuntimeUrl(localPath) : ''
}
function rosterSubtitle(item: CharacterProfile): string {
  if (!item.source) return item.id
  return franchiseLabel(franchiseKey(item.source)) || item.source
}
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}
function chooseFile() { if (fileInput.value && beginPick()) fileInput.value.click() }
function cancelReplacement(event: MouseEvent) {
  if (document.activeElement === event.currentTarget) replacementHeading.value?.focus({ preventScroll: true })
  discard()
}
async function onFile(event: Event) {
  const input = event.target as HTMLInputElement
  const candidate = input.files?.[0]; input.value = ''
  if (candidate) await pick(candidate)
}
function onDragEnter(event: DragEvent) {
  if (!event.dataTransfer?.types.includes('Files')) return
  dragDepth++
  draggingFile.value = true
}
function onDragOver(event: DragEvent) {
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
}
function onDragLeave() {
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) draggingFile.value = false
}
async function onDrop(event: DragEvent) {
  dragDepth = 0
  draggingFile.value = false
  const candidate = event.dataTransfer?.files?.[0]
  if (!candidate || !beginPick()) return
  await pick(candidate)
}
</script>

<style scoped>
.character-art-manager { display: grid; gap: var(--s-4); min-width: 0; }
.character-art-heading {
  display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: var(--s-3);
  padding-bottom: var(--s-3); border-bottom: 1px solid var(--border-soft);
}
.character-art-heading-copy { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--s-3); min-width: 0; }
.character-art-heading h2 { margin: 0; color: var(--text-primary); font-size: var(--fs-title-xs); }
.character-art-stats { display: flex; align-items: center; gap: var(--s-2); font-size: var(--fs-label-sm); color: var(--text-muted); font-variant-numeric: tabular-nums; }
.character-art-stats .is-custom { padding: 2px var(--s-2); border-radius: var(--r-pill); background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.character-art-head-actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
.character-art-note { color: var(--text-secondary); font-size: var(--fs-label-sm); line-height: 1.6; margin: 0; }
.character-art-error { color: var(--danger-text); margin: 0; }
.character-art-success { color: var(--success-text); margin: 0; }

/* 主工作区：左角色名册 + 右双栏等高对比舞台 */
.character-art-layout { display: grid; grid-template-columns: 272px minmax(0, 1fr); gap: var(--s-4); align-items: start; min-width: 0; }
.character-art-roster {
  display: flex; flex-direction: column; gap: var(--s-3); min-width: 0;
  height: clamp(460px, 64vh, 680px);
  padding: var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-lg); background: var(--bg-base);
}
.character-art-search { width: 100%; min-width: 0; flex: none; }
.character-art-roster-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; scrollbar-width: thin; overscroll-behavior: contain; --virtual-gap: var(--s-1); }
.character-art-roster-item {
  display: flex; align-items: center; gap: var(--s-3); width: 100%; min-width: 0; padding: var(--s-2);
  border: 1px solid transparent; border-radius: var(--r-md); background: transparent;
  color: var(--text-primary); text-align: left; cursor: pointer;
  transition: background-color var(--motion-hover) var(--ease-out), border-color var(--motion-hover) var(--ease-out);
}
.character-art-roster-item:hover:not(:disabled) { background: var(--bg-hover); }
.character-art-roster-item[aria-selected="true"] {
  background: color-mix(in srgb, var(--accent) 12%, var(--bg-elevated));
  border-color: color-mix(in srgb, var(--accent) 34%, var(--border-soft));
}
.character-art-roster-item:focus-visible { outline: none; box-shadow: var(--focus-shadow); }
.character-art-roster-thumb { width: 36px !important; height: 44px !important; border-radius: var(--r-sm) !important; flex: none; }
.character-art-roster-copy { display: grid; gap: 2px; flex: 1 1 auto; min-width: 0; }
.character-art-roster-copy strong { font-size: var(--fs-label); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.character-art-roster-copy small { font-size: var(--fs-label-xs); color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.character-art-roster-empty { margin: var(--s-5) var(--s-2); text-align: center; color: var(--text-muted); font-size: var(--fs-label-sm); }

.character-art-badge {
  display: inline-flex; align-items: center; flex: none; padding: 2px var(--s-2);
  border-radius: var(--r-pill); font-size: var(--fs-label-xs); font-weight: 600; line-height: 1.4;
}
.character-art-badge.is-builtin { background: var(--bg-elevated); color: var(--text-secondary); }
.character-art-badge.is-custom { background: var(--accent-soft); color: var(--accent); }
.character-art-badge.is-candidate { background: color-mix(in srgb, var(--accent) 18%, var(--bg-elevated)); color: var(--text-primary); }

.character-art-workspace { display: grid; gap: var(--s-3); min-width: 0; }
.character-art-subject {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-2) var(--s-4);
  padding: var(--s-2) var(--s-3); border-radius: var(--r-md); background: var(--bg-base); border: 1px solid var(--border-soft);
}
.character-art-subject-title { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); min-width: 0; }
.character-art-subject-title strong { font-size: var(--fs-body); color: var(--text-primary); }
.character-art-subject-source { color: var(--text-muted); font-size: var(--fs-label-sm); }
.character-art-meta { color: var(--text-secondary); font-size: var(--fs-label-xs); font-family: var(--font-mono); font-variant-numeric: tabular-nums; }

.character-art-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-4); align-items: stretch; }
.character-art-card {
  display: flex; flex-direction: column; gap: var(--s-3); min-width: 0;
  padding: var(--s-4); background: var(--bg-surface); border: 1px solid var(--border-soft); border-radius: var(--r-lg);
  transition: border-color var(--motion-hover) var(--ease-out), box-shadow var(--motion-hover) var(--ease-out);
}
.character-art-card.is-drop-active { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
.character-art-card-head { display: flex; align-items: center; justify-content: space-between; gap: var(--s-2); min-height: 32px; }
.character-art-card-head h3 { display: inline-flex; align-items: center; gap: var(--s-2); margin: 0; font-size: var(--fs-body-sm); color: var(--text-primary); }
.character-art-card-head h3:focus-visible { outline: none; box-shadow: var(--focus-shadow); border-radius: var(--r-sm); }
.character-art-card-tools { display: flex; align-items: center; gap: var(--s-1); }
.character-art-mode { display: inline-flex; align-items: center; gap: 2px; }

/* 等高立绘舞台 + 极淡透明棋盘格底纹，充分利用垂直空间并直观区分透明背景 */
.character-art-stage {
  position: relative; display: grid; place-items: center; flex: 1 1 auto;
  height: clamp(380px, 54vh, 580px); min-height: 360px; overflow: hidden;
  border-radius: var(--r-md); border: 1px solid var(--border-soft);
  background-color: var(--bg-base);
  background-image:
    linear-gradient(45deg, color-mix(in srgb, var(--text-primary) 3.5%, transparent) 25%, transparent 25%),
    linear-gradient(-45deg, color-mix(in srgb, var(--text-primary) 3.5%, transparent) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, color-mix(in srgb, var(--text-primary) 3.5%, transparent) 75%),
    linear-gradient(-45deg, transparent 75%, color-mix(in srgb, var(--text-primary) 3.5%, transparent) 75%);
  background-size: 20px 20px;
  background-position: 0 0, 0 10px, 10px -10px, -10px 0;
}
.character-art-stage.is-particles { background-image: none; background-color: var(--art-stage, var(--bg-deep)); }
.character-art-stage.is-empty-drop { background-image: none; padding: var(--s-4); }
.character-art-stage :deep(.character-art-image) { display: block; width: 100%; height: 100%; object-fit: contain; padding: var(--s-2); }

.character-art-dropzone {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: var(--s-3);
  width: 100%; height: 100%; padding: var(--s-5); text-align: center;
  border: 1.5px dashed var(--border-strong); border-radius: var(--r-md);
  background: color-mix(in srgb, var(--bg-surface) 45%, transparent);
  transition: border-color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out);
}
.character-art-card.is-drop-active .character-art-dropzone { border-color: var(--accent); background: var(--accent-soft); }
.character-art-drop-icon {
  display: grid; place-items: center; width: 48px; height: 48px; border-radius: var(--r-pill);
  border: 1px solid var(--border-soft); background: var(--bg-elevated); color: var(--accent);
}
.character-art-drop-icon .archive-icon { width: 22px; height: 22px; }
.character-art-dropzone strong { color: var(--text-primary); font-size: var(--fs-body); }
.character-art-spec-list { display: grid; gap: 2px; margin-top: var(--s-1); }
.character-art-spec-list .character-art-note { font-size: var(--fs-label-xs); color: var(--text-muted); }

.character-art-file-bar {
  display: flex; align-items: center; justify-content: space-between; gap: var(--s-3);
  padding: var(--s-2) var(--s-3); border-radius: var(--r-sm); background: var(--bg-base); border: 1px solid var(--border-soft);
}
.character-art-file-name { font-size: var(--fs-label-sm); color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }

.character-art-particles { width: 100%; height: 100%; min-width: 0; }
.character-art-particles :deep(.async-panel) { height: 100%; }
.character-art-particles :deep(.semantic-particle-field) { height: 100%; }

@media (max-width: 1080px) {
  .character-art-layout { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 720px) {
  .character-art-grid { grid-template-columns: minmax(0, 1fr); }
  .character-art-stage { height: 340px; min-height: 300px; }
}
</style>
