<script setup lang="ts">
import FirstRunPanel from '@/components/FirstRunPanel.vue'
import { uiNumber } from '@/i18n/uiNumbers'
import { resourceAssistantText } from '@/i18n/resourceAssistant'
import { readResourceAssistant, pickResourceArchive, installResourceArchive, cancelResourceInstall, finishResourceInstall,
  hasResourceAssistant, type OfflineInstallState } from '@/platform/desktop/resourceAssistant'
import { computed, ref, watch, onMounted, onUnmounted, shallowRef } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import BrandLogo from '@/components/BrandLogo.vue'
import StudioOrbitSpinner from '@/components/ui/StudioOrbitSpinner.vue'
import collectionArt from '@/assets/illustrations/atelier-collection-spot.webp'
import { formatSetupBytes } from '@/utils/localSetupPreparation'
import { createDeadlockFreeQueue, createLinearizer } from '@/utils/concurrencyContract'
import { suppressAccidentalStop } from '@/utils/drawingFeedback'

const REFRESH_TIMEOUT_MS = 8000

function useOfflineResourceAssistant() {
  const state = shallowRef<OfflineInstallState | null>(null)
  const error = ref(''), actionError = ref(''), submitting = ref(false), now = ref(Date.now())
  const stopRequested = ref(false), stopUnconfirmed = ref(false)
  const available = hasResourceAssistant()
  const refreshLinearizer = createLinearizer()
  const refreshQueue = createDeadlockFreeQueue()
  let disposed = false, polling = false, refreshAgain = false, poll: ReturnType<typeof setTimeout> | undefined
  let busyStartedAt = 0
  const busy = computed(() => submitting.value || !!state.value?.busy)
  const complete = computed(() => state.value?.stage === 'completed')
  const canInstall = computed(() => !!state.value?.preview && !busy.value && !complete.value && !state.value?.drainFailed)
  const stopping = computed(() => stopRequested.value || !!state.value?.busy && !!state.value.cancelRequested)
  const percent = computed(() => !stopping.value && state.value?.phase === 'extracting' && state.value.total > 0
    ? Math.min(100, Math.floor(state.value.done / state.value.total * 100)) : null)
  const elapsed = computed(() => {
    const seconds = Math.max(0, Math.floor((now.value - (state.value?.startedAt ?? now.value)) / 1000))
    return seconds < 60 ? resourceAssistantText('elapsedSeconds', { seconds }) : resourceAssistantText('elapsedMinutes', { value: Math.floor(seconds / 60), value2: seconds % 60 })
  })
  const heading = computed(() => {
    const value = state.value
    if (stopping.value) return resourceAssistantText('stoppingInstall')
    return ({ idle: resourceAssistantText('welcome'), checking: resourceAssistantText('checkingPackage'), ready: resourceAssistantText('packageReady'), preparing: resourceAssistantText('pausingStudio'),
      installing: resourceAssistantText('connectingAssets'), completed: resourceAssistantText('assetsConnected'), cancelled: resourceAssistantText('cancelled'), failed: resourceAssistantText('failed') })[value?.stage ?? 'idle']
  })
  const detail = computed(() => {
    const value = state.value
    if (stopping.value) return resourceAssistantText('stoppingDetail')
    if (value?.stage === 'installing' && value.phase === 'connecting') return resourceAssistantText('connectingDetail')
    if (value?.stage === 'installing') return value.phase === 'extracting'
      ? resourceAssistantText('extractingDetail') : resourceAssistantText('mergingDetail')
    if (value?.stage === 'preparing') return resourceAssistantText('preparingDetail')
    if (complete.value) return value?.result?.directoryRoot ? resourceAssistantText('folderConnected') : resourceAssistantText('installedDetail')
    if (value?.stage === 'ready' && value.preview?.recoveryRequired) return resourceAssistantText('resumeDetail')
    if (value?.stage === 'ready' && value.preview?.packageMode === 'delta') return resourceAssistantText('deltaDetail')
    if (value?.stage === 'ready') return value.preview?.sourceType === 'directory' ? resourceAssistantText('directoryDetail') : resourceAssistantText('archiveDetail')
    if (value?.stage === 'checking') return resourceAssistantText('checkingDetail')
    if (value?.stage === 'cancelled') return value.canResume ? resourceAssistantText('resumeCached') : resourceAssistantText('restartExtraction')
    return resourceAssistantText('chooseSourceHint')
  })
  const rawError = computed(() => actionError.value || error.value || state.value?.error || '')
  const issue = computed(() => {
    if (stopUnconfirmed.value) return resourceAssistantText('stopUnconfirmed')
    const raw = rawError.value
    if (!raw || state.value?.stage === 'cancelled' && !error.value) return ''
    if (/UNTRUSTED_RELEASE|approval|identity mismatch/i.test(raw)) return resourceAssistantText('untrustedPack')
    if (/space|ENOSPC|磁盘/i.test(raw)) return resourceAssistantText('diskSpace')
    if (/CATALOG_SNAPSHOT_STALE/.test(raw)) return resourceAssistantText('staleCatalog')
    if (/DIRECTORY_FULL_REQUIRED/.test(raw)) return resourceAssistantText('deltaDirectory')
    if (/BASELINE_REQUIRED|BASELINE_MISMATCH/.test(raw)) return resourceAssistantText('baseMismatch')
    if (/WINDOW_BUSY|OPEN_EDITOR|UNSAVED|COMPOSING|FLUSH/i.test(raw)) return resourceAssistantText('unfinishedWork')
    if (/hash mismatch|ZIP|inventory|Metadata|Unsafe|Linked/i.test(raw)) return resourceAssistantText('invalidArchive')
    if (/PENDING_TRANSACTION/i.test(raw)) return resourceAssistantText('pendingTransaction')
    if (/MAINTENANCE|HOST_IDENTITY|HOST_PROFILE/i.test(raw)) return resourceAssistantText('pauseUnconfirmed')
    return raw.length > 240 ? resourceAssistantText('showFailureDetails') : raw
  })
  async function refresh() {
    clearTimeout(poll)
    if (!available || disposed || document.hidden) return
    if (polling) { refreshAgain = true; return }
    polling = true
    const token = refreshLinearizer.begin()
    try {
      const next = await refreshQueue.enqueue(() => readResourceAssistant(), { timeoutMs: REFRESH_TIMEOUT_MS })
      if (!disposed && !document.hidden) {
        token.commit(() => {
          if (!state.value?.busy && next.busy) busyStartedAt = Date.now()
          if (!next.busy) busyStartedAt = 0
          state.value = next
          if (!next.busy || next.cancelRequested) { stopRequested.value = false; stopUnconfirmed.value = false }
          now.value = Date.now()
          error.value = ''
        })
      }
    }
    catch (cause) { if (!disposed) token.commit(() => { error.value = String(cause) }) }
    finally {
      polling = false
      if (!disposed && !document.hidden) {
        if (refreshAgain) poll = setTimeout(refresh, 0)
        else if (submitting.value || state.value?.busy || error.value) poll = setTimeout(refresh, error.value ? 2500 : 500)
      }
      refreshAgain = false
    }
  }
  async function act(action: () => Promise<void>) {
    if (submitting.value) return
    submitting.value = true; error.value = ''; actionError.value = ''; stopUnconfirmed.value = false
    try {
      const command = action()
      void refresh()
      await command
    } catch (cause) { if (!disposed) actionError.value = String(cause) }
    finally { submitting.value = false; await refresh() }
  }
  async function stopInstall(event?: MouseEvent) {
    if (!state.value?.busy || state.value.phase === 'choosing' || stopping.value) return
    if (event && busyStartedAt > 0 && suppressAccidentalStop(event.detail, Date.now() - busyStartedAt)) return
    stopRequested.value = true; stopUnconfirmed.value = false
    actionError.value = ''
    try { await cancelResourceInstall() }
    catch { if (!disposed) { stopRequested.value = false; stopUnconfirmed.value = true } }
    finally { await refresh() }
  }
  function syncVisibility() { if (document.hidden) clearTimeout(poll); else void refresh() }
  onMounted(() => {
    if (available) document.addEventListener('visibilitychange', syncVisibility)
    void refresh()
  })
  onUnmounted(() => {
    disposed = true
    refreshLinearizer.invalidate()
    clearTimeout(poll)
    document.removeEventListener('visibilitychange', syncVisibility)
  })
  return { state, error, rawError, available, busy, complete, canInstall, percent, elapsed, heading, detail, issue, refresh, stopping,
    pick: () => act(() => pickResourceArchive()), pickDirectory: () => act(() => pickResourceArchive(true)), install: () => act(installResourceArchive),
    cancel: stopInstall, finish: () => act(finishResourceInstall) }
}

