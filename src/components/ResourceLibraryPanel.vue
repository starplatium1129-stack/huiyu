<template>
  <section id="control-library" ref="libraryRegion" class="resource-library tw:p-s-5 tw:rounded-xl tw:text-primary tw:min-w-0" aria-labelledby="resource-library-title" tabindex="-1" :aria-busy="loading">
    <header class="resource-heading tw:flex tw:items-center tw:justify-between tw:gap-s-3">
      <div><span class="resource-eyebrow">{{ resourceLibraryText('resourceManagement') }}</span><h2 id="resource-library-title">{{ resourceLibraryText('resourceLibrary') }}</h2></div>
      <button v-if="isLocal" class="btn btn-ghost btn-sm" type="button" :disabled="loading || submitting" :aria-busy="loading" @click="recheck"><ArchiveIcon name="refresh" />{{ loading ? resourceLibraryText('checking') : resourceLibraryText('recheck') }}</button>
    </header>
    <p v-if="!isLocal" role="status">{{ resourceLibraryText('localOnly') }}</p>
    <template v-else>
      <section class="media-packs-section" :aria-label="resourceLibraryText('onlinePackManagement')">
        <div class="media-packs-toolbar">
          <div>
            <h3>{{ resourceLibraryText('onlineImagePacks') }}</h3>
            <p class="media-packs-lead">{{ resourceLibraryText('packIntro') }}</p>
          </div>
          <div class="media-packs-toolbar-actions">
            <button v-if="hasMissingMediaPack" class="btn btn-primary btn-sm" type="button" :disabled="!mediaPacks.canInstall.value" @click="mediaPacks.installPreset('missing')">
              <ArchiveIcon name="download" />{{ resourceLibraryText('installMissing') }}
            </button>
            <button class="btn btn-ghost btn-sm" type="button" :disabled="mediaPacks.loading.value || mediaPacks.submitting.value" @click="mediaPacks.refresh(true)">
              <ArchiveIcon name="refresh" />{{ mediaPacks.loading.value ? resourceLibraryText('checking') : resourceLibraryText('checkUpdates') }}
            </button>
            <button class="btn btn-ghost btn-sm" type="button" @click="mediaPacks.openOnboarding()">
              <ArchiveIcon name="info" />{{ resourceLibraryText('downloadGuide') }}
            </button>
          </div>
        </div>

        <div v-if="mediaPacks.task.value && mediaPacks.task.value.state !== 'completed'" class="media-task-banner" :data-state="mediaPacks.task.value.state">
          <div class="media-task-row">
            <div role="status" aria-live="polite" aria-atomic="true">
              <strong>{{ mediaPacks.task.value.message }}</strong>
              <span v-if="mediaPacks.task.value.mirrorLabel"> · {{ mediaPacks.task.value.mirrorLabel }}</span>
            </div>
            <span v-if="mediaProgressPct !== undefined && downloadActive" class="media-task-pct">{{ mediaProgressPct }}%</span>
          </div>
          <progress
            v-if="downloadActive"
            class="media-panel-progress"
            max="100"
            :value="mediaProgressPct"
            :aria-label="resourceLibraryText('packProgress')"
          />
          <div v-if="downloadActive" class="media-task-meta">
            <span v-if="mediaPacks.task.value.phase === 'extracting' && mediaPacks.task.value.filesTotal > 0">
              {{ resourceLibraryText('extractingFiles', { filesDone: mediaPacks.task.value.filesDone, filesTotal: mediaPacks.task.value.filesTotal }) }}
            </span>
            <span v-else-if="mediaPacks.task.value.total > 0">
              {{ formatPackBytes(mediaPacks.task.value.bytes) }} / {{ formatPackBytes(mediaPacks.task.value.total) }}
            </span>
            <span v-if="mediaPacks.task.value.speedBps > 0">{{ formatPackSpeed(mediaPacks.task.value.speedBps) }}</span>
            <button :key="mediaPacks.task.value.id" class="btn btn-ghost btn-sm" type="button" :disabled="mediaPacks.pauseAction.value.disabled" @click="mediaPacks.cancel()">
              <ArchiveIcon name="stop" />{{ mediaPacks.pauseAction.value.label }}
            </button>
          </div>
          <p v-if="mediaPacks.task.value.error" class="resource-task-error" role="alert">{{ mediaPacks.task.value.error }}</p>
        </div>
        <p v-else-if="mediaPacks.completedDownload.value" class="media-task-ok" role="status">
          <ArchiveIcon name="success" />{{ resourceLibraryText('downloadedItem', { completedDownload: mediaPacks.completedDownload.value }) }}
        </p>
        <p v-if="mediaPacks.error.value" class="resource-notice" role="alert">{{ mediaPacks.error.value }}</p>

        <div class="media-pack-cards">
          <article v-for="pack in mediaPacks.status.value?.packs ?? []" :key="pack.id" class="media-pack-card">
            <div class="media-pack-card-head">
              <div class="media-pack-title">
                <ArchiveIcon :name="pack.id === 'portraits' ? 'character' : 'image'" />
                <strong>{{ pack.label }}</strong>
              </div>
              <span class="media-pack-state" :data-installed="pack.installed ? '1' : '0'">
                {{ packSourceLabel(pack) }}
              </span>
            </div>
            <p class="media-pack-desc">{{ pack.description }}</p>
            <div class="media-pack-stats">
              <span v-if="pack.installed && pack.installedBytes > 0">{{ resourceLibraryText('diskUsed', { value: formatPackBytes(pack.installedBytes) }) }}</span>
              <span v-else-if="pack.remote.bytes > 0">{{ resourceLibraryText('packSize', { value: formatPackBytes(pack.remote.downloadBytes || pack.remote.bytes) }) }}</span>
              <span v-if="pack.remote.updateAvailable && pack.remote.isDeltaUpdate && (pack.remote.downloadBytes || 0) > 0">
                {{ resourceLibraryText('deltaSize', { value: formatPackBytes(pack.remote.downloadBytes!) }) }}
              </span>
              <span v-if="pack.partialBytes > 0 && !pack.installed">{{ resourceLibraryText('cachedBytes', { value: formatPackBytes(pack.partialBytes) }) }}</span>
              <span v-else-if="pack.installedVersion && !['bundled', 'local', 'offline'].includes(pack.installedVersion)">{{ resourceLibraryText('installedVersion', { installedVersion: pack.installedVersion }) }}</span>
            </div>
            <div class="media-pack-actions">
              <button
                v-if="!pack.installed || pack.remote.updateAvailable"
                class="btn btn-sm"
                :class="pack.installed ? 'btn-ghost' : 'btn-primary'"
                type="button"
                :disabled="!mediaPacks.canInstall.value"
                @click="mediaPacks.startInstall([pack.id])"
              >
                <ArchiveIcon name="download" />
                {{ pack.remote.updateAvailable ? (pack.remote.isDeltaUpdate ? resourceLibraryText('deltaUpdate') : resourceLibraryText('updatePack')) : pack.partialBytes > 0 ? resourceLibraryText('resumeDownload') : resourceLibraryText('downloadOnline') }}
              </button>
              <button
                v-else-if="pack.source === 'downloaded'"
                class="btn btn-ghost btn-sm"
                type="button"
                :disabled="!mediaPacks.canInstall.value"
                @click="mediaPacks.startInstall([pack.id])"
              >
                <ArchiveIcon name="refresh" />{{ resourceLibraryText('redownloadVerify') }}
              </button>
              <button
                v-if="pack.canUninstall"
                class="btn btn-ghost btn-sm"
                type="button"
                :disabled="!mediaPacks.canUninstall(pack.id)"
                @click="mediaPacks.uninstall(pack.id)"
              >
                <ArchiveIcon name="trash" />{{ resourceLibraryText('uninstallFreeSpace') }}
              </button>
            </div>
          </article>
        </div>

        <label class="media-auto-update">
          <input
            type="checkbox"
            :checked="mediaPacks.status.value?.settings?.autoUpdate === true"
            :disabled="!canToggleAutoUpdate"
            @change="onToggleAutoUpdate"
          />
          <span class="media-auto-update-copy">
            <strong>{{ resourceLibraryText('autoUpdateLabel') }}</strong>
            <span>{{ resourceLibraryText('autoUpdateHint') }}</span>
          </span>
        </label>

        <DownloadSourceSelector
          :mode="controlStatus.downloadSourceMode.value"
          :saving="controlStatus.savingDownloadSource.value"
          :disabled="!controlStatus.canSaveDownloadSource.value"
          :issue="controlStatus.downloadSourceIssue.value"
          @select="controlActions.saveDownloadSource"
        />

        <details class="media-mirror-details">
          <summary><ArchiveIcon name="gear" />{{ resourceLibraryText('mirrorSettings') }}</summary>
          <div class="media-mirror-form">
            <label for="media-mirror-input">{{ resourceLibraryText('mirrorPrefix') }}</label>
            <div class="media-mirror-row">
              <input
                id="media-mirror-input"
                v-model="mirrorDraft"
                @input="editMirror"
                type="url"
                class="studio-input"
                :placeholder="resourceLibraryText('mirrorExample')"
              />
              <button class="btn btn-ghost btn-sm" type="button" :disabled="!canSaveMirror" :aria-busy="savingMirror" @click="applyMirrorSettings">
                {{ savingMirror ? mediaPacks.loading.value ? resourceLibraryText('checking') : resourceLibraryText('saving') : resourceLibraryText('saveAndCheck') }}
              </button>
            </div>
            <p v-if="mirrorIssue" class="resource-notice" role="alert">{{ mirrorIssue }}</p>
            <p v-else-if="mirrorNotice" class="media-mirror-note" role="status">{{ mirrorNotice }}</p>
            <p v-if="mediaPacks.status.value?.remoteError" class="media-mirror-note" role="status">
              {{ resourceLibraryText('indexCheck', { remoteError: mediaPacks.status.value.remoteError }) }}
            </p>
          </div>
        </details>
      </section>

      <ResourceInstallEntry v-if="desktop" />
      <div class="resource-version"><span class="resource-label">{{ resourceLibraryText('currentResources') }}</span><strong>{{ !status ? resourceLibraryText('statusPending') : status.mounted ? status.directoryRoot ? resourceLibraryText('directoryLinked') : resourceLibraryText('installedAssets') : resourceLibraryText('bundledAssets') }}</strong>
        <StudioTooltip v-if="status?.mounted && status.current" :content="status.current.identity">
          <code tabindex="0">{{ status.current.releaseId }} · {{ status.current.identity.slice(0, 12) }}</code>
        </StudioTooltip>
        <code v-if="status?.directoryRoot">{{ status.directoryRoot }}</code>
      </div>
      <p v-if="!status && loading && !error" role="status">{{ resourceLibraryText('loadingLibrary') }}</p>
      <p v-if="error" class="resource-notice" role="alert">{{ error }}</p>
      <p v-if="status?.issue" class="resource-notice" role="alert">{{ status.issue.message }}</p>
      <p v-if="!desktop && status && !status.configured" class="resource-description">{{ resourceLibraryText('openDesktopForZip') }}</p>
      <p v-else-if="!desktop && status && !status.managementEnabled" class="resource-description">{{ resourceLibraryText('localManagementRequired') }}</p>
      <div v-if="!desktop && status?.releases.length && !status.directoryRoot" class="resource-selection tw:grid tw:gap-s-2">
        <label for="resource-release">{{ resourceLibraryText('chooseRelease') }}</label>
        <StudioSelect id="resource-release" :model-value="selectedId" :disabled="busy || loading" @update:model-value="selectRelease"
          :options="status?.releases.map(release => ({ value: release.id, label: `${release.label} · ${release.kind === 'delta' ? resourceLibraryText('deltaUpdate') : resourceLibraryText('fullResources')}` }))" />
        <p v-if="selected" class="resource-description">{{ selected.source === 'offline' ? resourceLibraryText('offlineReleaseHint') : selected.downloaded ? resourceLibraryText('cachedReleaseHint') : resourceLibraryText('onlineReleaseHint') }}</p>
        <p v-else class="resource-description" role="status">{{ resourceLibraryText('reselectVersion') }}</p>
      </div>
      <div v-if="status?.task" class="resource-task" :data-state="status.task.state" :aria-busy="status.busy">
        <span class="resource-label">{{ status.busy ? resourceLibraryText('currentTask') : resourceLibraryText('lastTask') }}</span>
        <SetupTransferProgress v-if="status.busy" :title="taskMessage" :phase="status.task.phase"
          :received="status.task.bytes" :total="status.task.total" :message="taskDetail" scope="file" />
        <template v-else>
          <strong role="status" aria-live="polite">{{ taskMessage }}</strong>
          <p v-if="taskDetail" class="resource-description">{{ taskDetail }}</p>
        </template>
        <p v-if="status.task.error" class="resource-task-error" role="alert">{{ status.task.error.message }}</p>
      </div>
      <div v-if="!desktop && !status?.directoryRoot" class="resource-actions">
        <!-- 按下到松开之间，轮询可能替换所选版本、待恢复任务或当前版本。 -->
        <div class="resource-primary-actions">
          <button v-if="selected?.source === 'http'" :key="'download:' + selected.id"
            class="btn" :class="selected.downloaded || status?.recoveryRequired ? 'btn-ghost' : 'btn-primary'" type="button" :disabled="!canDownload" @click="run('download')"><ArchiveIcon name="download" />{{ resourceLibraryText('downloadResources') }}</button>
          <button v-if="selected" :key="'import:' + selected.id"
            class="btn" :class="canImport && !status?.recoveryRequired ? 'btn-primary' : 'btn-ghost'" type="button" :disabled="!canImport" @click="run('import')"><ArchiveIcon name="image" />{{ resourceLibraryText('installRelease') }}</button>
          <button v-if="status?.recoveryRequired" :key="'recover:' + status.task?.id"
            class="btn btn-primary" type="button" :disabled="!enabled" @click="run('recover')">{{ resourceLibraryText('resumeRecovery') }}</button>
          <button v-if="status?.busy" :key="status.task?.id" class="btn btn-ghost" type="button" :disabled="!canCancel" @click="cancel">{{ status.task?.state === 'cancelling' ? resourceLibraryText('cancelling') : resourceLibraryText('cancelOperation') }}</button>
        </div>
        <button v-if="status?.canRollback" :key="'rollback:' + (status.current?.identity ?? status.task?.id)"
          class="btn btn-ghost btn-sm" type="button" :disabled="!enabled" @click="run('rollback')">{{ resourceLibraryText('rollBack') }}</button>
      </div>
      <p class="resource-footnote tw:mb-0">{{ resourceLibraryText('recoveryFootnote') }}</p>
    </template>
  </section>
