<template>
  <header class="desktop-titlebar" :aria-label="t('titlebarAria')">
    <div class="titlebar-history" role="group" :aria-label="t('pageHistoryAria')">
      <StudioTooltip anchor :content="t('back')">
        <button type="button" :aria-label="t('back')" :disabled="!canBack" @click="navigate(-1)"><ArchiveIcon name="history-back" /></button>
      </StudioTooltip>
      <StudioTooltip anchor :content="t('forward')">
        <button type="button" :aria-label="t('forward')" :disabled="!canForward" @click="navigate(1)"><ArchiveIcon name="history-forward" /></button>
      </StudioTooltip>
    </div>
    <div class="titlebar-drag" data-tauri-drag-region>
      <img src="../../desktop-tauri/src-tauri/icons/icon-32.png?no-inline"
        srcset="../../desktop-tauri/src-tauri/icons/icon-32.png?no-inline 32w, ../../desktop-tauri/src-tauri/icons/icon-64.png?no-inline 64w, ../../desktop-tauri/src-tauri/icons/icon-128.png?no-inline 128w, ../../desktop-tauri/src-tauri/icons/icon-256.png?no-inline 256w"
        sizes="22px" width="22" height="22" alt="" draggable="false" />
      <strong>{{ t('brand') }}</strong>
      <span v-if="pageTitle" class="titlebar-page">{{ pageTitle }}</span>
    </div>
    <div class="titlebar-tools" role="group" :aria-label="t('quickActionsAria')">
      <StudioTooltip :content="t('globalSearchTooltip')">
        <button type="button" :aria-label="t('globalSearchAria')" aria-keyshortcuts="Control+Shift+K Meta+Shift+K" @click="search"><ArchiveIcon name="search" /></button>
      </StudioTooltip>
      <div class="titlebar-status">
        <StudioTooltip :content="statusLabel">
          <button class="titlebar-task-count" type="button" :aria-label="t('openTaskCenterAria', { status: statusLabel })" @click="openRuntimeTasks">
            <ArchiveIcon :name="connection === 'ready' ? 'success' : connection === 'starting' ? 'info' : 'warning'" />
            <span class="titlebar-connection">{{ connectionLabel }}</span>
            <span v-if="activeCount" class="titlebar-active-count">{{ activeCount > 99 ? '99+' : activeCount }}</span>
          </button>
        </StudioTooltip>
        <StudioTooltip anchor :content="companionVisible ? t('hideCompanion') : t('showCompanion')">
          <button type="button" :aria-label="companionVisible ? t('hideCompanion') : t('showCompanion')" :aria-pressed="companionVisible ?? undefined" :disabled="companionVisible === null || companionBusy"
            @click="toggleCompanion"><ArchiveIcon name="character" /></button>
        </StudioTooltip>
      </div>
    </div>
    <DesktopWindowControls />
  </header>
  <DesktopFileDrop />
</template>

