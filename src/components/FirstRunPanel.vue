<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { commandFirstRun, firstRunPlan, firstRunQueue, type FirstRunPlan, type FirstRunQueue, type QueueRow } from '@/api/firstRunApi'
import { firstRunText as t } from '@/i18n/firstRun'
import { formatSetupBytes, isDefaultSystemAiWorkspace, stripWindowsVerbatimPrefix } from '@/utils/localSetupPreparation'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import DownloadSourceSelector from '@/components/control/DownloadSourceSelector.vue'
import SystemDriveDownloadModal from '@/components/control/SystemDriveDownloadModal.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { RouterLink } from 'vue-router'

const props = defineProps<{ assistant?: boolean }>()
const emit = defineEmits<{ leave: [] }>()
const desktop = !props.assistant ? getDesktopCapabilities() : undefined
const plan = shallowRef<FirstRunPlan | null>(null), queue = shallowRef<FirstRunQueue | null>(null)
const busy = ref(false), issue = ref(''), selection = ref<string[]>([])
const workspaceSavedRoot = ref(''), workspacePending = ref(false), workspaceSwitching = ref(false), restarting = ref(false)
const suggestedDriveRoot = ref<string | null>(null), suggestedDriveFree = ref<number | null>(null)
const lastPreparedKind = ref<'image' | 'voice'>('image')
const systemDriveDialogOpen = ref(false), systemDriveConfirmedPath = ref('')
const pendingPrepareKind = ref<'image' | 'voice' | null>(null)
const transferSpeedBps = ref(0)
let lastSpeedBytes = 0, lastSpeedAt = 0, lastSpeedOpId = ''
let timer: ReturnType<typeof setTimeout> | undefined, generation = 0, closed = false, reading = false

const labels = computed(() => new Map(plan.value?.deferred.map(row => [row.key, row.label]) ?? []))
const currentWorkspace = computed(() => stripWindowsVerbatimPrefix(workspaceSavedRoot.value || plan.value?.workspace || ''))
const onDefaultCDrive = computed(() => isDefaultSystemAiWorkspace(currentWorkspace.value))

const opRunning = computed(() => plan.value?.operation?.status === 'running')
const opPercent = computed(() => {
  const op = plan.value?.operation
  if (!op?.totalBytes || op.totalBytes <= 0) return undefined
  return Math.min(100, Math.max(0, Math.round(((op.downloadedBytes || 0) / op.totalBytes) * 100)))
})
const opEtaLabel = computed(() => {
  const op = plan.value?.operation
  if (!opRunning.value || !op?.totalBytes || transferSpeedBps.value <= 0) return ''
  const remain = op.totalBytes - (op.downloadedBytes || 0)
  if (remain <= 0) return ''
  const secs = Math.ceil(remain / transferSpeedBps.value)
  if (secs < 60) return t('etaSeconds', { value: secs })
  return t('etaMinutes', { value: Math.ceil(secs / 60) })
})

const rawErrorText = computed(() => issue.value || plan.value?.operation?.error || queue.value?.fault || '')
const friendlyError = computed(() => {
  const raw = rawErrorText.value
  if (!raw) return null
  const lower = raw.toLowerCase()
  if (/(timeout|timed out|network|502|503|504|connect|reset|broken|中断|超时|连接|下载源|download_failed)/.test(lower)) {
    return { kind: 'network' as const, summary: t('errNetworkFriendly'), detail: raw }
  }
  if (/(space|disk|full|no space|enospc|空间不足|磁盘)/.test(lower)) {
    return { kind: 'space' as const, summary: t('errSpaceFriendly'), detail: raw }
  }
  if (/(permission|denied|access|eacces|blocked|拦截|权限)/.test(lower)) {
    return { kind: 'permission' as const, summary: t('errPermissionFriendly'), detail: raw }
  }
  return { kind: 'other' as const, summary: raw, detail: '' }
})

const queueLabel = computed(() => {
  const q = queue.value
  if (!q?.enrolled) return t('off')
  if (q.reason === 'yielding' || (q.paused && q.items.some(r => r.status === 'running' || r.status === 'yielding'))) return t('hold')
  if (q.paused) return t('paused')
  if (q.reason === 'foreground') return t('yield')
  if (q.reason === 'syncing') return t('sync')
  if (q.reason === 'settled' || q.items.every(r => ['blocked', 'complete'].includes(r.status))) return t('settled')
  if (q.reason === 'backoff') return t('backoff')
  return t('reserved')
})

