<script setup lang="ts">
import { drawingText as t } from '@/i18n/drawing'
import { computed, nextTick, onDeactivated, onScopeDispose, provide, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { drawingNavigationKey, useDeferredToolLauncher, type DrawingEngine } from '../composables/prompt/promptPanelBindings'
import { canvasSourceFile, readDrawingSource } from '@/utils/drawingImage'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { pendingDesktopFileAction, takeDesktopFiles } from '@/composables/useDesktopFileDrop'
import { asyncPanelText } from '@/i18n/asyncPanel'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import StudioPageSkeleton from '@/components/ui/StudioPageSkeleton.vue'
import { loadPromptDrawingWorkspace, prefetchDrawingResources } from '@/router/routeFeatures'

function useDrawingWorkspace() {
  const route = useRoute(), router = useRouter()
  const mode = computed(() => route.path === '/prompt-builder' && (route.query.engine === 'moss' || route.query.engine === 'qwen') ? route.query.engine : null)
  const sourceImage = shallowRef<File | null>(null), importing = ref(false), error = ref('')
  const editorEntry = ref(0), opener = shallowRef<HTMLElement | null>(null)
  const editor = useDeferredToolLauncher(
    () => import('@/components/director/QwenEditorDialog.vue'),
    () => route.path !== '/prompt-builder',
    () => { error.value = t('openQwenFailed') },
  )
  let transfer: AbortController | null = null
  let openingRecent = ''
  async function openRecentQwen(kind: 'artwork' | 'job', id: string) {
    if (openingRecent || importing.value || editor.open.value || editor.loading.value) return false
    const query = { ...route.query, editor: 'qwen', [kind]: id }
    openingRecent = router.resolve({ query, hash: route.hash }).fullPath
    try {
      const failure = await router.replace(openingRecent)
      await nextTick()
      return !failure
    } finally { openingRecent = '' }
  }
  watch([() => route.path, () => route.query.editor, () => route.query.artwork, () => route.query.job], async (next, previous, onCleanup) => {
    if (route.path !== '/prompt-builder' || route.query.editor !== 'qwen') return
    if (previous?.[0] === route.path && previous?.[1] === 'qwen' && !next.slice(2).some((value, index) => value && value !== previous[index + 2])) return
    const recentEntry = openingRecent
    const source = document.activeElement instanceof HTMLElement ? document.activeElement : null
    let current = true
    onCleanup(() => {
      current = false
      // A later canvas job must not be read as an editor task by a slow import.
      if (recentEntry && editor.loading.value && route.query.editor !== 'qwen') editor.requested.value = false
    })
    // A cached dialog module can resolve synchronously, before KeepAlive has
    // reactivated its launcher on the return to the drawing workspace.
    await nextTick()
    if (!current || route.path !== next[0] || route.query.editor !== next[1]
      || route.query.artwork !== next[2] || route.query.job !== next[3]) return
    opener.value = source
    editorEntry.value++
    await showEditor()
    // Esc, focus leaving the opener, or a failed chunk can cancel a cold open.
    // Release only this in-page entry, never a deep link or a later visit.
    if (current && recentEntry === route.fullPath && !editor.loading.value && !editor.open.value) await closeEditor()
  }, { immediate: true })
  async function showEditor() {
    if (editor.loading.value || editor.open.value) return
    error.value = ''
    editor.host.value = opener.value instanceof HTMLButtonElement ? opener.value.parentElement : null
    await editor.toggle()
    if (!editor.open.value) sourceImage.value = null
  }
  watch([pendingDesktopFileAction, () => route.path, importing, editor.loading, editor.open], ([action, path, loadingImage, opening, open]) => {
    if (action !== 'edit-image' || path !== '/prompt-builder' || loadingImage || opening || open) return
    const [file] = takeDesktopFiles(action)
    if (!file) return
    opener.value = document.activeElement instanceof HTMLElement ? document.activeElement : null
    sourceImage.value = file
    void showEditor()
  }, { immediate: true, flush: 'post' })
  async function selectEngine(engine: DrawingEngine) {
    error.value = ''
    try {
      const failure = await router.push({ path: '/prompt-builder', query: engine === 'moss' || engine === 'qwen' ? { engine } : {} })
      if (failure) error.value = t('engineSwitchPending')
    } catch (cause) { error.value = cause instanceof Error ? cause.message : t('engineSwitchFailed') }
  }
  async function editImage(url: string) {
    if (importing.value || editor.loading.value || editor.open.value) return
    opener.value = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!url) { await showEditor(); return }
    const controller = new AbortController(), owner = imageMediaSession(), location = route.fullPath
    transfer = controller; importing.value = true; error.value = ''
    try {
      const blob = await readDrawingSource(url, undefined, controller.signal)
      controller.signal.throwIfAborted()
      if (imageMediaSession() !== owner || route.fullPath !== location) throw new Error(t('canvasChanged'))
      sourceImage.value = canvasSourceFile(blob)
      await showEditor()
    } catch (cause) {
      if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : t('canvasImageFailed')
    } finally { if (transfer === controller) { transfer = null; importing.value = false } }
  }
  async function closeEditor() {
    editor.update(false); sourceImage.value = null
    if (route.query.editor === 'qwen') {
      const query = { ...route.query }; delete query.editor; delete query.artwork; delete query.job
      await router.replace({ query, hash: route.hash })
    }
  }
  provide(drawingNavigationKey, { mode, selectEngine, editImage, openRecentQwen, importing, openingEditor: editor.loading, error })
  onDeactivated(() => { transfer?.abort(); editor.update(false); sourceImage.value = null })
  onScopeDispose(() => { transfer?.abort(); sourceImage.value = null })
  return { mode, editorPanel: editor.panel, editorOpen: editor.open, editorEntry, sourceImage, opener, closeEditor }
}

