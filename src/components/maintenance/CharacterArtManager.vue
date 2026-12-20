<template>
  <section class="character-art-manager" aria-labelledby="character-art-title">
    <header class="character-art-heading">
      <h2 id="character-art-title">{{ portraitManagerText('title') }}</h2>
      <button class="btn btn-ghost" type="button" :disabled="loading || saving" @click="load">{{ portraitManagerText('reload') }}</button>
    </header>
    <p v-if="loading" class="character-art-note" role="status">{{ portraitManagerText('loading') }}</p>
    <p v-if="error" class="character-art-error" role="alert">{{ error }}</p>
    <p v-if="feedback" class="character-art-success" role="status">{{ feedback }}</p>
    <template v-if="profiles.length">
      <StudioSelect :model-value="selectedId" :label="portraitManagerText('select')" :options="profiles.map(item => ({ value: item.id, label: item.name }))" :disabled="saving || reading" @update:model-value="value => selectCharacter(String(value))" />
      <div v-content-motion:fade="selectedId" class="character-art-grid">
        <section class="character-art-card">
          <h3>{{ portraitManagerText('current') }}<span>{{ custom ? portraitManagerText('custom') : portraitManagerText('builtin') }}</span></h3>
          <RuntimeImage v-if="originalUrl" :src="originalUrl" v-slot="{ image, failed }"><img v-if="image.src && !failed" v-bind="image" class="character-art-image" :alt="portraitManagerText('portrait', { value: current?.name || '' })" /><ArchiveStatePanel v-else compact :kind="failed ? 'error' : 'loading'" :title="failed ? portraitManagerText('unavailable') : portraitManagerText('loadingCurrent')" :message="failed ? portraitManagerText('retryHint') : ''" /></RuntimeImage>
          <ArchiveStatePanel v-else compact kind="empty" :title="portraitManagerText('empty')" />
          <p class="character-art-note" v-if="custom">{{ custom.width }} × {{ custom.height }} · {{ custom.hasTransparency ? portraitManagerText('transparent') : portraitManagerText('opaque') }}</p>
          <button class="btn btn-ghost" type="button" @click="showParticles = !showParticles">{{ showParticles ? portraitManagerText('collapse') : portraitManagerText('previewCurrent') }}</button>
        </section>
        <section class="character-art-card">
          <h3 ref="replacementHeading" tabindex="-1">{{ portraitManagerText('replacement') }}<span v-if="file">{{ fileReady ? portraitManagerText('candidate') : portraitManagerText('checkOrigin') }}</span></h3>
          <RuntimeImage v-if="previewUrl" :src="previewUrl" v-slot="{ image, failed }"><img v-if="image.src && !failed" v-bind="image" class="character-art-image" :alt="portraitManagerText('newPortrait')" /><ArchiveStatePanel v-else compact :kind="failed ? 'error' : 'loading'" :title="failed ? portraitManagerText('previewFailed') : portraitManagerText('loadingPreview')" :message="failed ? portraitManagerText('reselect') : ''" /></RuntimeImage>
          <ArchiveStatePanel v-else compact kind="empty" :title="portraitManagerText('noImage')" />
          <p class="character-art-note">{{ portraitManagerText('limits') }}</p>
          <p class="character-art-note">{{ portraitManagerText('transparentHint') }}</p>
          <input ref="fileInput" hidden type="file" accept="image/png,image/jpeg,image/webp" @change="onFile" />
          <div class="character-art-actions">
            <button class="btn btn-ghost" type="button" :disabled="!ready || saving || reading || !local" @click="chooseFile"><ArchiveIcon name="image" />{{ reading ? portraitManagerText('checking') : portraitManagerText('choose') }}</button>
            <button v-if="file" class="btn btn-ghost" type="button" :disabled="saving" @click="cancelReplacement">{{ portraitManagerText('cancel') }}</button>
          </div>
        </section>
      </div>
      <div v-if="showParticles" v-content-motion:fade="showParticles" class="character-art-particles">
        <AsyncPanel :loader="loadParticleField" :label="portraitManagerText('particles')" v-slot="{ component }"><component :is="component" :shape="particleTheme.shape" :portrait-id="selectedId" :label="portraitManagerText('savedParticles', { value: current?.name || '' })" density="ambient" /></AsyncPanel>
      </div>
      <footer class="character-art-actions">
        <button class="btn btn-primary" type="button" :disabled="!fileReady || !ready || saving || reading" @click="save">{{ saving ? portraitManagerText('syncing') : portraitManagerText('apply') }}</button>
        <button class="btn btn-ghost" type="button" :disabled="!custom || !ready || saving || reading" @click="reset">{{ portraitManagerText('restore') }}</button>
      </footer>
    </template>
  </section>
</template>

<script lang="ts">
import { portraitManagerText } from '@/i18n/portraitManager'

import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { useSceneStore } from '@/stores/sceneStore'
import { parseCharacterProfiles } from '@/utils/characterProfiles'
import { isPopularPortraitPending, popularPortraitFullSrc } from '@/utils/popularPortraitSource'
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
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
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
const particleTheme = computed(() => characterParticleTheme(selectedId.value))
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
</script>

<style scoped>
.character-art-manager { display: grid; gap: var(--s-4); min-width: 0; }
.character-art-heading { display: flex; justify-content: space-between; gap: var(--s-3); flex-wrap: wrap; align-items: center; }
.character-art-heading h2, .character-art-card h3 { margin: 0; color: var(--text-primary); }
.character-art-card h3:focus-visible { outline:none; box-shadow:var(--focus-shadow); border-radius:var(--r-sm); }
.character-art-note { color: var(--text-secondary); line-height: 1.7; margin: 0; }
.character-art-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr)); gap: var(--s-4); }
.character-art-card { display: flex; flex-direction: column; gap: var(--s-3); min-width: 0; padding: var(--s-4); background: var(--bg-surface); border: 1px solid var(--border-soft); border-radius: var(--r-md); }
.character-art-card h3 span { color: var(--text-secondary); font-size: var(--fs-label); font-weight: 400; }
.character-art-card :deep(.character-art-image) { display: block; width: 100%; height: 320px; object-fit: contain; background: var(--bg-base); border-radius: var(--r-md); }
.character-art-actions { display: flex; flex-wrap: wrap; gap: var(--s-2); }
.character-art-error { color: var(--danger-text); margin: 0; }
.character-art-success { color: var(--success-text); margin: 0; }
.character-art-particles { height: 360px; min-width: 0; }
.character-art-particles :deep(.async-panel) { height: 100%; }
.character-art-particles :deep(.semantic-particle-field) { height: 100%; }
</style>