function stateLabel(r: QueueRow) {
  return t(({ queued: 'pending', running: 'current', yielding: 'hold', backoff: 'backoff', blocked: 'blocked', complete: 'installed' } as const)[r.status])
}
function safeLink(value: string | null) { return value && /^https:\/\//i.test(value) ? value : undefined }

function updateSpeedSample(op: FirstRunPlan['operation']) {
  if (!op || op.status !== 'running') {
    transferSpeedBps.value = 0; lastSpeedBytes = 0; lastSpeedAt = 0; lastSpeedOpId = ''
    return
  }
  const bytes = op.downloadedBytes || 0
  const now = Date.now()
  if (op.id !== lastSpeedOpId || bytes < lastSpeedBytes) {
    lastSpeedOpId = op.id; lastSpeedBytes = bytes; lastSpeedAt = now; transferSpeedBps.value = 0
    return
  }
  const elapsedSec = (now - lastSpeedAt) / 1000
  if (elapsedSec >= 0.8 && bytes > lastSpeedBytes) {
    const instant = (bytes - lastSpeedBytes) / elapsedSec
    transferSpeedBps.value = transferSpeedBps.value > 0
      ? Math.round(transferSpeedBps.value * 0.6 + instant * 0.4)
      : Math.round(instant)
    lastSpeedBytes = bytes; lastSpeedAt = now
  }
}

function schedule() {
  clearTimeout(timer)
  if (!closed && !document.hidden && !busy.value && plan.value?.operation?.status === 'running') {
    timer = setTimeout(() => { void load(false) }, 1_200); return
  }
  if (!closed && !document.hidden && !busy.value && queue.value?.enrolled && !queue.value.fault &&
      (!queue.value.paused || queue.value.reason === 'yielding') && queue.value.items.some(r => r.status !== 'blocked' && r.status !== 'complete')) {
    timer = setTimeout(() => { void load(false) }, 2_000)
  }
}

async function readWorkspaceInfo() {
  if (!desktop) return
  try {
    const info = await desktop.getWorkspace()
    if (closed) return
    workspaceSavedRoot.value = info.root
    workspacePending.value = info.restartRequired
    suggestedDriveRoot.value = info.suggestedRoot ?? null
    suggestedDriveFree.value = info.suggestedFreeBytes ?? null
  } catch { /* non-fatal */ }
}

async function applyWorkspacePath(targetPath: string) {
  if (!desktop || workspaceSwitching.value || busy.value || opRunning.value) return
  workspaceSwitching.value = true; issue.value = ''
  try {
    const result = await desktop.setWorkspace(targetPath)
    if (closed) return
    workspaceSavedRoot.value = result.root
    workspacePending.value = result.restartRequired
  } catch (e) {
    if (!closed) issue.value = e instanceof Error ? e.message : String(e)
  } finally { workspaceSwitching.value = false }
}

async function pickCustomWorkspace() {
  if (!desktop || workspaceSwitching.value || busy.value || opRunning.value) return
  try {
    const picked = await desktop.pickWorkspace(currentWorkspace.value)
    if (picked && !closed) await applyWorkspacePath(picked)
  } catch (e) {
    if (!closed) issue.value = e instanceof Error ? e.message : String(e)
  }
}

async function restartNow() {
  if (!desktop?.restartForSetup || restarting.value) return
  restarting.value = true; issue.value = ''
  try {
    const { flushProfileWrites } = await import('@/platform/web/profileStorage')
    await flushProfileWrites()
    await desktop.restartForSetup()
  } catch (e) {
    if (!closed) issue.value = e instanceof Error ? e.message : String(e)
  } finally { restarting.value = false }
}

async function load(full: boolean, index = false) {
  if (busy.value || (reading && !full) || closed) return
  const version = ++generation
  reading = true
  try {
    const q = await firstRunQueue(Boolean(props.assistant))
    let p = plan.value
    if (full || !p || (q.minimalReady !== null && p.ready !== q.minimalReady) || (p.operation?.status === 'running' && q.operation?.status !== 'running')) p = await firstRunPlan(Boolean(props.assistant), index)
    else p = { ...p, operation: q.operation }
    if (closed || version !== generation) return
    plan.value = p; queue.value = q; issue.value = ''
    updateSpeedSample(p.operation)
  } catch (e) { if (!closed && version === generation) issue.value = e instanceof Error ? e.message : String(e) }
  finally { if (version === generation) { reading = false; schedule() } }
}

async function change(command: Parameters<typeof commandFirstRun>[0]) {
  if (busy.value || closed) return
  busy.value = true; generation++; clearTimeout(timer); issue.value = ''
  try { queue.value = await commandFirstRun(command, Boolean(props.assistant)); selection.value = [] }
  catch (e) { issue.value = (e instanceof Error ? e.message : String(e)) + ' · ' + t('uncertain') }
  finally { busy.value = false; reading = false; schedule() }
}

function requestPrepare(kind: 'image' | 'voice') {
  const path = currentWorkspace.value
  if (desktop && onDefaultCDrive.value && !workspacePending.value && systemDriveConfirmedPath.value !== path) {
    pendingPrepareKind.value = kind
    systemDriveDialogOpen.value = true
    return
  }
  void prepare(kind)
}

function onSwitchWorkspaceFromModal() {
  pendingPrepareKind.value = null
  if (suggestedDriveRoot.value) void applyWorkspacePath(suggestedDriveRoot.value)
  else void pickCustomWorkspace()
}

function onContinueOnSystemDrive() {
  systemDriveConfirmedPath.value = currentWorkspace.value
  const kind = pendingPrepareKind.value
  pendingPrepareKind.value = null
  if (kind) void prepare(kind)
}

async function prepare(kind: 'image' | 'voice') {
  const p = plan.value
  if (!p || props.assistant || busy.value || p.operation?.status === 'running') return
  lastPreparedKind.value = kind
  busy.value = true; generation++; clearTimeout(timer); issue.value = ''
  try {
    const { prepareRequired } = await import('@/composables/control/firstRunPreparation')
    await prepareRequired(p, kind)
  } catch (e) {
    if (!closed) issue.value = (e instanceof Error ? e.message : String(e)) + ' · ' + t('uncertain')
    return
  } finally { busy.value = false; reading = false; schedule() }
  await load(true)
}

async function switchChinaAndRetry() {
  if (busy.value || opRunning.value) return
  try {
    const { controlApi } = await import('@/api/controlApi')
    await controlApi.saveConfig({ downloadSourceMode: 'china' })
  } catch { /* retry regardless */ }
  await prepare(lastPreparedKind.value)
}

function enroll() {
  const p = plan.value
  if (!p) return
  const items = p.deferred.filter(r => r.selectable && r.review && selection.value.includes(r.key)).map(r => ({ key: r.key, review: r.review! }))
  if (items.length) void change({ action: 'enroll', identity: p.identity, items })
}
function visibility() { if (document.hidden) clearTimeout(timer); else void load(true) }
onMounted(() => { void readWorkspaceInfo(); void load(true); document.addEventListener('visibilitychange', visibility) })
onUnmounted(() => { closed = true; generation++; clearTimeout(timer); document.removeEventListener('visibilitychange', visibility) })
</script>
<template>
  <section class="first-run" :aria-label="t('title')">
    <div class="head">
      <div class="head-copy">
        <small class="first-run-kicker">{{ t('title') }}</small>
        <h3>{{ plan ? t(plan.image.ready ? 'ready' : 'missing') : t('waiting') }}</h3>
      </div>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="load(true)">
        <ArchiveIcon name="refresh" />{{ t('check') }}
      </button>
    </div>

    <div v-if="!assistant && desktop && plan" class="first-run-storage">
      <div class="first-run-storage-row">
        <div class="first-run-storage-copy">
          <strong><ArchiveIcon name="folder" />{{ t('workspaceCardTitle') }}</strong>
          <code>{{ currentWorkspace }}</code>
        </div>
        <div class="first-run-storage-actions">
          <button
            v-if="onDefaultCDrive && suggestedDriveRoot && !workspacePending"
            class="btn btn-ghost btn-sm first-run-drive-rec"
            type="button"
            :disabled="workspaceSwitching || busy || opRunning"
            @click="applyWorkspacePath(suggestedDriveRoot)"
          >{{ workspaceSwitching ? t('switchingDrive') : t('useRecommendedDrive') }}</button>
          <button
            class="btn btn-ghost btn-sm"
            type="button"
            :disabled="workspaceSwitching || busy || opRunning"
            @click="pickCustomWorkspace"
          >{{ t('chooseFolder') }}</button>
        </div>
      </div>
      <p v-if="workspacePending" class="first-run-restart-bar" role="status">
        <span>{{ t('driveSavedRestart', { path: currentWorkspace }) }}</span>
        <button v-if="desktop?.restartForSetup" class="btn btn-primary btn-sm" type="button" :disabled="restarting" @click="restartNow">
          <ArchiveIcon name="refresh" />{{ restarting ? t('restarting') : t('restartNow') }}
        </button>
      </p>
      <p v-else-if="onDefaultCDrive && suggestedDriveRoot && suggestedDriveFree" class="first-run-tip">
        {{ t('recommendedDrive', { path: suggestedDriveRoot, free: formatSetupBytes(suggestedDriveFree) }) }}
      </p>
      <p v-else-if="onDefaultCDrive" class="first-run-tip">{{ t('cDriveHint') }}</p>
      <div class="first-run-source-wrap">
        <DownloadSourceSelector compact />
      </div>
    </div>

    <div v-if="friendlyError" class="first-run-error" role="alert">
      <strong>{{ friendlyError.summary }}</strong>
      <details v-if="friendlyError.detail" class="first-run-error-detail">
        <summary>{{ t('receipt') }}</summary>
        <small>{{ friendlyError.detail }}</small>
      </details>
      <div class="actions">
        <button v-if="friendlyError.kind === 'network' && !assistant" class="btn btn-primary btn-sm" type="button" :disabled="busy || opRunning" @click="switchChinaAndRetry">
          {{ t('fixSwitchChinaRetry') }}
        </button>
        <button v-if="(friendlyError.kind === 'space' || friendlyError.kind === 'permission') && desktop" class="btn btn-primary btn-sm" type="button" :disabled="workspaceSwitching || busy || opRunning" @click="pickCustomWorkspace">
          {{ t('fixChangeDrive') }}
        </button>
      </div>
    </div>

    <template v-if="plan">
      <p v-if="!desktop && !assistant" class="first-run-workspace-bar">
        <ArchiveIcon name="folder" />
        <span>{{ t('destination', { path: plan.workspace }) }}</span>
      </p>

      <div class="first-run-components">
        <div v-for="part in (['image','voice'] as const)" :key="part" class="required" :data-ready="plan[part].ready ? '1' : '0'" :data-supported="plan[part].supported ? '1' : '0'">
          <span class="required-icon" :data-ready="plan[part].ready ? '1' : '0'" :data-core="part === 'image' ? '1' : '0'">
            <ArchiveIcon :name="plan[part].ready ? 'success' : part === 'image' ? 'image' : 'speaker'" />
          </span>
          <div class="required-copy">
            <div class="required-head">
              <strong>{{ plan[part].label }}</strong>
              <span class="required-tag" :data-core="part === 'image' ? '1' : '0'">{{ t(part === 'image' ? 'coreBadge' : 'optionalBadge') }}</span>
            </div>
            <div v-if="(!plan[part].ready && plan[part].bytes > 0) || (part === 'image' && safeLink(plan.image.source))" class="required-meta">
              <span v-if="!plan[part].ready && plan[part].bytes > 0" class="required-size">{{ formatSetupBytes(plan[part].bytes) }}</span>
              <a v-if="part === 'image' && safeLink(plan.image.source)" class="required-source-link" :href="safeLink(plan.image.source)" target="_blank" rel="noopener noreferrer">{{ t('source') }}</a>
            </div>
            <p v-if="!plan[part].ready && plan[part].requiredBytes" class="required-note">{{ t('disk', { size: formatSetupBytes(plan[part].requiredBytes) }) }}</p>
            <p v-if="part === 'image' && !plan.image.ready && (plan.image.restartRequired || plan.image.reasons.length)" class="required-note">
              {{ plan.image.restartRequired ? t('reboot') : plan.image.reasons.join('；') }}
            </p>
            <p v-if="part === 'voice' && !plan.voice.ready && (plan.voice.conflict || plan.voice.reason || plan.voice.missing.length)" class="required-note">
              {{ plan.voice.conflict || plan.voice.reason || plan.voice.missing.join('、') }}
            </p>
          </div>
          <div class="required-action">
            <span v-if="plan[part].ready" class="required-status-pill ready">
              <ArchiveIcon name="success" />{{ t('installed') }}
            </span>
            <button
              v-else-if="!assistant && part === 'image' && plan.image.restartRequired && plan.image.modelReady && plan.image.runtimeReady && desktop?.restartForSetup"
              type="button"
              class="btn btn-primary btn-sm"
              :disabled="restarting || busy"
              @click="restartNow"
            >{{ restarting ? t('restarting') : t('restartNow') }}</button>
            <button
              v-else-if="!assistant && plan[part].supported"
              type="button"
              class="btn btn-sm"
              :class="part === 'image' ? 'btn-primary' : 'btn-ghost'"
              :disabled="busy || workspacePending || opRunning || (part === 'voice' && !!plan.voice.conflict)"
              @click="requestPrepare(part)"
            >{{ t('prepare') }}</button>
            <span v-else-if="!plan[part].supported" class="required-status-pill muted">{{ t('unavailable') }}</span>
          </div>
        </div>
      </div>

      <div v-if="opRunning && plan.operation" class="first-run-progress" role="status" aria-live="polite">
        <div class="head">
          <strong>{{ plan.operation.message }}</strong>
          <span v-if="opPercent !== undefined" class="first-run-pct">{{ opPercent }}%</span>
        </div>
        <progress class="first-run-bar" max="100" :value="opPercent" :aria-label="plan.operation.message" />
        <div class="first-run-progress-meta">
          <span v-if="plan.operation.totalBytes">{{ formatSetupBytes(plan.operation.downloadedBytes || 0) }} / {{ formatSetupBytes(plan.operation.totalBytes) }}</span>
          <span v-if="transferSpeedBps > 0">{{ t('speedRate', { speed: formatSetupBytes(transferSpeedBps) }) }}</span>
          <span v-if="opEtaLabel">{{ opEtaLabel }}</span>
        </div>
      </div>

      <div v-if="!assistant && plan.image.ready" class="actions first-run-launch">
        <RouterLink class="btn btn-primary" :to="{ path: '/prompt-builder', query: { preparedModel: plan.image.id, firstDraw: '1' } }" @click="emit('leave')">
          <ArchiveIcon name="spark" />{{ t('drawNowPrimary') }}
        </RouterLink>
        <RouterLink v-if="plan.voice.ready" class="btn btn-ghost btn-sm" to="/chat" @click="emit('leave')">{{ t('voice') }}</RouterLink>
      </div>

      <RouterLink v-if="!assistant && (issue || opRunning || plan.image.restartRequired)" class="first-run-link" :to="{ path: '/control', query: { section: 'control-setup', engine: 'native', model: plan.image.id } }" @click="emit('leave')">{{ t('receipt') }}</RouterLink>

      <details v-if="!assistant || queue?.items.length" class="first-run-extras">
        <summary class="first-run-extras-summary">
          <span class="first-run-extras-title">{{ t('optional') }}</span>
          <span class="first-run-extras-meta">
            <span class="first-run-extras-status" role="status">{{ queueLabel }}</span>
            <ArchiveIcon name="chevron-down" class="first-run-chevron" />
          </span>
        </summary>
        <div class="first-run-extras-body">
          <p>{{ t('optIn') }}</p>
          <div v-if="queue?.enrolled" class="actions">
            <button type="button" class="btn btn-ghost btn-sm" :disabled="busy || !!queue.fault" @click="change({ action: queue.paused ? 'resume' : 'pause' })">{{ t(queue.paused ? 'resume' : 'pause') }}</button>
            <span v-if="queue.progress && queue.items.some(r => ['running', 'yielding'].includes(r.status))">{{ labels.get(queue.progress.key) || queue.progress.key }} · {{ formatSetupBytes(queue.progress.bytes) }} / {{ formatSetupBytes(queue.progress.total) }}</span>
          </div>
          <ul v-if="queue?.items.length" class="first-run-queue-list">
            <li v-for="row in queue.items" :key="row.key">
              <strong>{{ labels.get(row.key) || row.key }}</strong> · {{ stateLabel(row) }}
              <p v-if="row.reason">{{ row.reason }} <span v-if="row.status === 'backoff'">{{ t('when', { time: new Date(row.nextAt).toLocaleTimeString() }) }}</span></p>
              <button v-if="['queued', 'backoff'].includes(row.status)" type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="change({ action: 'priority', key: row.key })">{{ t('priority') }}</button>
              <button v-if="['blocked', 'backoff'].includes(row.status)" type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="change({ action: 'retry', key: row.key })">{{ t('retry') }}</button>
            </li>
          </ul>
          <details v-if="!assistant" class="first-run-select">
            <summary class="first-run-select-summary">
              <span>{{ t('select') }}</span>
              <ArchiveIcon name="chevron-down" class="first-run-chevron" />
            </summary>
            <div class="first-run-select-body">
              <p>{{ t('advanced') }}</p>
              <div>
                <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="load(true, true)">{{ t('readIndex') }}</button>
              </div>
              <div class="offers">
                <label v-for="row in plan.deferred" :key="row.key" class="offer-row">
                  <input v-model="selection" type="checkbox" :value="row.key" :disabled="busy || !row.selectable || row.ready">
                  <span>{{ row.label }} · {{ row.ready ? t('installed') : row.bytes === null ? t('noIndex') : formatSetupBytes(row.bytes) }}
                    <small v-if="!row.selectable && !row.ready">{{ row.key.startsWith('media:') ? t('noIndex') : t('manual') }}</small>
                    <a v-if="safeLink(row.source)" :href="safeLink(row.source)" target="_blank" rel="noopener noreferrer">{{ t('source') }}</a></span>
                </label>
              </div>
              <div>
                <button class="btn btn-primary btn-sm" type="button" :disabled="busy || !selection.length || !!queue?.fault" @click="enroll">{{ t('enroll') }} ({{ selection.length }})</button>
              </div>
            </div>
          </details>
        </div>
      </details>
    </template>

    <SystemDriveDownloadModal
      v-if="desktop"
      v-model:open="systemDriveDialogOpen"
      :workspace-path="currentWorkspace"
      @switch-workspace="onSwitchWorkspaceFromModal"
      @continue="onContinueOnSystemDrive"
    />
  </section>
</template>
<style scoped>
.first-run { display:grid; gap:var(--s-3); margin-block:var(--s-2); border:1px solid var(--border-soft); padding:var(--s-4); border-radius:var(--r-lg); background:var(--bg-base); color:var(--text-primary); min-inline-size:0; overflow-wrap:anywhere; }
.first-run h3, .first-run p { margin:0; }
.first-run p, .first-run small { color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-body); }
.first-run .head, .first-run .actions { display:flex; gap:var(--s-2); align-items:center; flex-wrap:wrap; }
.first-run .head { justify-content:space-between; align-items:flex-start; }
.head-copy { display:grid; gap:2px; min-inline-size:0; }
.first-run-kicker { color:var(--accent) !important; font-weight:600; letter-spacing:0.02em; }
.head-copy h3 { font-size:var(--fs-title-xs); font-weight:600; line-height:var(--lh-tight); color:var(--text-primary); }
.first-run-storage { display:grid; gap:var(--s-3); padding:var(--s-3) var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-surface); }
.first-run-storage-row { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--s-3); }
.first-run-storage-copy { display:grid; gap:var(--s-1); min-inline-size:0; flex:1 1 220px; }
.first-run-storage-copy strong { display:inline-flex; align-items:center; gap:var(--s-1); font-size:var(--fs-label-sm); color:var(--text-primary); }
.first-run-storage-copy .archive-icon { inline-size:1rem; block-size:1rem; color:var(--accent); }
.first-run-storage-copy code {
  display:inline-block;
  inline-size:fit-content;
  max-inline-size:100%;
  padding:2px var(--s-2);
  border:1px solid var(--border-soft);
  border-radius:var(--r-xs);
  background:var(--bg-base);
  font-family:var(--font-mono);
  font-size:var(--fs-label-xs);
  color:var(--text-secondary);
  overflow-wrap:anywhere;
}
.first-run-storage-actions { display:flex; flex-wrap:wrap; gap:var(--s-2); flex-shrink:0; }
.first-run-drive-rec { border-color:color-mix(in srgb, var(--accent) 45%, var(--border-soft)); color:var(--accent); }
.first-run-error-detail { font-size:var(--fs-label-xs); color:var(--text-secondary); }
.first-run-error-detail summary { cursor:pointer; color:var(--text-muted); }
.first-run-error-detail small { display:block; margin-top:var(--s-1); font-family:var(--font-mono); overflow-wrap:anywhere; }
.first-run-tip { color:var(--accent) !important; }
.first-run-restart-bar { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--s-2); padding:var(--s-2) var(--s-3); border-radius:var(--r-md); background:var(--accent-soft); color:var(--text-primary) !important; }
.first-run-source-wrap { padding-top:var(--s-3); border-top:1px solid var(--border-soft); }
.first-run-source-wrap :deep(.download-source-fieldset--compact) {
  padding:0;
  border:0;
  background:transparent;
}
.first-run-source-wrap :deep(.download-source-legend) { padding:0; }
.first-run-workspace-bar {
  display:flex;
  align-items:center;
  gap:var(--s-2);
  padding:var(--s-2) var(--s-3);
  border:1px solid var(--border-soft);
  border-radius:var(--r-md);
  background:var(--bg-surface);
  font-family:var(--font-mono);
  color:var(--text-secondary);
}
.first-run-workspace-bar .archive-icon { color:var(--accent); flex:none; }
.first-run-components { display:grid; gap:var(--s-2); }
.first-run .required {
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  gap:var(--s-3);
  padding:var(--s-3) var(--s-4);
  border:1px solid var(--border-soft);
  border-radius:var(--r-md);
  background:var(--bg-surface);
  transition:border-color var(--motion-hover) var(--ease-out);
}
.first-run .required[data-ready="1"] {
  border-color:color-mix(in srgb, var(--success) 42%, var(--border-soft));
}
.first-run .required[data-supported="0"] {
  background:color-mix(in srgb, var(--bg-surface) 70%, var(--bg-base));
}
.required-icon {
  display:inline-grid;
  place-items:center;
  flex:none;
  inline-size:36px;
  block-size:36px;
  border-radius:var(--r-md);
  border:1px solid var(--border-soft);
  background:var(--bg-elevated);
  color:var(--text-secondary);
}
.required-icon[data-core="1"] {
  background:var(--accent-soft);
  border-color:color-mix(in srgb, var(--accent) 30%, transparent);
  color:var(--accent);
}
.required-icon[data-ready="1"] {
  background:color-mix(in srgb, var(--success) 14%, var(--bg-surface));
  border-color:color-mix(in srgb, var(--success) 38%, transparent);
  color:var(--success-text);
}
.required-copy { display:grid; gap:3px; min-inline-size:0; flex:1 1 220px; }
.required-head { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); font-size:var(--fs-label); }
.required-head strong { color:var(--text-primary); font-weight:600; }
.required-tag { padding:1px var(--s-2); border-radius:var(--r-pill); font-size:var(--fs-label-xs); border:1px solid var(--border-strong); color:var(--text-secondary); line-height:var(--lh-label); }
.required-tag[data-core="1"] { border-color:color-mix(in srgb, var(--accent) 45%, transparent); background:var(--accent-soft); color:var(--accent); font-weight:600; }
.required-meta { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); font-size:var(--fs-label-xs); }
.required-size { color:var(--text-secondary); font-variant-numeric:tabular-nums; }
.required-source-link { color:var(--accent); font-size:var(--fs-label-xs); }
.required-source-link:hover { text-decoration:underline; }
.required-note { color:var(--text-muted) !important; line-height:var(--lh-label) !important; }
.required-action { display:flex; align-items:center; justify-content:flex-end; flex-shrink:0; margin-inline-start:auto; }
.required-status-pill {
  display:inline-flex;
  align-items:center;
  gap:var(--s-1);
  padding:var(--s-1) var(--s-2);
  border-radius:var(--r-pill);
  font-size:var(--fs-label-xs);
  font-weight:600;
  white-space:nowrap;
}
.required-status-pill.ready {
  color:var(--success-text);
  background:color-mix(in srgb, var(--success) 14%, var(--bg-surface));
  border:1px solid color-mix(in srgb, var(--success) 36%, transparent);
}
.required-status-pill.muted {
  color:var(--text-muted);
  background:var(--bg-base);
  border:1px solid var(--border-soft);
  font-weight:500;
}
.required-status-pill.muted::before {
  content:"";
  inline-size:6px;
  block-size:6px;
  border-radius:var(--r-pill);
  border:1.5px solid currentColor;
  flex:none;
}
.first-run-progress { display:grid; gap:var(--s-2); padding:var(--s-3) var(--s-4); border:1px solid var(--border-strong); border-radius:var(--r-md); background:var(--bg-surface); }
.first-run-pct { font-variant-numeric:tabular-nums; font-weight:600; color:var(--accent); font-size:var(--fs-label); }
.first-run-bar { inline-size:100%; block-size:8px; appearance:none; border:0; border-radius:var(--r-pill); overflow:hidden; background:var(--border-soft); accent-color:var(--accent); }
.first-run-bar::-webkit-progress-bar { background:transparent; }
.first-run-bar::-webkit-progress-value { background:var(--accent); border-radius:var(--r-pill); }
.first-run-progress-meta { display:flex; flex-wrap:wrap; gap:var(--s-3); font-size:var(--fs-label-xs); color:var(--text-secondary); font-variant-numeric:tabular-nums; }
.first-run-error { display:grid; gap:var(--s-2); padding:var(--s-3) var(--s-4); border:1px solid color-mix(in srgb, var(--danger) 50%, var(--border-soft)); border-radius:var(--r-md); background:color-mix(in srgb, var(--danger) 8%, var(--bg-surface)); }
.first-run-error strong { color:var(--danger-text); font-size:var(--fs-label-sm); }
.first-run-launch { padding-top:var(--s-1); }
.first-run-link { font-size:var(--fs-label-xs); color:var(--accent); inline-size:fit-content; }
.first-run-extras {
  border:1px solid var(--border-soft);
  border-radius:var(--r-md);
  background:var(--bg-surface);
}
.first-run-extras-summary {
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:var(--s-3);
  padding:var(--s-3) var(--s-4);
  cursor:pointer;
  list-style:none;
  border-radius:var(--r-md);
}
.first-run-extras-summary::-webkit-details-marker { display:none; }
.first-run-extras-title { font-size:var(--fs-label-sm); font-weight:600; color:var(--text-primary); }
.first-run-extras-meta { display:inline-flex; align-items:center; gap:var(--s-2); color:var(--text-secondary); font-size:var(--fs-label-xs); }
.first-run-extras-status {
  padding:2px var(--s-2);
  border-radius:var(--r-pill);
  border:1px solid var(--border-soft);
  background:var(--bg-base);
}
.first-run-chevron {
  flex:none;
  color:var(--text-muted);
  transition:transform var(--motion-hover) var(--ease-out);
}
.first-run-extras[open] > .first-run-extras-summary .first-run-chevron,
.first-run-select[open] > .first-run-select-summary .first-run-chevron {
  transform:rotate(180deg);
}
.first-run-extras-body {
  display:grid;
  gap:var(--s-3);
  padding:0 var(--s-4) var(--s-4);
  border-top:1px solid var(--border-soft);
  padding-top:var(--s-3);
}
.first-run-select {
  border:1px solid var(--border-soft);
  border-radius:var(--r-md);
  background:var(--bg-base);
}
.first-run-select-summary {
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:var(--s-2);
  padding:var(--s-2) var(--s-3);
  cursor:pointer;
  list-style:none;
  font-size:var(--fs-label-sm);
  font-weight:500;
  color:var(--text-primary);
  border-radius:var(--r-md);
}
.first-run-select-summary::-webkit-details-marker { display:none; }
.first-run-select-body {
  display:grid;
  gap:var(--s-2);
  padding:var(--s-3);
  border-top:1px solid var(--border-soft);
}
.first-run-queue-list, .first-run .offers { display:grid; gap:var(--s-2); max-block-size:15rem; overflow:auto; padding:var(--s-1) 0; margin:0; list-style:none; }
.first-run .offer-row {
  display:flex;
  gap:var(--s-2);
  align-items:baseline;
  padding:var(--s-2);
  border-radius:var(--r-sm);
  font-size:var(--fs-label-xs);
  color:var(--text-primary);
  cursor:pointer;
}
.first-run .offer-row:hover { background:var(--bg-elevated); }
.first-run .offer-row input { accent-color:var(--accent); flex:none; }
.first-run button:disabled { color:var(--text-disabled); opacity:1; }
@media (prefers-reduced-motion:reduce) {
  .first-run .required, .first-run-chevron { transition:none; }
}
</style>
