<template>
  <Teleport to="body"><dialog ref="dialog" class="task-center" aria-labelledby="task-center-title" @click="onDialogClick" @cancel.prevent="opened = false" @close="onClosed">
    <header><div><h2 id="task-center-title">{{ t('title') }}</h2><p>{{ activeCount ? t('activeDescription', { count: uiNumber(activeCount) }) : t('description') }}</p></div><button class="btn btn-ghost btn-sm btn-icon" type="button" :aria-label="t('close')" @click="opened = false"><ArchiveIcon name="close" /></button></header>
    <CompanionImageRecovery v-if="opened && runtimeTaskSessionReady" />
    <AsyncPanel v-if="runtimeTasksEnabled || (runtimeTaskSessionReady && (runtimeTasks.length || runtimeTaskError))" class="task-runtime-panel" :loader="loadRuntimeTaskList" :label="t('taskProgress')" v-slot="{ component }"><component :is="component" :active="opened" @navigate="opened = false" /></AsyncPanel>
    <details :open="!runtimeTasksEnabled"><StudioDisclosureSummary>{{ runtimeTasksEnabled ? t('legacyReadOnly') : runtimeTaskSessionReady && runtimeTasks.length ? t('currentLegacy') : t('taskProgress') }}</StudioDisclosureSummary>
    <div v-if="presenting" data-disclosure-content class="task-disclosure tw:flex tw:flex-col tw:gap-s-3">
    <div v-if="!runtimeTasksEnabled" class="task-center-controls tw:flex tw:flex-wrap tw:items-center tw:gap-s-2"><div class="studio-segments studio-segments--compact" data-fluid-glass role="group" :aria-label="t('filters')"><AnimatedSelection /><button v-for="filter in filters" :key="filter.id" type="button" :aria-pressed="selected === filter.id" @click="selected = filter.id">{{ t(filter.label) }}</button></div><button class="btn btn-ghost" type="button" @click="clearCompleted">{{ t('clearCompleted') }}</button><button class="btn btn-ghost" type="button" :disabled="refreshing" @click="refresh()">{{ refreshing ? t('checking') : t('refreshTasks') }}</button></div>
    <p v-if="storageError" role="status">{{ storageError }}</p><p v-if="recoveryError" role="status">{{ recoveryError }}</p>
    <div v-content-motion="selected" class="task-list tw:grid tw:gap-s-3">
      <article v-for="task in visible" :key="task.id" class="task-card tw:p-s-4 tw:rounded-lg" :data-state="task.status">
        <div class="task-card-title"><strong>{{ task.title }}</strong><span>{{ pendingActions.get(task.id) === 'cancel' ? t('requestingStop') : (task.status === 'running' && task.stage ? taskStageLabel(task.stage) : t(labels[task.status])) }}</span></div>
        <p>{{ recovery.messageFor(task) }}</p>
        <progress v-if="task.status === 'running' && task.stage !== 'cancelling' && pendingActions.get(task.id) !== 'cancel' && task.progress != null" :value="task.progress" max="100" :aria-label="t('progress', { name: task.title })" />
        <p v-if="actionErrors.has(task.id)" role="status">{{ actionError(task.id) }}</p>
        <div class="task-actions tw:mt-s-3">
          <RouterLink v-if="task.resultRoute && task.status !== 'running'" class="btn btn-primary" :to="task.resultRoute" @click="opened = false">{{ t('viewResults') }}</RouterLink>
          <button v-if="task.status === 'running' && task.stage !== 'cancelling' && taskAction(task.id, 'cancel')" class="btn btn-danger" type="button" :aria-disabled="pendingActions.has(task.id) || undefined" :aria-busy="pendingActions.get(task.id) === 'cancel' || undefined" @click="act(task.id, 'cancel')">{{ pendingActions.get(task.id) === 'cancel' ? t('requestStop') : t('stopTask') }}</button>
          <button v-if="task.status === 'failed' && taskAction(task.id, 'retry')" class="btn btn-ghost" type="button" :disabled="pendingActions.has(task.id)" @click="act(task.id, 'retry')">{{ pendingActions.get(task.id) === 'retry' ? t('retrying') : t('retryFailed') }}</button>
          <RouterLink class="btn btn-ghost" :to="task.route" @click="opened = false">{{ t('returnStudio') }}</RouterLink>
        </div>
      </article>
      <p v-if="!visible.length" class="task-empty tw:text-center">{{ selected === 'all' ? t('empty') : t('emptyCategory') }}</p>
    </div>
    </div></details>
    <footer>{{ runtimeTasksEnabled ? t('runtimeFooter') : t('webFooter') }}</footer>
  </dialog></Teleport>