const { state, rawError, available, busy, complete, canInstall, percent, elapsed, heading, detail, issue, refresh, pick, pickDirectory, install, cancel, finish, stopping } = useOfflineResourceAssistant()
const light = ref(window.matchMedia('(prefers-color-scheme: light)').matches)
watch(light, value => { document.documentElement.dataset.theme = value ? 'light' : 'dark'; document.documentElement.style.colorScheme = value ? 'light' : 'dark' }, { immediate: true })
const step = computed(() => complete.value ? 3 : state.value?.paused || ['preparing', 'installing'].includes(state.value?.stage ?? '') ? 2 : 1)
const steps = ['selectAssets', 'connectStudio', 'returnStudioStep'] as const
</script>

<template>
  <main class="installer">
    <header class="installer-topbar">
      <span class="installer-brand"><BrandLogo class="installer-brand-logo" /><i /><span>{{ resourceAssistantText('installer') }}</span></span>
      <button class="btn btn-ghost btn-sm" type="button" :aria-label="light ? resourceAssistantText('switchDark') : resourceAssistantText('switchLight')" @click="light = !light"><ArchiveIcon :name="light ? 'moon' : 'sun'" /><span>{{ light ? resourceAssistantText('dark') : resourceAssistantText('light') }}</span></button>
    </header>
    <div class="installer-layout">
      <aside class="installer-story">
        <img :src="collectionArt" alt="" class="installer-art" />
        <div class="installer-story-copy"><span class="installer-eyebrow">{{ resourceAssistantText('assetAlbum') }}</span><p class="installer-story-title">{{ resourceAssistantText('storyAndArt') }}</p><p>{{ resourceAssistantText('browseAssets') }}</p></div>
        <div class="installer-includes"><span><ArchiveIcon name="character" />{{ resourceAssistantText('characterImages') }}</span><span><ArchiveIcon name="image" />{{ resourceAssistantText('sceneCards') }}</span><span><ArchiveIcon name="book" />{{ resourceAssistantText('assetAlbum') }}</span></div>
      </aside>
      <section class="installer-content" aria-labelledby="install-title">
        <FirstRunPanel v-if="available && state && !state.paused && !state.busy" assistant />
        <ol class="installer-steps" :aria-label="resourceAssistantText('installationSteps')"><li v-for="(label, index) in steps" :key="label" :data-active="step === index + 1" :data-done="step > index + 1" :aria-current="step === index + 1 ? 'step' : undefined"><span><ArchiveIcon v-if="step > index + 1" name="success" /><template v-else>{{ index + 1 }}</template></span>{{ resourceAssistantText(label) }}</li></ol>
        <div class="installer-title"><span class="installer-eyebrow">{{ complete ? resourceAssistantText('setupComplete') : resourceAssistantText('offlineAssets') }}</span><h1 id="install-title">{{ heading }}</h1><p>{{ detail }}</p></div>
        <p v-if="!available" class="installer-notice" role="status">{{ resourceAssistantText('desktopOnly') }}</p>
        <button v-if="!state?.preview && !state?.busy" class="installer-picker" type="button" :disabled="busy || !available" @click="pick"><span class="installer-picker-icon"><ArchiveIcon name="folder" /></span><strong>{{ resourceAssistantText('selectZip') }}</strong><span>{{ resourceAssistantText('offlinePack') }}</span><span class="installer-picker-link">{{ resourceAssistantText('browseFiles') }} <ArchiveIcon name="send" /></span></button>
        <button v-if="!state?.paused && !state?.busy && !complete" class="btn btn-ghost installer-directory" type="button" :disabled="busy || !available" @click="state?.preview?.sourceType === 'directory' ? pick() : pickDirectory()"><ArchiveIcon name="folder" />{{ state?.preview?.sourceType === 'directory' ? resourceAssistantText('switchZip') : resourceAssistantText('useFolder') }}<ArchiveIcon name="send" /></button>
        <Transition name="installer-reveal" mode="out-in">
          <div v-if="state?.preview" :key="state.preview.releaseId" class="installer-package" :data-complete="complete">
            <div class="installer-package-heading"><span class="installer-package-icon"><ArchiveIcon :name="complete ? 'success' : 'folder'" /></span><div><span class="installer-tag">{{ state.preview.packageMode === 'delta' ? resourceAssistantText('deltaPack') : resourceAssistantText('fullPack') }}</span><strong>{{ state.preview.releaseId }}</strong></div><button v-if="!state.paused && !complete" class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="state.preview.sourceType === 'directory' ? pickDirectory() : pick()">{{ resourceAssistantText('change') }}</button></div>
            <p class="installer-filename">{{ state.fileName }}</p>
            <dl class="installer-metrics"><div><dt>{{ resourceAssistantText('resourceFiles') }}</dt><dd>{{ uiNumber(state.preview.files) }}<small> {{ resourceAssistantText('itemUnit') }}</small></dd></div><div><dt>{{ resourceAssistantText('unpackedSize') }}</dt><dd>{{ formatSetupBytes(state.preview.bytes) }}</dd></div><div><dt>{{ resourceAssistantText('usageMethod') }}</dt><dd>{{ state.preview.recoveryRequired ? resourceAssistantText('recoverImport') : state.preview.sourceType === 'directory' || state.result?.directoryRoot ? resourceAssistantText('directDirectory') : state.canResume ? resourceAssistantText('reuseExtracted') : resourceAssistantText('autoExtract') }}</dd></div></dl>
            <p v-if="state.preview.packageMode === 'delta'" class="installer-baseline">{{ resourceAssistantText('requiresBase', { baseReleaseId: state.preview.baseReleaseId ?? '' }) }}</p>
          </div>
        </Transition>
        <div v-if="state?.busy && state.phase !== 'choosing' && !stopping" class="installer-progress" :aria-busy="true">
          <div class="installer-progress-heading"><StudioOrbitSpinner /><strong>{{ state.phase === 'extracting' ? resourceAssistantText('extractAssets') : state.phase === 'connecting' ? resourceAssistantText('connectFolder') : state.stage === 'preparing' ? resourceAssistantText('saveWork') : state.stage === 'checking' ? resourceAssistantText('identifyManifest') : resourceAssistantText('attachAssets') }}</strong><span>{{ percent === null ? elapsed : `${percent}%` }}</span></div>
          <div class="installer-track" role="progressbar" :aria-label="resourceAssistantText('extractProgress')" :aria-valuenow="percent ?? undefined" :aria-valuemin="0" :aria-valuemax="100" :aria-valuetext="percent === null ? resourceAssistantText('processing') : `${percent}%`"><span v-if="percent !== null" :style="{ transform: `scaleX(${percent / 100})` }" /></div>
          <div v-if="percent !== null" class="installer-volume"><span>{{ formatSetupBytes(state.done) }} / {{ formatSetupBytes(state.total) }}</span><span>{{ resourceAssistantText('elapsed', { elapsed }) }}</span></div>
        </div>
        <div v-if="issue" class="installer-notice" role="alert"><ArchiveIcon name="warning" /><div><strong>{{ issue }}</strong><details v-if="rawError && rawError !== issue"><summary>{{ resourceAssistantText('details') }}</summary><p>{{ rawError }}</p></details><button v-if="!state" class="btn btn-ghost btn-sm" type="button" @click="refresh">{{ resourceAssistantText('recheck') }}</button></div></div>
        <p v-if="complete && state?.result?.catalog?.included" class="installer-success" role="status"><ArchiveIcon name="success" /><span v-if="state.result.catalog.preservedNewer">{{ resourceAssistantText('keptNewer') }}</span><span v-else>{{ resourceAssistantText('catalogSynced', { value: state.result.catalog.changed === undefined ? '' : resourceAssistantText('updatedCount', { changed: state.result.catalog.changed }) }) }}</span></p>
        <p v-if="state?.result?.directoryRoot || (state?.preview?.directoryRoot && !state.preview.recoveryRequired)" class="installer-source">{{ resourceAssistantText('assetLocation', { value: state.result?.directoryRoot || state.preview?.directoryRoot || '' }) }}</p>
        <details v-if="state?.preview" class="installer-location"><summary>{{ resourceAssistantText('sourceAndLocation') }}</summary><dl><dt>{{ resourceAssistantText('personalResources') }}</dt><dd>{{ state.preview.runtimeRoot }}</dd><dt>{{ resourceAssistantText('releaseSource') }}</dt><dd>{{ state.preview.trustedSource }}</dd></dl></details>
        <footer class="installer-footer">
          <p><ArchiveIcon name="lock" />{{ resourceAssistantText('preserveWorks') }}</p>
          <div class="installer-actions">
            <button v-if="state?.busy" v-show="state.phase !== 'choosing'" class="btn" :class="stopping ? 'btn-ghost' : 'btn-danger'" type="button" :aria-disabled="stopping || undefined" :aria-busy="stopping || undefined" @click="cancel">{{ stopping ? resourceAssistantText('stopping') : resourceAssistantText('stopInstall') }}</button>
            <template v-else><button v-if="state?.paused || complete" class="btn" :class="complete ? 'btn-primary' : 'btn-ghost'" type="button" :disabled="busy" @click="finish"><ArchiveIcon name="send" />{{ resourceAssistantText('returnStudio') }}</button><button v-if="state?.preview && !complete" class="btn btn-primary" type="button" :disabled="!canInstall" @click="install"><ArchiveIcon name="download" />{{ state.preview.recoveryRequired ? resourceAssistantText('continueImport') : state.preview.sourceType === 'directory' ? resourceAssistantText('useSelectedFolder') : state.canResume || state.paused ? resourceAssistantText('continueInstall') : resourceAssistantText('oneClickInstall') }}</button></template>
          </div>
          <span v-if="state?.paused" class="installer-restart-note">{{ resourceAssistantText('restartOnReturn') }}</span>
          <span v-else class="installer-restart-note">{{ resourceAssistantText('autoSave') }}</span>
        </footer>
      </section>
    </div>
  </main>
