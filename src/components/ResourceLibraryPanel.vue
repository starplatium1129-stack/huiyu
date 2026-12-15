<template>
  <section id="control-library" ref="libraryRegion" class="resource-library tw:p-s-5 tw:rounded-xl tw:text-primary tw:min-w-0" aria-labelledby="resource-library-title" tabindex="-1" :aria-busy="loading">
    <header class="resource-heading tw:flex tw:items-center tw:justify-between tw:gap-s-3">
      <div><span class="resource-eyebrow">资源管理</span><h2 id="resource-library-title">资源与素材</h2></div>
      <button v-if="isLocal" class="btn btn-ghost btn-sm" type="button" :disabled="loading || submitting" :aria-busy="loading" @click="recheck"><ArchiveIcon name="refresh" />{{ loading ? '检查中…' : '重新检查' }}</button>
    </header>
    <p v-if="!isLocal" role="status">资源管理仅在本机控制室开放。</p>
    <template v-else>
      <section class="media-packs-section" aria-label="在线资源包管理">
        <div class="media-packs-toolbar">
          <div>
            <h3>在线图片资源包</h3>
            <p class="media-packs-lead">安装包默认仅保留角色缩略图，可在此按需下载高清立绘或样张库，完成后自动生效无需重启。</p>
          </div>
          <div class="media-packs-toolbar-actions">
            <button v-if="hasMissingMediaPack" class="btn btn-primary btn-sm" type="button" :disabled="!mediaPacks.canInstall.value" @click="mediaPacks.installPreset('missing')">
              <ArchiveIcon name="download" />一键补齐缺失
            </button>
            <button class="btn btn-ghost btn-sm" type="button" :disabled="mediaPacks.loading.value || mediaPacks.submitting.value" @click="mediaPacks.refresh(true)">
              <ArchiveIcon name="refresh" />{{ mediaPacks.loading.value ? '检查中…' : '检查更新' }}
            </button>
            <button class="btn btn-ghost btn-sm" type="button" @click="mediaPacks.openOnboarding()">
              <ArchiveIcon name="info" />下载引导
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
            aria-label="资源包下载与安装进度"
          />
          <div v-if="downloadActive" class="media-task-meta">
            <span v-if="mediaPacks.task.value.phase === 'extracting' && mediaPacks.task.value.filesTotal > 0">
              正在解压：{{ mediaPacks.task.value.filesDone }} / {{ mediaPacks.task.value.filesTotal }} 个文件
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
          <ArchiveIcon name="success" />已下载：{{ mediaPacks.completedDownload.value }}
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
              <span v-if="pack.installed && pack.installedBytes > 0">已占用 {{ formatPackBytes(pack.installedBytes) }}</span>
              <span v-else-if="pack.remote.bytes > 0">包大小约 {{ formatPackBytes(pack.remote.downloadBytes || pack.remote.bytes) }}</span>
              <span v-if="pack.remote.updateAvailable && pack.remote.isDeltaUpdate && (pack.remote.downloadBytes || 0) > 0">
                增量更新约 {{ formatPackBytes(pack.remote.downloadBytes!) }}
              </span>
              <span v-if="pack.partialBytes > 0 && !pack.installed">已缓存 {{ formatPackBytes(pack.partialBytes) }}（可续传）</span>
              <span v-else-if="pack.installedVersion && !['bundled', 'local', 'offline'].includes(pack.installedVersion)">版本 {{ pack.installedVersion }}</span>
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
                {{ pack.remote.updateAvailable ? (pack.remote.isDeltaUpdate ? '增量更新' : '更新到新版') : pack.partialBytes > 0 ? '继续下载' : '在线下载' }}
              </button>
              <button
                v-else-if="pack.source === 'downloaded'"
                class="btn btn-ghost btn-sm"
                type="button"
                :disabled="!mediaPacks.canInstall.value"
                @click="mediaPacks.startInstall([pack.id])"
              >
                <ArchiveIcon name="refresh" />重新下载校验
              </button>
              <button
                v-if="pack.canUninstall"
                class="btn btn-ghost btn-sm"
                type="button"
                :disabled="!mediaPacks.canUninstall(pack.id)"
                @click="mediaPacks.uninstall(pack.id)"
              >
                <ArchiveIcon name="trash" />卸载释放空间
              </button>
            </div>
          </article>
        </div>

        <details class="media-mirror-details">
          <summary><ArchiveIcon name="gear" />下载源与镜像加速设置</summary>
          <div class="media-mirror-form">
            <label for="media-mirror-input">自定义 GitHub 镜像加速前缀（留空自动优选内置镜像与直连）</label>
            <div class="media-mirror-row">
              <input
                id="media-mirror-input"
                v-model="mirrorDraft"
                @input="editMirror"
                type="url"
                class="studio-input"
                placeholder="例如：https://gh-proxy.org"
              />
              <button class="btn btn-ghost btn-sm" type="button" :disabled="!canSaveMirror" :aria-busy="savingMirror" @click="applyMirrorSettings">
                {{ savingMirror ? mediaPacks.loading.value ? '检查中…' : '保存中…' : '保存并检查' }}
              </button>
            </div>
            <p v-if="mirrorIssue" class="resource-notice" role="alert">{{ mirrorIssue }}</p>
            <p v-else-if="mirrorNotice" class="media-mirror-note" role="status">{{ mirrorNotice }}</p>
            <p v-if="mediaPacks.status.value?.remoteError" class="media-mirror-note" role="status">
              最近索引检查：{{ mediaPacks.status.value.remoteError }}
            </p>
          </div>
        </details>
      </section>

      <ResourceInstallEntry v-if="desktop" />
      <div class="resource-version"><span class="resource-label">当前使用</span><strong>{{ !status ? '状态待确认' : status.mounted ? status.directoryRoot ? '直接使用素材目录' : '已安装资源' : '随包基础资源' }}</strong>
        <StudioTooltip v-if="status?.mounted && status.current" :content="status.current.identity">
          <code tabindex="0">{{ status.current.releaseId }} · {{ status.current.identity.slice(0, 12) }}</code>
        </StudioTooltip>
        <code v-if="status?.directoryRoot">{{ status.directoryRoot }}</code>
      </div>
      <p v-if="!status && loading && !error" role="status">正在读取资源库…</p>
      <p v-if="error" class="resource-notice" role="alert">{{ error }}</p>
      <p v-if="status?.issue" class="resource-notice" role="alert">{{ status.issue.message }}</p>
      <p v-if="!desktop && status && !status.configured" class="resource-description">在绘遇桌面端打开资源安装助手，即可导入官方素材 ZIP。</p>
      <p v-else-if="!desktop && status && !status.managementEnabled" class="resource-description">已配置资源库的管理操作需在本机启用。</p>
      <div v-if="!desktop && status?.releases.length && !status.directoryRoot" class="resource-selection tw:grid tw:gap-s-2">
        <label for="resource-release">选择资源版本</label>
        <StudioSelect id="resource-release" :model-value="selectedId" :disabled="busy || loading" @update:model-value="selectRelease"
          :options="status?.releases.map(release => ({ value: release.id, label: `${release.label} · ${release.kind === 'delta' ? '增量更新' : '完整资源'}` }))" />
        <p v-if="selected" class="resource-description">{{ selected.source === 'offline' ? '本地资源包 · 安装时校验' : selected.downloaded ? '下载缓存已就绪 · 安装时重新校验' : '在线资源 · 先下载，再安装' }}</p>
        <p v-else class="resource-description" role="status">请核对当前目录，重新选择要使用的资源版本。</p>
      </div>
      <div v-if="status?.task" class="resource-task" :data-state="status.task.state" :aria-busy="status.busy">
        <span class="resource-label">{{ status.busy ? '当前任务' : '上次任务' }}</span>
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
            class="btn" :class="selected.downloaded || status?.recoveryRequired ? 'btn-ghost' : 'btn-primary'" type="button" :disabled="!canDownload" @click="run('download')"><ArchiveIcon name="download" />下载资源</button>
          <button v-if="selected" :key="'import:' + selected.id"
            class="btn" :class="canImport && !status?.recoveryRequired ? 'btn-primary' : 'btn-ghost'" type="button" :disabled="!canImport" @click="run('import')"><ArchiveIcon name="image" />安装所选版本</button>
          <button v-if="status?.recoveryRequired" :key="'recover:' + status.task?.id"
            class="btn btn-primary" type="button" :disabled="!enabled" @click="run('recover')">继续恢复</button>
          <button v-if="status?.busy" :key="status.task?.id" class="btn btn-ghost" type="button" :disabled="!canCancel" @click="cancel">{{ status.task?.state === 'cancelling' ? '正在取消…' : '取消操作' }}</button>
        </div>
        <button v-if="status?.canRollback" :key="'rollback:' + (status.current?.identity ?? status.task?.id)"
          class="btn btn-ghost btn-sm" type="button" :disabled="!enabled" @click="run('rollback')">回退上一版本</button>
      </div>
      <p class="resource-footnote tw:mb-0">取消可恢复 · 更新不覆盖作品</p>
    </template>
  </section>