// The route shell and primary workspace download in parallel with the catalog.
// PromptDrawingWorkspace reuses these store-owned requests and keeps error UI.
void loadPromptDrawingWorkspace().catch(() => {})
prefetchDrawingResources()
const { editorPanel, editorOpen, editorEntry, sourceImage, opener, closeEditor } = useDrawingWorkspace()
</script>

<template>
  <div class="drawing-workspace">
    <AsyncPanel class="drawing-workspace-panel" :loader="loadPromptDrawingWorkspace" cache-key="director:workspace" skeleton="director" :label="t('studio')">
      <template #default="{ component }"><component :is="component" /></template>
      <template #feedback="{ failed, retried, retry, reload }">
        <ArchiveStatePanel
          v-if="failed"
          class="drawing-workspace-failure"
          kind="error"
          :title="t('studio')"
          :message="asyncPanelText(retried ? 'panelReload' : 'panelLoadFailed', { name: t('studio') })"
        >
          <button class="btn btn-primary" type="button" @click="retried ? reload() : retry()">{{ asyncPanelText(retried ? 'reloadApp' : 'retry') }}</button>
        </ArchiveStatePanel>
        <StudioPageSkeleton v-else variant="director" :label="asyncPanelText('panelOpening', { name: t('studio') })" />
      </template>
    </AsyncPanel>
    <component v-if="editorOpen && editorPanel" :is="editorPanel" :key="editorEntry" :source-image="sourceImage" :opener="opener" @closed="closeEditor" @source-consumed="sourceImage = null" />
  </div>
</template>

<style scoped>
.drawing-workspace { min-width:0; }
.drawing-workspace-panel {
  display:grid;
  min-block-size:clamp(18rem,60dvh,48rem);
}
.drawing-workspace-failure {
  justify-self:center;
  width:min(100%, 40rem);
  min-block-size:inherit;
  margin:0 auto;
}
@media (min-width:1024px) {
  .drawing-workspace-panel {
    min-block-size:calc(100dvh - var(--desktop-chrome-height, 0px) - var(--app-navigation-visible-height, var(--app-navigation-height, 80px)));
  }
}
</style>