</template>
<script setup lang="ts">
import { tasksText as t, type TasksMessageKey } from '@/i18n/tasks'
import { taskStageLabel } from '@/i18n/taskStageLabel'
import { uiNumber } from '@/i18n/uiNumbers'
import { computed, ref, watch, nextTick } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import { useTaskCenter, type TaskStatus } from '@/composables/useTaskCenter'
import { runtimeTasksEnabled, runtimeTasks, runtimeTaskError } from '@/stores/runtimeTaskState'
import { runtimeTaskSessionReady } from '@/api/runtimeTasks'
import CompanionImageRecovery from './CompanionImageRecovery.vue'
import { hasRuntimeTasks } from '@/platform/desktop/runtime'
const loadRuntimeTaskList = () => import('./RuntimeTaskList.vue')
import type { useTaskRecovery } from '@/components/tasks/TaskCenter.vue'
import { useFluidDialog, isBackdropClick } from '@/composables/useFluidDialog'
const { recovery } = defineProps<{ recovery: ReturnType<typeof useTaskRecovery> }>()
const { refreshing, error: recoveryError, refresh } = recovery
const { tasks, opened, activeCount, controls, storageError, clearCompleted } = useTaskCenter()
const selected = defineModel<string>('selected', { required: true })
const presenting = ref(opened.value)
const dialog = ref<HTMLDialogElement | null>(null)
const pendingActions = ref(new Map<string, 'cancel' | 'retry'>()), actionErrors = ref(new Map<string, TasksMessageKey>())
function actionError(id: string) { const key = actionErrors.value.get(id); return key && t(key) }
const motion = useFluidDialog(dialog)
const filters = [{ id: 'all', label: 'all' }, { id: 'running', label: 'running' }, { id: 'attention', label: 'attention' }, { id: 'succeeded', label: 'succeeded' }] as const
const labels: Record<TaskStatus, TasksMessageKey> = { idle: 'idle', running: 'running', succeeded: 'succeeded', failed: 'failed', cancelled: 'cancelled', interrupted: 'interrupted' }
const visible = computed(() => tasks.value.filter(task => selected.value === 'all' || (selected.value === 'attention' ? ['failed', 'interrupted'].includes(task.status) : task.status === selected.value)))
function onDialogClick(event: MouseEvent) { if (isBackdropClick(event, dialog.value)) opened.value = false }
function onClosed() {
  if (!dialog.value?.open) { opened.value = false; presenting.value = false }
}
watch(opened, async value => {
  if (value) presenting.value = true
  const source = document.activeElement as HTMLElement | null
  await nextTick()
  const el = dialog.value
  if (!el || value !== opened.value) return
  if (value) motion.open(source)
  else if (el.open) motion.close()
  else presenting.value = false
}, { immediate: true })
function taskAction(id: string, action: 'cancel' | 'retry') {
  const task = tasks.value.find(task => task.id === id)
  if (!task || (runtimeTasksEnabled.value || hasRuntimeTasks()) && task.kind !== 'interrogate') return
  const owner = controls(id)
  if (owner) return owner[action]
  if (action === 'cancel' && task.backend) return () => recovery.cancel(id)
}
async function act(id: string, action: 'cancel' | 'retry') {
  if (pendingActions.value.has(id)) return
  const handle = taskAction(id, action)
  if (!handle) return
  pendingActions.value.set(id, action); actionErrors.value.delete(id)
  try { await handle() }
  catch { actionErrors.value.set(id, action === 'cancel' ? 'legacyStopUnconfirmed' : 'legacyRetryUnconfirmed') }
  finally { pendingActions.value.delete(id) }
}
</script>
<style scoped>
@reference "../../assets/css/tailwind.css";
.task-center { @apply tw:m-auto; width:min(780px,calc(100vw - 2 * var(--s-4))); inset-block-start:var(--desktop-chrome-height,0px); max-height:calc(100dvh - var(--desktop-chrome-height,0px) - 2 * var(--s-4)); @apply tw:p-s-5; border:1px solid var(--glass-edge); @apply tw:rounded-xl; background:var(--bg-surface); @apply tw:text-primary; box-shadow:var(--shadow-glass-elevated); }
.task-center[open] { @apply tw:flex tw:flex-col tw:gap-s-4; }
.task-center { @apply tw:overflow-hidden; }
.task-center > details { @apply tw:min-h-0; }
.task-runtime-panel { display:flex; flex-direction:column; flex:1; min-height:0; }
.task-runtime-panel > :deep(.async-panel-content) { display:flex; flex-direction:column; flex:1; min-height:0; height:auto; }
.task-center > details[open] { display:flex; flex-direction:column; flex:1; overflow-y:auto; overscroll-behavior:contain; scrollbar-width:thin; scroll-padding-block:var(--s-2); padding-right:var(--s-1); }
.task-center-controls .studio-segments[role] { max-width:100%; flex-wrap:wrap; }
.task-center > header,.task-center > footer,.task-center-controls { flex-shrink:0; }
.task-disclosure { flex:none; }
.task-center .task-empty { margin:0; padding:var(--s-4); }
.task-center summary { @apply tw:flex tw:items-center tw:justify-between tw:gap-s-2 tw:shrink-0 tw:cursor-pointer tw:text-secondary tw:text-label tw:rounded-md; min-height:var(--control-height-sm); padding:var(--s-2) var(--s-3); margin-block:var(--s-2); }
@media (hover:hover) and (pointer:fine) {
  .task-center summary:hover { background:transparent; color:var(--text-primary); }
}
.task-center::backdrop { background: var(--art-scrim); }
.task-center header, .task-card-title { @apply tw:flex; align-items: start; @apply tw:justify-between tw:gap-s-3; }
.task-center h2 { @apply tw:m-0 tw:text-title-sm; letter-spacing:-.02em; }
.task-center p, .task-center footer { margin: var(--s-2) 0 0; @apply tw:text-label tw:text-secondary tw:leading-body; }
.task-actions { @apply tw:flex tw:flex-wrap tw:gap-s-2; }
.task-card { border:0; background:var(--bg-base); }
.task-center > header { padding-bottom:var(--s-3); border-bottom:1px solid var(--border-soft); }
.task-center > footer { padding-top:var(--s-3); border-top:1px solid var(--border-soft); }
.task-card-title strong { @apply tw:text-body-sm; overflow-wrap: anywhere; }
.task-card-title span { @apply tw:shrink-0 tw:text-secondary tw:text-label; }
.task-card[data-state="failed"] .task-card-title span { @apply tw:text-warning-text; }
.task-card progress {
  @apply tw:block tw:w-full tw:h-[6px];
  margin-block: var(--s-3);
  @apply tw:overflow-hidden;
  border: 0;
  @apply tw:rounded-pill;
  background: color-mix(in srgb, var(--border-soft) 80%, transparent);
  -webkit-appearance: none;
  appearance: none;
}
.task-card progress::-webkit-progress-bar {
  background: color-mix(in srgb, var(--border-soft) 80%, transparent);
}
.task-card progress::-webkit-progress-value {
  @apply tw:rounded-pill;
  background: linear-gradient(90deg, var(--archive-cyan, var(--accent)), var(--accent));
  box-shadow: 0 0 8px -1px var(--accent-glow);
}
.task-card progress::-moz-progress-bar {
  @apply tw:rounded-pill;
  background: linear-gradient(90deg, var(--archive-cyan, var(--accent)), var(--accent));
  box-shadow: 0 0 8px -1px var(--accent-glow);
}
@media (max-height:600px) { .task-center { @apply tw:p-s-4; } .task-center[open] { @apply tw:gap-s-3; } }
/* On short screens, keep the controls, legacy disclosure and footer in the
   dialog's scroll flow. The task list still owns its page and scroll position. */