<script setup lang="ts">
import { desktopShellText as t } from '@/i18n/desktopShell'
import { getRuntimeTaskSummary } from '@/api/runtimeTasks'
import { pendingTaskRequests, runtimeTasks } from '@/stores/runtimeTaskState'
import { routeTitle } from '@/router/routeTitle'
import { computed, onMounted, onUnmounted, ref, onScopeDispose, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import { openGlobalSearch } from '@/router/navigationRequests'
import { useTaskCenter } from '@/composables/useTaskCenter'
import { useToast } from '@/composables/useToast'
import { getDesktopRuntime, onDesktopRuntime, desktopRuntimeIdentity } from '@/platform/desktop/runtime'
import { desktopShell } from '@/platform/desktop/shell'
import DesktopWindowControls from './DesktopWindowControls.vue'
import DesktopFileDrop from './DesktopFileDrop.vue'

function useDesktopTaskFeedback() {
  const authority = ref(desktopRuntimeIdentity())
  const connected = ref(getDesktopRuntime().connection === 'ready')
  const stop = onDesktopRuntime(state => {
    authority.value = desktopRuntimeIdentity()
    connected.value = state.connection === 'ready'
  })
  const active = computed(() => runtimeTasks.value.filter(task => !task.upstreamSettled))
  const singleRunning = computed(() => connected.value && active.value.length === 1
    && active.value[0].status === 'running' ? active.value[0].taskId : '')
  const progress = ref<number | null>(null)
  watch([singleRunning, authority], ([taskId], _previous, cleanup) => {
    progress.value = null
    if (!taskId) return
    const controller = new AbortController()
    let timer: number | undefined
    cleanup(() => { controller.abort(); window.clearTimeout(timer) })
    const read = async () => {
      try {
        const task = await getRuntimeTaskSummary(taskId, controller.signal)
        if (controller.signal.aborted) return
        const value = task.liveProgress?.value
        progress.value = task.status === 'running' && typeof value === 'number' && Number.isFinite(value)
          ? Math.round(Math.max(0, Math.min(1, value)) * 100) : null
      } catch { /* The taskbar keeps its indeterminate state until feedback returns. */ }
      finally {
        if (!controller.signal.aborted) timer = window.setTimeout(read, document.hidden ? 8000 : 3000)
      }
    }
    void read()
  }, { immediate: true })

  const busy = computed(() => Boolean(active.value.length || pendingTaskRequests.value.length))
  watch([busy, progress, connected], ([running, value, ready]) => {
    void desktopShell.taskProgress(running, ready ? value : null).catch(() => {})
  }, { immediate: true })

  const watched = new Set<string>()
  watch(authority, () => watched.clear(), { flush: 'sync' })
  watch(runtimeTasks, tasks => {
    const live = new Set<string>()
    for (const task of tasks) {
      live.add(task.taskId)
      if (!task.upstreamSettled) watched.add(task.taskId)
      else if (watched.delete(task.taskId) && task.status === 'succeeded') {
        void desktopShell.notifyTask(task.taskId, task.kind).catch(() => {})
      }
    }
    for (const id of watched) if (!live.has(id)) watched.delete(id)
  }, { immediate: true })

  onScopeDispose(() => {
    stop()
    if (busy.value) void desktopShell.taskProgress(false, null).catch(() => {})
  })
}

const route = useRoute()
const router = useRouter()
const { activeCount, openRuntimeTasks } = useTaskCenter()
const toast = useToast()
const connection = ref(getDesktopRuntime().connection)
const companionVisible = ref<boolean | null>(null)
const companionBusy = ref(false)
let removeCompanion: (() => void) | undefined
let removeRuntime: (() => void) | undefined
let companionRevision = 0

useDesktopTaskFeedback()

const pageTitle = computed(() => route.meta.titleKey ? routeTitle(route) : '')
const canBack = computed(() => Boolean(route.fullPath && router.options.history.state.back))
const canForward = computed(() => Boolean(route.fullPath && router.options.history.state.forward))
const connectionLabel = computed(() => connection.value === 'ready' ? t('gatewayReady') : connection.value === 'starting' ? t('gatewayStarting') : t('gatewayDisconnected'))
const statusLabel = computed(() => activeCount.value ? t('statusActive', { connection: connectionLabel.value, count: activeCount.value }) : t('statusTaskCenter', { connection: connectionLabel.value }))

function search(event: MouseEvent) {
  openGlobalSearch(event.detail ? 'pointer' : 'keyboard')
}

function navigate(offset: -1 | 1) {
  if (offset < 0 ? canBack.value : canForward.value) router.go(offset)
}

function onMouseHistory(event: MouseEvent) {
  if (event.defaultPrevented || (event.button !== 3 && event.button !== 4)) return
  event.preventDefault()
  if (event.type === 'mouseup') navigate(event.button === 3 ? -1 : 1)
}

const historyMouseEvents = ['mousedown', 'mouseup', 'auxclick'] as const

async function readCompanion() {
  const revision = companionRevision
  try {
    const value = await desktopShell.readCompanion()
    if (revision === companionRevision) companionVisible.value = value
  } catch { /* Keep the last confirmed state. */ }
}

async function toggleCompanion() {
  if (companionBusy.value) return
  companionBusy.value = true
  try { await desktopShell.toggleCompanion(); await readCompanion() }
  catch { toast.warning(t('companionToggleFailed')) }
  finally { companionBusy.value = false }
}

onMounted(() => {
  removeRuntime = onDesktopRuntime(state => { connection.value = state.connection })
  removeCompanion = desktopShell.onCompanion(value => { companionRevision++; companionVisible.value = value })
  void readCompanion()
  window.addEventListener('focus', readCompanion)
  for (const event of historyMouseEvents) window.addEventListener(event, onMouseHistory, true)
})
onUnmounted(() => {
  companionRevision++
  removeRuntime?.()
  removeCompanion?.()
  window.removeEventListener('focus', readCompanion)
  for (const event of historyMouseEvents) window.removeEventListener(event, onMouseHistory, true)
})
</script>

<style scoped>
.desktop-titlebar {
  position: sticky;
  top: 0;
  z-index: var(--z-nav);
  display: flex;
  flex: none;
  block-size: var(--desktop-chrome-height);
  background: var(--nav-bg);
  border-block-end: 1px solid var(--border-soft);
  color: var(--text-primary);
}
.titlebar-drag {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1;
  min-inline-size: 0;
  padding-inline: var(--s-2);
  font-size: var(--fs-label);
  white-space: nowrap;
  user-select: none;
  -webkit-app-region: drag;
}
.titlebar-drag > * { pointer-events: none; }
.titlebar-drag img, .titlebar-drag strong { flex: none; }
.titlebar-drag strong { font-weight: 500; color: var(--text-secondary); }
.titlebar-page {
  padding-inline-start: 10px;
  border-inline-start: 1px solid var(--border-soft);
  color: var(--text-primary);
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
}
.titlebar-history,
.titlebar-tools,
.titlebar-status {
  display: flex;
  align-items: center;
  flex: none;
  -webkit-app-region: no-drag;
}
.titlebar-history { padding-inline-start: var(--s-1); }
.titlebar-tools { gap: var(--s-1); padding-inline-end: var(--s-2); }
.titlebar-status { border: 1px solid var(--border-soft); border-radius: var(--r-pill); }
.titlebar-history button,
.titlebar-tools button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--s-1);
  min-inline-size: 30px;
  min-block-size: 28px;
  padding: 0 var(--s-1);
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--fs-label);
}
.titlebar-status button { min-block-size: 24px; border-radius: var(--r-pill); }
.titlebar-task-count { font-variant-numeric: tabular-nums; }
.titlebar-active-count { color: var(--accent); font-weight: 600; }
.titlebar-history button:hover:not(:disabled),
.titlebar-tools button:hover:not(:disabled),
.titlebar-tools button[aria-pressed='true'] { color: var(--text-primary); background: var(--bg-elevated); }
.titlebar-history button:disabled,
.titlebar-tools button:disabled { color: var(--text-disabled); }
.titlebar-history button:focus-visible,
.titlebar-tools button:focus-visible { outline: 2px solid var(--focus-color); outline-offset: -2px; }
@media (max-width: 600px) {
  .titlebar-page { display: none; }
}
@media (max-width: 720px) {
  .titlebar-connection { display: none; }
}
@media (max-width: 500px) {
  .titlebar-drag strong { display: none; }
}
</style>
