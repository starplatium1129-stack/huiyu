import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onScopeDispose, provide, ref, shallowRef, watch, type Component } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { drawingNavigationKey, type DrawingEngine } from './promptPanelBindings'
import { readMangaSource } from '@/composables/manga/mangaImage'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { pendingDesktopFileAction, takeDesktopFiles } from '@/composables/useDesktopFileDrop'

/** Workspace tools initialize only after intent survives their module import. */
export function useDeferredToolLauncher(load: () => Promise<{ default: Component }>, disabled: () => boolean, onError: () => void) {
  const host = ref<HTMLElement | null>(null)
  const panel = shallowRef<Component | null>(null)
  const loading = ref(false), requested = ref(false), open = ref(false)
  let available: Component | null = null, active = true, disposed = false
  watch(disabled, value => { if (value) requested.value = false }, { flush: 'sync' })

  function dismissPending(event: Event) {
    if (!event.composedPath().includes(host.value as HTMLElement)) requested.value = false
  }
  function pendingKey(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
    event.preventDefault(); event.stopPropagation(); requested.value = false
  }
  function stopListening() {
    document.removeEventListener('pointerdown', dismissPending, true)
    document.removeEventListener('focusin', dismissPending, true)
    document.removeEventListener('keydown', pendingKey, true)
  }
  watch([loading, requested], ([pending, wantsOpen]) => {
    stopListening()
    if (!active || !pending || !wantsOpen) return
    document.addEventListener('pointerdown', dismissPending, { capture: true, passive: true })
    document.addEventListener('focusin', dismissPending, true)
    document.addEventListener('keydown', pendingKey, true)
  }, { flush: 'sync' })
  function focusTrigger() { host.value?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true }) }
  async function toggle() {
    if (disabled()) return
    requested.value = !requested.value
    if (loading.value || !requested.value) return
    loading.value = true
    try {
      const component = available ?? (await load()).default
      if (disposed) return
      available = component
      if (!active || !requested.value) return
      const ownedFocus = Boolean(host.value?.contains(document.activeElement))
      panel.value = available
      await nextTick()
      if (!active || disposed) return
      // The ready trigger must own focus before its popover hands off to a dialog.
      if (requested.value || ownedFocus && document.activeElement === document.body) focusTrigger()
      open.value = requested.value
      requested.value = false
    } catch {
      const notify = requested.value && active && !disposed
      requested.value = false
      if (notify) onError()
    } finally { if (!disposed) loading.value = false }
  }
  onActivated(() => { active = true })
  onDeactivated(() => { active = false; requested.value = false; open.value = false; stopListening() })
  onBeforeUnmount(() => { disposed = true; active = false; stopListening() })
  function update(value: boolean) { open.value = value }
  return { host, panel, loading, requested, open, toggle, update }
}

export function useDrawingWorkspace() {
  const route = useRoute(), router = useRouter()
  const mode = computed(() => route.path === '/prompt-builder' && (route.query.engine === 'moss' || route.query.engine === 'qwen') ? route.query.engine : null)
  const sourceImage = shallowRef<File | null>(null), importing = ref(false), error = ref('')
  const editorEntry = ref(0), opener = shallowRef<HTMLElement | null>(null)
  const editor = useDeferredToolLauncher(
    () => import('@/components/director/QwenEditorDialog.vue'),
    () => route.path !== '/prompt-builder',
    () => { error.value = 'Qwen 编辑窗口未能加载，请重试' },
  )
  let transfer: AbortController | null = null
  watch(() => [route.path, route.query.editor, route.query.artwork, route.query.job], (next, previous) => {
    if (route.path !== '/prompt-builder' || route.query.editor !== 'qwen') return
    if (previous?.[0] === route.path && previous?.[1] === 'qwen' && !next.slice(2).some((value, index) => value && value !== previous[index + 2])) return
    opener.value = document.activeElement instanceof HTMLElement ? document.activeElement : null
    editorEntry.value++; void showEditor()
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
      if (failure) error.value = '引擎尚未切换，请重试'
    } catch (cause) { error.value = cause instanceof Error ? cause.message : '引擎切换失败，请重试' }
  }
  async function editImage(url: string) {
    if (importing.value || editor.loading.value || editor.open.value) return
    opener.value = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!url) { await showEditor(); return }
    const controller = new AbortController(), owner = imageMediaSession(), location = route.fullPath
    transfer = controller; importing.value = true; error.value = ''
    try {
      const blob = await readMangaSource(url, undefined, controller.signal)
      controller.signal.throwIfAborted()
      if (imageMediaSession() !== owner || route.fullPath !== location) throw new Error('画布或工作区已变化，请重新选择图片')
      sourceImage.value = new File([blob], '画布图片', { type: blob.type })
      await showEditor()
    } catch (cause) {
      if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : '画布图片未能读取，请重试'
    } finally { if (transfer === controller) { transfer = null; importing.value = false } }
  }
  async function closeEditor() {
    editor.update(false); sourceImage.value = null
    if (route.query.editor === 'qwen') {
      const query = { ...route.query }; delete query.editor; delete query.artwork; delete query.job
      await router.replace({ query })
    }
  }
  provide(drawingNavigationKey, { mode, selectEngine, editImage, importing, openingEditor: editor.loading, error })
  onDeactivated(() => { transfer?.abort(); editor.update(false); sourceImage.value = null })
  onScopeDispose(() => { transfer?.abort(); sourceImage.value = null })
  return { mode, editorPanel: editor.panel, editorOpen: editor.open, editorEntry, sourceImage, opener, closeEditor }
}