@media (max-height:520px), (max-width:600px) and (max-height:640px) {
  .task-center[open] {
    --task-list-window:clamp(144px,45dvh,240px);
    padding:var(--s-3);
    gap:var(--s-2);
    overflow-y:auto;
    overscroll-behavior:contain;
    scroll-padding-block:var(--s-2);
  }
  .task-center > header { padding-bottom:var(--s-2); }
  .task-center > header p { margin-top:var(--s-1); }
  .task-center[open] > details:not([open]) { flex:none; }
  .task-center > details[open] { min-height:var(--task-list-window); overscroll-behavior:auto; }
  .task-runtime-panel,
  .task-runtime-panel > :deep(.async-panel-content),
  .task-runtime-panel :deep(.runtime-task-list) { flex:none; overflow:visible; }
  .task-runtime-panel :deep(.runtime-task-items) {
    flex:none;
    max-height:var(--task-list-window);
    /* Fractional card heights must not trap wheel input at the painted edge. */
    contain:paint;
    overscroll-behavior:auto;
  }
  .task-runtime-panel :deep(.runtime-task-items[data-browsing]) { flex-basis:var(--task-list-window); }
  /* Paging moves keyboard focus to the first card without scrolling it. */
  .task-runtime-panel :deep(.runtime-task-list > nav button) { scroll-margin-block-start:calc(var(--task-list-window) + var(--s-3)); }
}
</style>