</template>

<script setup lang="ts">
import { ApiClientError } from '../api/client'
import { isLocalStudioHost } from '../platform/desktop/hostApi'
import type { ResourceAction, ResourceStatus } from '../../types/resources'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import ArchiveIcon from './visual/ArchiveIcon.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import SetupTransferProgress from '@/components/control/SetupTransferProgress.vue'
import ResourceInstallEntry from '@/components/control/ResourceInstallEntry.vue'
import { hasResourceAssistant } from '@/platform/desktop/resourceAssistant'
import { formatPackBytes, formatPackSpeed, useMediaPacks } from '@/composables/useMediaPacks'
import { type MediaPackItem, resourceApi } from '@/api/resourceApi'

function useResourceLibrary(active: () => boolean) {
  const isLocal = isLocalStudioHost()
  const status = ref<ResourceStatus | null>(null)
  const error = ref('')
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
  const pendingNotice = '操作结果尚未确认。请点页面顶部的「重新检查」核对任务，暂勿重复提交。'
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
  const cancelNotice = '取消尚未确认，请检查任务状态或重试取消。'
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
  const messages: Record<string, string> = { cancelling: '正在安全取消', completed: '资源操作已完成',
    failed: '资源操作失败', cancelled: '已取消，可继续恢复', interrupted: '上次操作被中断，可继续恢复' }
  const taskMessage = computed(() => {
    const task = status.value?.task
    if (!task) return ''
    const action = task.resumeAction || task.action
    if (task.state === 'completed' && task.result?.action === 'rolled-back') return '已恢复上一版本'
    if (completedDownload.value) {
      const release = downloadRelease.value
      if (!release) return '上次下载的版本与当前资源目录不匹配，请重新确认版本。'
      const name = `「${release.label}」（${release.id}）`
      if (!release.downloaded) return `${name} 的下载缓存未就绪，请重新检查或下载。`
      return selectedId.value === release.id
        ? `${name} 已下载，安装时会重新校验。`
        : `${name} 已下载，安装前请确认所选版本。`
    }
    if (task.state !== 'running') return messages[task.state]
    if (action === 'download') return '正在下载资源'
    if (action === 'import') return '正在安装资源'
    if (action === 'rollback') return '正在回退资源版本'
    return '正在恢复资源'
  })
  const taskDetail = computed(() => {
    const task = status.value?.task
    if (task?.state === 'completed') return task.result?.warning?.message || ''
    if (!task || task.state !== 'running') return ''
    // The backend reports bytes for one file, not the entire resource release.
    const stages: Record<string, string> = { checking: '正在检查资源', journal: '正在准备安装',
      'download-progress': '下载当前文件', 'copy-progress': '安装当前文件',
      downloaded: '文件已下载，正在处理后续资源', 'download-reused': '正在复用已校验的下载缓存',
      copied: '文件已复制，正在处理后续资源', 'copy-reused': '正在复用已校验的资源',
      staged: '正在校验并准备切换版本', prepared: '正在校验并准备切换版本', switched: '正在校验已切换的版本' }
    const stage = stages[task.phase] || '正在处理资源，请稍候'
    if (!['download-progress', 'copy-progress'].includes(task.phase) || !task.total) return stage
    const format = (bytes: number) => bytes < 1024 ? `${bytes} B`
      : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`
    return `${stage}：${format(task.bytes)} / ${format(task.total)}（单文件进度）`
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
      error.value = cancellationNotice(result.task) || rejectedStart || startNotice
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
        error.value = pendingStart.value ? pendingNotice : (unconfirmedCancel ? cancelNotice + ' ' : '') + '资源状态暂时无法读取，请重新检查。'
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
      error.value = ''
    } catch (cause) {
      if (!stopped) {
        rejectedStart = cause instanceof ApiClientError && cause.kind === 'http' && cause.status >= 400 && cause.status < 500 && cause.status !== 408
          ? cause.message : ''
        if (!rejectedStart) pendingStart.value = expected
        error.value = rejectedStart || '操作结果尚未确认，正在重新读取任务状态。请勿重复提交。'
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
        error.value = cancellationNotice(result.task) || rejectedStart
      }
    } catch { if (!stopped) { unconfirmedCancel = task.id; error.value = cancelNotice } }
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
const library = useResourceLibrary(() => props.active)
const mediaPacks = useMediaPacks()
const desktop = hasResourceAssistant()
const { isLocal, status, error, loading, submitting, selectedId, selectRelease, selected, busy, enabled, canImport, canDownload, canCancel,
  taskMessage, taskDetail, refresh, run, cancel } = library
const libraryRegion = ref<HTMLElement | null>(null)
const downloadActive = computed(() => mediaPacks.task.value?.state === 'running' || mediaPacks.task.value?.state === 'cancelling')
const mirrorDraft = ref('')
const savingMirror = ref(false)
const mirrorIssue = ref('')
const mirrorNotice = ref('')
const mirrorRevision = ref(0)
const savedRevision = ref(0)
// A blank input before the first read is not an instruction to clear the mirror.
// Still allow a deliberate edit to recover when the inventory is unavailable.
const canSaveMirror = computed(() => !mediaPacks.loading.value && !mediaPacks.busy.value
  && (mirrorRevision.value !== savedRevision.value || typeof mediaPacks.status.value?.settings?.mirrorOrigin === 'string'))
function editMirror() {
  mirrorRevision.value++
  mirrorIssue.value = ''
  mirrorNotice.value = '有修改尚未保存'
}
watch(mediaPacks.status, next => {
  if (typeof next?.settings?.mirrorOrigin !== 'string' || savingMirror.value || mirrorRevision.value !== savedRevision.value) return
  mirrorDraft.value = next.settings.mirrorOrigin
  mirrorNotice.value = ''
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
  if (!pack.installed) return '未下载'
  if (pack.remote.updateAvailable) return '有新版可用'
  if (pack.source === 'bundled') return '随程序内置'
  if (pack.source === 'downloaded') return '已下载启用'
  if (pack.source === 'offline') return '已接入离线包'
  if (pack.source === 'local') return '本地样张目录'
  return '已就绪'
}
async function applyMirrorSettings() {
  if (savingMirror.value || !canSaveMirror.value) return
  const revision = mirrorRevision.value
  savingMirror.value = true
  mirrorIssue.value = ''
  mirrorNotice.value = ''
  try {
    const result = await mediaPacks.saveSettings({ mirrorOrigin: mirrorDraft.value })
    if (!result?.saved) {
      mirrorIssue.value = result?.message ?? '工作区已切换，请重新检查下载源设置。'
      return
    }
    savedRevision.value = revision
    if (mirrorRevision.value === revision) mirrorDraft.value = result.mirrorOrigin
    mirrorNotice.value = (result.matchedOnRead ? '已核对，当前下载源与提交内容一致' : '下载源已保存')
      + (result.checked ? '' : '，索引检查未完成，请重试「检查更新」')
      + (mirrorRevision.value === revision ? '。' : '；后续修改尚未保存。')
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
.media-mirror-details { border:1px solid var(--border-soft); border-radius:var(--r-md); padding:var(--s-3); background:var(--bg-deep); }
.media-mirror-details summary { display:inline-flex; align-items:center; gap:var(--s-2); cursor:pointer; font-size:var(--fs-label-sm); color:var(--text-secondary); }
.media-mirror-form { display:grid; gap:var(--s-2); margin-top:var(--s-3); }
.media-mirror-form label { font-size:var(--fs-label-xs); color:var(--text-secondary); }
.media-mirror-row { display:flex; flex-wrap:wrap; gap:var(--s-2); }
.media-mirror-row input { flex:1 1 220px; min-inline-size:0; }
.media-mirror-note { margin:0; font-size:var(--fs-label-xs); color:var(--text-secondary); }
</style>