</template>

<style scoped>
.installer { min-height:100dvh; background:var(--bg-base); color:var(--text-primary); }
.installer-topbar { display:flex; align-items:center; justify-content:space-between; gap:var(--s-4); padding:var(--s-4) var(--s-6); border-bottom:1px solid var(--border-soft); background:var(--bg-surface); }
.installer-brand { display:flex; align-items:center; gap:var(--s-3); font-size:var(--fs-label); color:var(--text-secondary); }
.installer-brand-logo { display:block; width:116px; height:auto; }
.installer-brand i { height:16px; border-left:1px solid var(--border-strong); }
.installer-layout { display:grid; grid-template-columns:minmax(240px,.8fr) minmax(0,1.4fr); max-width:1200px; min-height:calc(100dvh - 73px); margin:auto; }
.installer-story { display:flex; flex-direction:column; padding:var(--s-6) var(--s-5) var(--s-5); border-right:1px solid var(--border-soft); }
.installer-art { width:100%; max-width:280px; aspect-ratio:1; object-fit:contain; align-self:center; }
.installer-story-copy { margin:var(--s-4) 0 var(--s-5); }
.installer-eyebrow { color:var(--text-secondary); font-size:var(--fs-label-xs); }
.installer-story p { color:var(--text-secondary); font-size:var(--fs-label); line-height:1.9; margin:0; }
.installer-story .installer-story-title { color:var(--text-primary); font-family:var(--font-serif); font-size:var(--fs-title); line-height:var(--lh-label); font-weight:600; margin:var(--s-3) 0; }
.installer-includes { display:flex; flex-wrap:wrap; gap:var(--s-3); margin-top:auto; color:var(--text-secondary); font-size:var(--fs-label-xs); }
.installer-includes span { display:flex; align-items:center; gap:var(--s-1); }
.installer-content { display:flex; flex-direction:column; padding:var(--s-6); min-width:0; }
.installer-steps { display:flex; justify-content:space-between; gap:var(--s-2); list-style:none; padding:0; margin:0 0 var(--s-6); }
.installer-steps li { display:flex; align-items:center; gap:var(--s-2); color:var(--text-secondary); font-size:var(--fs-label-xs); }
.installer-steps li > span { display:grid; place-items:center; width:24px; height:24px; border:1px solid var(--border-strong); border-radius:50%; font-variant-numeric:tabular-nums; }
.installer-steps li[data-active=true] { color:var(--text-primary); font-weight:600; }
.installer-steps li[data-active=true] > span { background:var(--accent); border-color:var(--accent); color:var(--text-inverse); }
.installer-steps li[data-done=true] > span { color:var(--success-text); }
.installer-title h1 { margin:var(--s-2) 0 var(--s-3); font-family:var(--font-serif); font-size:var(--fs-title); line-height:var(--lh-tight); }
.installer-title > p { margin:0 0 var(--s-6); color:var(--text-secondary); font-size:var(--fs-label); line-height:1.8; }
.installer-picker { display:flex; flex-direction:column; align-items:center; gap:var(--s-2); width:100%; min-height:240px; padding:var(--s-6); border:1px dashed var(--border-strong); border-radius:var(--r-lg); background:var(--bg-surface); color:var(--text-primary); cursor:pointer; transition:transform var(--motion-control) var(--ease-out); }
.installer-picker-icon,.installer-package-icon { display:grid; place-items:center; border:1px solid var(--border-soft); background:var(--bg-elevated); border-radius:var(--r-lg); }
.installer-picker-icon { width:56px; height:56px; font-size:var(--fs-glyph); margin-bottom:var(--s-2); color:var(--accent); }
.installer-picker > span:not(.installer-picker-icon) { color:var(--text-secondary); font-size:var(--fs-label); }
.installer-picker > .installer-picker-link { display:flex; align-items:center; gap:var(--s-2); margin-top:var(--s-4); color:var(--accent); }
.installer-directory { align-self:center; margin-top:var(--s-3); }
.installer-source { font-size:var(--fs-label-xs); color:var(--text-secondary); overflow-wrap:anywhere; line-height:1.8; }
.installer-package { padding:var(--s-5); border:1px solid var(--border-strong); border-radius:var(--r-lg); background:var(--bg-surface); box-shadow:var(--shadow-sm); }
.installer-package-heading { display:flex; align-items:center; gap:var(--s-3); min-width:0; }
.installer-package-icon { width:44px; height:44px; flex:none; font-size:var(--fs-title); color:var(--accent); }
.installer-package-heading > div { display:grid; gap:var(--s-1); flex:1; min-width:0; }
.installer-package-heading strong { overflow-wrap:anywhere; font-size:var(--fs-label); }
.installer-tag { color:var(--text-secondary); font-size:var(--fs-label-xs); }
.installer-filename { overflow-wrap:anywhere; color:var(--text-secondary); font-size:var(--fs-label-xs); margin:var(--s-3) 0 var(--s-4); }
.installer-metrics { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,7rem),1fr)); gap:var(--s-3); margin:0; padding-top:var(--s-4); border-top:1px solid var(--border-soft); }
.installer-metrics dt { color:var(--text-secondary); font-size:var(--fs-label-xs); margin-bottom:var(--s-1); }
.installer-metrics dd { margin:0; font-size:var(--fs-label); font-weight:600; font-variant-numeric:tabular-nums; }
.installer-metrics small { font-weight:400; color:var(--text-secondary); }
.installer-baseline { color:var(--text-secondary); font-size:var(--fs-label-xs); overflow-wrap:anywhere; }
.installer-progress { margin-top:var(--s-5); }
.installer-progress-heading { display:flex; align-items:center; gap:var(--s-2); font-size:var(--fs-label); }
.installer-progress-heading strong { flex:1; font-weight:500; }
.installer-progress-heading > span { min-width:4ch; text-align:end; font-variant-numeric:tabular-nums; color:var(--text-secondary); }
.installer-track { height:6px; margin:var(--s-3) 0; background:var(--bg-elevated); border-radius:var(--r-pill); overflow:hidden; }
.installer-track > span { display:block; height:100%; width:100%; background:var(--accent); transform-origin:left; transition:transform var(--motion-control) var(--ease-out); }
.installer-volume { display:flex; justify-content:space-between; gap:var(--s-2); font-size:var(--fs-label-xs); color:var(--text-secondary); font-variant-numeric:tabular-nums; }
.installer-notice { display:flex; align-items:flex-start; gap:var(--s-2); padding:var(--s-3); margin-top:var(--s-4); border:1px solid var(--border-strong); border-radius:var(--r-md); color:var(--warning-text); font-size:var(--fs-label); line-height:1.7; overflow-wrap:anywhere; }
.installer-notice > .archive-icon { margin-top:4px; }
.installer-notice strong { font-weight:500; }
.installer-notice details { margin-top:var(--s-2); color:var(--text-secondary); }
.installer-notice details p { max-height:180px; overflow:auto; font-size:var(--fs-label-xs); white-space:pre-wrap; }
.installer-success { display:flex; align-items:center; gap:var(--s-2); color:var(--success-text); font-size:var(--fs-label); line-height:1.8; }
.installer-package[data-complete=true] .installer-package-icon { color:var(--success-text); }
.installer-location { margin:var(--s-4) 0 var(--s-6); font-size:var(--fs-label-xs); color:var(--text-secondary); }
.installer-location summary { cursor:pointer; padding-block:var(--s-2); }
.installer-location dl { padding:var(--s-3); background:var(--bg-surface); border-radius:var(--r-md); margin:var(--s-1) 0; }
.installer-location dd { margin:var(--s-1) 0 var(--s-3); overflow-wrap:anywhere; color:var(--text-primary); }
.installer-footer { margin-top:auto; padding-top:var(--s-6); }
.installer-footer > p { display:flex; align-items:center; gap:var(--s-2); margin:0 0 var(--s-4); color:var(--text-secondary); font-size:var(--fs-label-xs); }
.installer-actions { display:flex; justify-content:flex-end; flex-wrap:wrap; gap:var(--s-3); }
.installer-actions .btn { min-height:44px; padding-inline:var(--s-5); }
.installer-restart-note { display:block; margin-top:var(--s-3); color:var(--text-secondary); font-size:var(--fs-label-xs); text-align:end; line-height:1.7; }
.installer button:disabled { color:var(--text-disabled); opacity:1; cursor:not-allowed; }
.installer :is(button, summary):focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.installer-reveal-enter-active,.installer-reveal-leave-active { transition:transform var(--motion-control) var(--ease-out),opacity var(--motion-control) var(--ease-out); }
.installer-reveal-enter-from { transform:translateY(8px); opacity:0; }
.installer-reveal-leave-to { transform:translateY(-4px); opacity:0; }
@media (hover:hover) and (pointer:fine) { .installer-picker:not(:disabled):hover { transform:translateY(-2px); border-color:var(--accent); } }
@media (max-width:760px) { .installer-layout { grid-template-columns:1fr; } .installer-story { display:none; } .installer-content { min-height:calc(100dvh - 73px); padding:var(--s-6); } }
:root:is([data-motion=reduce],[data-motion=reduced]) .installer :is(*, *::before, *::after) { transition:none; }
@media (prefers-reduced-motion:reduce) { :root:not([data-motion=full]) .installer :is(*, *::before, *::after) { transition:none; } }
@media (forced-colors:active) { .installer-track { border:1px solid CanvasText; } .installer-track > span,.installer-steps li[data-active=true] > span { background:Highlight; color:HighlightText; } .installer :is(button, summary):focus-visible { outline:2px solid Highlight; outline-offset:2px; } }
</style>