</template>

<script setup lang="ts">
import { resourceLibraryText } from '@/i18n/resourceLibrary'
import { ApiClientError } from '../api/client'
import { isLocalStudioHost } from '../platform/desktop/hostApi'
import type { ResourceAction, ResourceStatus } from '../../types/resources'
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import ArchiveIcon from './visual/ArchiveIcon.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import SetupTransferProgress from '@/components/control/SetupTransferProgress.vue'
import ResourceInstallEntry from '@/components/control/ResourceInstallEntry.vue'
import DownloadSourceSelector from '@/components/control/DownloadSourceSelector.vue'
import { useControlContext } from '@/composables/control/useControlContext'
import { hasResourceAssistant } from '@/platform/desktop/resourceAssistant'
import { formatPackBytes, formatPackSpeed, useMediaPacks } from '@/composables/useMediaPacks'
import { type MediaPackItem, resourceApi } from '@/api/resourceApi'

// Keep server messages literal; render this window's own notices in the active UI language.
function useDisplayNotice() {
  const source = shallowRef<string | (() => string)>('')
  const message = computed(() => typeof source.value === 'string' ? source.value : source.value())
  return { source, message }
}
function useResourceLibrary(active: () => boolean) {
  const isLocal = isLocalStudioHost()
  const status = ref<ResourceStatus | null>(null)
  const { source: issue, message: error } = useDisplayNotice()
  const loading = ref(false)
  const submitting = ref(false)
  const selectedId = ref('')
  let selectionPinned = false
  function selectRelease(id: string | number) {
    selectedId.value = String(id)
    selectionPinned = true
  }
  let generation = 0
  let poll: ReturnType<typeof setTimeout> | undefined
  let request: AbortController | null = null
  let command: AbortController | null = null
  let stopped = false
  let rejectedStart = ''
  // A status read may still describe the previous job. Keep an uncertain
  // submission blocked until a matching task appears or the user rechecks.
  const pendingStart = ref<{ action: ResourceAction; releaseId: string; previousId?: string; id?: string } | null>(null)
  const pendingNotice = () => resourceLibraryText('operationUnconfirmed')
  function checkStart(task: ResourceStatus['task'], fresh: boolean) {
    const expected = pendingStart.value
    if (!expected) return ''
    const matches = task && task.id !== expected.previousId && task.action === expected.action
      && (!expected.id || task.id === expected.id)
      && (!['download', 'import'].includes(expected.action) || task.releaseId === expected.releaseId)
    if (!fresh && !matches) return pendingNotice
    pendingStart.value = null
    return ''
  }
  let unconfirmedCancel = ''
  const cancelNotice = () => resourceLibraryText('cancelUnconfirmed')
  function cancellationNotice(task: ResourceStatus['task']) {
    if (unconfirmedCancel && (!task || task.id !== unconfirmedCancel || task.state !== 'running')) unconfirmedCancel = ''
    return unconfirmedCancel ? cancelNotice : ''
  }
  const busy = computed(() => submitting.value || status.value?.busy === true)
  const selected = computed(() => status.value?.releases.find(item => item.id === selectedId.value) || null)
  const completedDownload = computed(() => {
    const task = status.value?.task
    if (task?.state !== 'completed' || (task.resumeAction || task.action) !== 'download') return null
    if (task.result && !['downloaded', 'already-downloaded'].includes(task.result.action)) return null
    return task
  })
  const downloadRelease = computed(() => status.value?.releases.find(item =>
    item.source === 'http' && item.id === completedDownload.value?.releaseId,
  ))
  const enabled = computed(() => isLocal && status.value?.managementEnabled === true && !loading.value && !busy.value && !error.value)
  // Replacing the task also replaces its button, so a press begun on an
  // older record cannot cancel a different job when a poll finishes.
  const canCancel = computed(() => isLocal && !loading.value && !submitting.value && !pendingStart.value
    && status.value?.busy === true && status.value.task?.state === 'running')
  const canImport = computed(() => enabled.value && !!selected.value && (selected.value.source === 'offline' || selected.value.downloaded))
  const canDownload = computed(() => enabled.value && selected.value?.source === 'http')
  const messages = computed<Record<string, string>>(() => ({ cancelling: resourceLibraryText('cancellingSafely'), completed: resourceLibraryText('operationComplete'),
    failed: resourceLibraryText('operationFailed'), cancelled: resourceLibraryText('cancelledResumable'), interrupted: resourceLibraryText('interruptedResumable') }))
  const taskMessage = computed(() => {
    const task = status.value?.task
    if (!task) return ''
    const action = task.resumeAction || task.action
    if (task.state === 'completed' && task.result?.action === 'rolled-back') return resourceLibraryText('rollbackComplete')
    if (completedDownload.value) {
      const release = downloadRelease.value
      if (!release) return resourceLibraryText('releaseMismatch')
      const name = `「${release.label}」（${release.id}）`
      if (!release.downloaded) return resourceLibraryText('cacheNotReady', { name })
      return selectedId.value === release.id
        ? resourceLibraryText('downloadVerifiedLater', { name })
        : resourceLibraryText('verifySelection', { name })
    }
    if (task.state !== 'running') return messages.value[task.state]
    if (action === 'download') return resourceLibraryText('downloading')
    if (action === 'import') return resourceLibraryText('installing')
    if (action === 'rollback') return resourceLibraryText('rollingBack')
    return resourceLibraryText('recovering')
  })
  const taskDetail = computed(() => {
    const task = status.value?.task
    if (task?.state === 'completed') return task.result?.warning?.message || ''
    if (!task || task.state !== 'running') return ''
    // The backend reports bytes for one file, not the entire resource release.
    const stages: Record<string, string> = { checking: resourceLibraryText('checkingResources'), journal: resourceLibraryText('preparingInstall'),
      'download-progress': resourceLibraryText('downloadFile'), 'copy-progress': resourceLibraryText('installFile'),
      downloaded: resourceLibraryText('downloadedNext'), 'download-reused': resourceLibraryText('reuseDownload'),
      copied: resourceLibraryText('copiedNext'), 'copy-reused': resourceLibraryText('reuseResources'),
      staged: resourceLibraryText('staging'), prepared: resourceLibraryText('staging'), switched: resourceLibraryText('verifyingSwitch') }
    const stage = stages[task.phase] || resourceLibraryText('processing')
    if (!['download-progress', 'copy-progress'].includes(task.phase) || !task.total) return stage
    const format = (bytes: number) => bytes < 1024 ? `${bytes} B`
      : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`
    return resourceLibraryText('fileProgress', { stage, value: format(task.bytes), value2: format(task.total) })
  })

  const hidden = () => !active() || (typeof document !== 'undefined' && document.hidden)
  function syncVisibility() {
    clearTimeout(poll)
    if (!hidden()) { void refresh(false, true); return }
    if (request) {
      generation++
      request.abort(); request = null; loading.value = false
    }
  }
  function schedule() {
    clearTimeout(poll)
    if (!stopped && isLocal && !hidden()) poll = setTimeout(() => void refresh(), status.value?.busy ? 750 : 5000)
  }
  async function refresh(fresh = false, returning = false) {
    if (!isLocal || stopped || hidden() || submitting.value || request && !fresh) return
    if (request) { generation++; request.abort() }
    const ticket = generation
    request = new AbortController()
    // A retained selection is not authority to install while its catalogue
    // is being revalidated. Routine background polls stay unobtrusive.
    loading.value = fresh || returning || (!status.value && !error.value)
    try {
      const result = await resourceApi.status(fresh, request.signal)
      if (ticket !== generation || stopped) return
      const previous = selected.value
      status.value = result
      if (fresh) rejectedStart = ''
      const startNotice = checkStart(result.task, fresh)
      issue.value = cancellationNotice(result.task) || rejectedStart || startNotice
      const current = selected.value
      // A changed catalogue must not silently redirect an install to another package.
      if (previous && (!current || previous.identity !== current.identity || previous.source !== current.source || previous.kind !== current.kind)) {
        selectRelease('')
      } else if (!selectionPinned && completedDownload.value) {
        selectedId.value = downloadRelease.value?.id ?? ''
      } else if (!selectionPinned && !current) {
        selectedId.value = result.releases[0]?.id ?? ''
      }
    } catch {
      if (ticket === generation && !stopped) {
        issue.value = pendingStart.value ? pendingNotice : unconfirmedCancel
          ? () => cancelNotice() + ' ' + resourceLibraryText('statusReadFailed') : () => resourceLibraryText('statusReadFailed')
      }
    } finally {
      if (ticket === generation) { loading.value = false; request = null; schedule() }
    }
  }
  async function run(action: ResourceAction) {
    if (!enabled.value || (action === 'import' && !canImport.value) || (action === 'download' && !canDownload.value)) return
    if (action === 'rollback' && !status.value?.canRollback) return
    if (action === 'recover' && !status.value?.recoveryRequired) return
    const expected = { action, releaseId: selectedId.value, previousId: status.value?.task?.id }
    generation++
    request?.abort(); request = null; loading.value = false
    clearTimeout(poll)
    command = new AbortController()
    submitting.value = true
    try {
      const result = await resourceApi.start(action, expected.releaseId || undefined, command.signal)
      if (stopped) return
      pendingStart.value = { ...expected, id: result.task.id }
      if (status.value) status.value = { ...status.value, busy: true, mounted: false, task: result.task }
      issue.value = ''
    } catch (cause) {
      if (!stopped) {
        rejectedStart = cause instanceof ApiClientError && cause.kind === 'http' && cause.status >= 400 && cause.status < 500 && cause.status !== 408
          ? cause.message : ''
        if (!rejectedStart) pendingStart.value = expected
        issue.value = rejectedStart || (() => resourceLibraryText('checkingOutcome'))
      }
    } finally {
      submitting.value = false; command = null
      // A lost POST response can still mean the task started. Inspect it; never auto-retry a write.
      if (!stopped) await refresh()
    }
  }
  async function cancel() {
    const task = status.value?.task
    if (!canCancel.value || !task) return
    generation++
    request?.abort(); request = null; loading.value = false
    clearTimeout(poll)
    submitting.value = true
    command = new AbortController()
    try {
      const result = await resourceApi.cancel(task.id, command.signal)
      if (!stopped && status.value) {
        status.value = { ...status.value, task: result.task }
        issue.value = cancellationNotice(result.task) || rejectedStart
      }
    } catch { if (!stopped) { unconfirmedCancel = task.id; issue.value = cancelNotice } }
    finally { submitting.value = false; command = null; if (!stopped) await refresh() }
  }
  function stop() {
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', syncVisibility)
    stopped = true; generation++; clearTimeout(poll); request?.abort(); command?.abort(); loading.value = false }
  return { isLocal, status, error, loading, submitting, selectedId, selectRelease, selected, busy, enabled, canImport, canDownload, canCancel,
    taskMessage, taskDetail, refresh, run, cancel, syncVisibility, start() {
      stopped = false
      if (isLocal && typeof document !== 'undefined') document.addEventListener('visibilitychange', syncVisibility)
      if (!hidden()) void refresh()
    }, stop }
}

const props = defineProps<{ active: boolean }>()
const { status: controlStatus, actions: controlActions } = useControlContext()
const library = useResourceLibrary(() => props.active)
const mediaPacks = useMediaPacks()
const desktop = hasResourceAssistant()
const { isLocal, status, error, loading, submitting, selectedId, selectRelease, selected, busy, enabled, canImport, canDownload, canCancel,
  taskMessage, taskDetail, refresh, run, cancel } = library
const libraryRegion = ref<HTMLElement | null>(null)
const downloadActive = computed(() => mediaPacks.task.value?.state === 'running' || mediaPacks.task.value?.state === 'cancelling')
const mirrorDraft = ref('')
const savingMirror = ref(false)
const savingAutoUpdate = ref(false)
const { source: mirrorProblem, message: mirrorIssue } = useDisplayNotice()
const { source: mirrorFeedback, message: mirrorNotice } = useDisplayNotice()
const mirrorRevision = ref(0)
const savedRevision = ref(0)
const canToggleAutoUpdate = computed(() => isLocal && !savingAutoUpdate.value && !mediaPacks.loading.value && !mediaPacks.busy.value && Boolean(mediaPacks.status.value?.settings))
async function onToggleAutoUpdate(event: Event) {
  const input = event.target as HTMLInputElement
  const next = Boolean(input.checked)
  if (savingAutoUpdate.value || !canToggleAutoUpdate.value) {
    input.checked = mediaPacks.status.value?.settings?.autoUpdate === true
    return
  }
  savingAutoUpdate.value = true
  mirrorProblem.value = ''
  try {
    const result = await mediaPacks.saveSettings({ autoUpdate: next })
    if (!result?.saved) {
      input.checked = mediaPacks.status.value?.settings?.autoUpdate === true
      mirrorProblem.value = result?.message ?? (() => resourceLibraryText('autoUpdateSaveFailed'))
    }
  } finally {
    savingAutoUpdate.value = false
  }
}
// A blank input before the first read is not an instruction to clear the mirror.
// Still allow a deliberate edit to recover when the inventory is unavailable.
const canSaveMirror = computed(() => !mediaPacks.loading.value && !mediaPacks.busy.value
  && (mirrorRevision.value !== savedRevision.value || typeof mediaPacks.status.value?.settings?.mirrorOrigin === 'string'))
function editMirror() {
  mirrorRevision.value++
  mirrorProblem.value = ''
  mirrorFeedback.value = () => resourceLibraryText('unsavedMirror')
}
watch(mediaPacks.status, next => {
  if (typeof next?.settings?.mirrorOrigin !== 'string' || savingMirror.value || mirrorRevision.value !== savedRevision.value) return
  mirrorDraft.value = next.settings.mirrorOrigin
  mirrorFeedback.value = ''
}, { immediate: true })
const hasMissingMediaPack = computed(() => Boolean(mediaPacks.presetPlan('missing')?.length))
const mediaProgressPct = computed<number | undefined>(() => {
  const t = mediaPacks.task.value
  if (!t) return undefined
  if (t.phase === 'extracting' && t.filesTotal > 0) return Math.min(100, Math.round((t.filesDone / t.filesTotal) * 100))
  if (t.phase === 'downloading' && t.total > 0) return Math.min(100, Math.round((t.bytes / t.total) * 100))
  return undefined
})
function packSourceLabel(pack: MediaPackItem): string {
  if (!pack.installed) return resourceLibraryText('notDownloaded')
  if (pack.remote.updateAvailable) return resourceLibraryText('updateAvailable')
  if (pack.source === 'bundled') return resourceLibraryText('bundled')
  if (pack.source === 'downloaded') return resourceLibraryText('downloadedActive')
  if (pack.source === 'offline') return resourceLibraryText('offlineConnected')
  if (pack.source === 'local') return resourceLibraryText('localSamples')
  return resourceLibraryText('ready')
}
async function applyMirrorSettings() {
  if (savingMirror.value || !canSaveMirror.value) return
  const revision = mirrorRevision.value
  savingMirror.value = true
  mirrorProblem.value = ''
  mirrorFeedback.value = ''
  try {
    const result = await mediaPacks.saveSettings({ mirrorOrigin: mirrorDraft.value })
    if (!result?.saved) {
      mirrorProblem.value = result?.message ?? (() => resourceLibraryText('workspaceChanged'))
      return
    }
    savedRevision.value = revision
    if (mirrorRevision.value === revision) mirrorDraft.value = result.mirrorOrigin
    const editedAfterSave = mirrorRevision.value !== revision
    mirrorFeedback.value = () => [
      resourceLibraryText(result.matchedOnRead ? 'mirrorVerified' : 'mirrorSaved'),
      result.checked ? '' : resourceLibraryText('indexIncomplete'),
      editedAfterSave ? resourceLibraryText('laterChangesUnsaved') : '',
    ].filter(Boolean).join(' ')
  } finally { savingMirror.value = false }
}
function recheck() {
  if (loading.value || submitting.value) return
  libraryRegion.value?.focus({ preventScroll:true })
  void refresh(true)
  void mediaPacks.refresh(true)
}
onMounted(() => {
  library.start()
  mediaPacks.retain()
})
watch(() => props.active, active => {
  library.syncVisibility()
  if (active && !document.hidden) void mediaPacks.refresh()
})
onUnmounted(() => {
  library.stop()
  mediaPacks.release()
})
</script>

<style scoped>
@reference "../assets/css/tailwind.css";
.resource-library { border: 1px solid var(--border-soft); background: var(--bg-surface); }
.resource-library:focus-visible { outline:2px solid var(--text-secondary); outline-offset:var(--s-1); box-shadow:none; }
.resource-heading h2 { margin:0; }
.resource-description, .resource-footnote { @apply tw:text-secondary tw:text-label tw:leading-loose; }
.resource-description { margin: var(--s-2) 0 0; }
.resource-label { color:var(--text-muted); font-size:var(--fs-label-xs); }
.resource-version { display:grid; gap:var(--s-2); padding:var(--s-3); margin-block:var(--s-4); border-radius:var(--r-md); background:var(--bg-deep); }
.resource-version strong { font-size:var(--fs-label); }
.resource-version code { overflow-wrap: anywhere; @apply tw:max-w-full tw:text-secondary tw:text-label-xs; }
.resource-selection { margin-block: var(--s-4); }
.resource-selection label { @apply tw:text-label; }
.resource-selection .studio-select-wrapper { @apply tw:w-full tw:min-w-0; }
.resource-notice, .resource-task { border: 1px solid var(--border-strong); @apply tw:rounded-md tw:p-s-3 tw:leading-body tw:text-label; overflow-wrap: anywhere; }
.resource-task p { @apply tw:mb-0; }
.resource-task > strong { display:block; margin-top:var(--s-2); }
.resource-task > .transfer-progress { margin-top:var(--s-2); }
.resource-notice { color:var(--warning-text); }
.resource-task[data-state="completed"] { border-color:var(--success-text); }
.resource-task[data-state="failed"] { border-color:var(--danger-text); }
.resource-task-error { color:var(--danger-text); }
.resource-actions, .resource-primary-actions { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); }
.resource-actions { justify-content:space-between; margin-top:var(--s-4); }
.resource-actions .btn:not(.btn-sm) { min-height:40px; }
.resource-footnote { margin:var(--s-3) 0 0; font-size:var(--fs-label-xs); }
.resource-actions button:disabled { @apply tw:text-disabled; opacity: 1; @apply tw:cursor-not-allowed; }
.resource-actions button:focus-visible { outline: none; box-shadow: var(--focus-shadow); }
.media-packs-section { display:grid; gap:var(--s-4); margin-top:var(--s-4); }
.media-packs-toolbar { display:flex; flex-wrap:wrap; align-items:flex-start; justify-content:space-between; gap:var(--s-3); }
.media-packs-toolbar h3 { margin:0; font-size:var(--fs-body-lg); }
.media-packs-lead { margin:var(--s-1) 0 0; color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:1.6; max-inline-size:48em; }
.media-packs-toolbar-actions { display:flex; flex-wrap:wrap; gap:var(--s-2); }
.media-pack-cards { display:grid; grid-template-columns:repeat(auto-fit, minmax(260px, 1fr)); gap:var(--s-4); }
.media-pack-card { display:grid; gap:var(--s-3); align-content:start; padding:var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-deep); min-inline-size:0; }
.media-pack-card-head { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); }
.media-pack-title { display:inline-flex; align-items:center; gap:var(--s-2); font-size:var(--fs-body); }
.media-pack-state { padding:2px 8px; border-radius:var(--r-pill); font-size:var(--fs-label-xs); border:1px solid var(--border-strong); color:var(--text-secondary); }
.media-pack-state[data-installed="1"] { border-color:var(--success-text); color:var(--success-text); }
.media-pack-desc { margin:0; color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:1.65; }
.media-pack-stats { display:flex; flex-wrap:wrap; gap:var(--s-3); font-size:var(--fs-label-xs); color:var(--text-secondary); font-variant-numeric:tabular-nums; }
.media-pack-actions { display:flex; flex-wrap:wrap; gap:var(--s-2); margin-top:var(--s-1); }
.media-pack-actions button:disabled, .media-packs-toolbar-actions button:disabled { color:var(--text-disabled); opacity:1; }
.media-task-banner { display:grid; gap:var(--s-2); padding:var(--s-3) var(--s-4); border:1px solid var(--border-strong); border-radius:var(--r-md); background:var(--bg-deep); }
.media-task-banner[data-state="failed"] { border-color:var(--danger-text); }
.media-task-row { display:flex; align-items:center; justify-content:space-between; gap:var(--s-3); font-size:var(--fs-label); }
.media-task-row span { color:var(--text-secondary); font-size:var(--fs-label-xs); }
.media-task-pct { font-variant-numeric:tabular-nums; font-weight:600; color:var(--accent); }
.media-panel-progress { inline-size:100%; block-size:8px; appearance:none; border:0 solid; border-radius:var(--r-pill); overflow:clip; background:var(--border-soft); container-type:inline-size; --progress-bar-indeterminate-size:30%; --progress-bar-indeterminate-duration:1.5s; }
.media-panel-progress::-webkit-progress-bar { background:transparent; }
.media-panel-progress::-webkit-progress-value { background:var(--accent); border-radius:var(--r-pill); transition:inline-size 0.25s ease; }
.media-panel-progress::-moz-progress-bar { background:var(--accent); border-radius:var(--r-pill); transition:inline-size 0.25s ease; }
.media-panel-progress:indeterminate::-webkit-progress-value { margin-right:auto; animation:media-panel-indeterminate var(--progress-bar-indeterminate-duration) infinite linear; }
.media-panel-progress:indeterminate::-moz-progress-bar { margin-right:auto; animation:media-panel-indeterminate var(--progress-bar-indeterminate-duration) infinite linear; }
@keyframes media-panel-indeterminate { from, to { inline-size:var(--progress-bar-indeterminate-size); } from { translate:-100%; } to { translate:100cqi; } }
@media (prefers-reduced-motion:reduce) { .media-panel-progress { --progress-bar-indeterminate-duration:10s; } }
.media-task-meta { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--s-2); font-size:var(--fs-label-xs); color:var(--text-secondary); font-variant-numeric:tabular-nums; }
.media-task-ok { display:flex; align-items:center; gap:var(--s-2); margin:0; padding:var(--s-3); border:1px solid var(--success-text); border-radius:var(--r-md); color:var(--success-text); font-size:var(--fs-label-sm); }
.media-auto-update { display:flex; align-items:flex-start; gap:var(--s-2); padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-deep); cursor:pointer; }
.media-auto-update input { margin-top:2px; flex-shrink:0; accent-color:var(--accent); }
.media-auto-update-copy { display:grid; gap:2px; font-size:var(--fs-label-sm); }
.media-auto-update-copy strong { font-weight:600; color:var(--text-primary); }
.media-auto-update-copy span { color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:1.5; }
.media-mirror-details { border:1px solid var(--border-soft); border-radius:var(--r-md); padding:var(--s-3); background:var(--bg-deep); }
.media-mirror-details summary { display:inline-flex; align-items:center; gap:var(--s-2); cursor:pointer; font-size:var(--fs-label-sm); color:var(--text-secondary); }
.media-mirror-form { display:grid; gap:var(--s-2); margin-top:var(--s-3); }
.media-mirror-form label { font-size:var(--fs-label-xs); color:var(--text-secondary); }
.media-mirror-row { display:flex; flex-wrap:wrap; gap:var(--s-2); }
.media-mirror-row input { flex:1 1 220px; min-inline-size:0; }
.media-mirror-note { margin:0; font-size:var(--fs-label-xs); color:var(--text-secondary); }
</style>
