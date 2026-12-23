import { drawingText as t } from '@/i18n/drawing'
import { drawingCastEditorText } from '@/i18n/drawingCastEditor'
import { drawingCastRosterText } from '@/i18n/drawingCastRoster'
import { isMossLayoutInput } from '@/utils/mossLayout'
import type { useDrawingCanvas } from './useNativeDrawing'
import {
  computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch, type Ref,
  shallowRef,
} from 'vue'
import { useEventListener } from '@vueuse/core'
import { cancelFrame, frame } from 'motion'
import { directorPreferences } from '@/storage/directorPreferences'
import { loadAsyncPanel, peekAsyncPanel } from '@/utils/asyncPanelCache'

const loadPopularCharacterPicker = () => import('@/components/popular/PopularCharacterPicker.vue')
const POPULAR_PICKER_CACHE_KEY = 'director:popular-picker'
import { DIRECTOR_LAYOUT_KEY } from '@/utils/storageKeys'
import { confirmAction } from '@/composables/useConfirm'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

const loadDataTools = () => import('@/components/PromptDataTools.vue')

export function useDrawingWorkspaceControls(params: {
  workspace: ReturnType<typeof useDrawingCanvas>
  layoutRoot: Ref<HTMLElement | null>
  stagePanel: Ref<{ playClear: () => void } | null>
  directorLayout: ReturnType<typeof useDirectorLayout>
}) {
  const { workspace, layoutRoot, stagePanel, directorLayout } = params
  const {
    pb,
    native,
    route,
    engineOnline,
    currentBlueprintData,
    selectPopularSource,
    generationBusy,
    animaState,
    drawEngine,
    inspector,
    materialDrawer,
    onClearResult,
    genBarSize,
    generateBlockReason,
  } = workspace

  const canvasSizeManuallySet = ref(false)
  function setCanvasSize(value: string) {
    canvasSizeManuallySet.value = true
    genBarSize.value = value
  }
  const customMossLayout = computed(() => Boolean(native.mossLayout.value || native.usingMossTaskPrompt.value
    || isMossLayoutInput(pb.visualDescription)))
  const animaSizeLimits = computed(() => drawEngine.value === 'anima'
    ? animaState.value.models.find(model => model.id === animaState.value.modelId)?.capabilities?.customSize
    : undefined)
  const getBlueprint = () => currentBlueprintData.value
  const resizeSides = computed(() => pb.focusMode || directorLayout.compact.value ? []
    : (['materials', 'inspector'] as const).filter(side => !directorLayout.collapsed.value[side]))
  const materialsVisible = computed(() => !pb.focusMode && (!directorLayout.desktop.value || !directorLayout.collapsed.value.materials))
  const inspectorVisible = computed(() => !pb.focusMode && (!directorLayout.desktop.value || !directorLayout.collapsed.value.inspector))
  const actionBarDocked = computed(() => directorLayout.desktop.value && inspectorVisible.value)

  const popularSourceState = ref<'idle' | 'loading' | 'failed' | 'empty'>('idle')
  let characterSelection = 0
  function cancelCharacterSelection() {
    characterSelection++
    popularSourceState.value = 'idle'
  }
  // Switching source can clear the studio scene. While waiting, a different
  // tab, edit or route retires the intent, not the catalog read shared by others.
  watch(
    () => popularSourceState.value === 'loading'
      ? [route.fullPath, materialDrawer.value?.activeSection, materialsVisible.value,
          pb.subject, currentBlueprintData.value, generationBusy.value]
      : null,
    (next, previous) => { if (next && previous) cancelCharacterSelection() },
    { flush: 'sync' },
  )
  onDeactivated(cancelCharacterSelection)
  onBeforeUnmount(cancelCharacterSelection)

  async function selectCharacterSource(source: 'studio' | 'popular' | 'none') {
    if (source === 'popular' && (popularSourceState.value === 'loading' || route.path !== '/prompt-builder')) return
    cancelCharacterSelection()
    if (source === 'popular') {
      if (!pb.popularCharacters.length || !peekAsyncPanel(loadPopularCharacterPicker, POPULAR_PICKER_CACHE_KEY)) {
        const request = characterSelection
        popularSourceState.value = 'loading'
        try {
          await Promise.all([pb.loadPopularCatalog(), loadAsyncPanel(loadPopularCharacterPicker, POPULAR_PICKER_CACHE_KEY)])
        } catch {
          if (request === characterSelection) popularSourceState.value = 'failed'
          return
        }
        if (request !== characterSelection) return
        if (!pb.popularCharacters.length) { popularSourceState.value = 'empty'; return }
        popularSourceState.value = 'idle'
      }
    }
    selectPopularSource(source)
  }

  const descriptionInHeader = computed(() => pb.focusMode)
  const exampleEditButton = ref<HTMLButtonElement | null>(null)
  const drawingSetupRoute = computed(() => {
    const requested = route.query.preparedModel
    const model = typeof requested === 'string' ? requested : native.session.value?.form.modelId
    const provider = animaState.value.provider
    const hash = !native.mode.value && provider === 'comfy' ? '#control-comfy'
      : model || provider === 'native' ? '#control-setup' : '#control-inference'
    return { path: '/control', hash, query: model ? { model } : {} }
  })

  const interrogateMode = computed(() => drawEngine.value === 'krea2' || drawEngine.value === 'moss' && pb.isUnbound ? 'caption' : 'tag')
  const interrogateSubjectMode = computed<'free' | 'bound'>(() => pb.isUnbound ? 'free' : 'bound')
  const interrogateAssist = directorPreferences.assist
  const interrogateLayout = computed(() => interrogateAssist.value
    && (drawEngine.value === 'moss' || drawEngine.value === 'anima' && !pb.isUnbound))
  const setInterrogateAssist = directorPreferences.saveAssist

  const drawingHasContent = computed(() => !!(pb.castRequiresNoLora && (drawEngine.value === 'moss' || drawEngine.value === 'anima')
    || pb.visualDescription.trim() || pb.story.trim() || pb.sceneId
    || !pb.referenceInput?.captionInEditor && pb.referenceInput?.caption
    || drawEngine.value === 'moss' && pb.referenceInput?.layout
    || pb.subject.kind === 'popular' && pb.subject.blueprintId || pb.manualTags.size || native.mossLayout.value || native.usingMossTaskPrompt.value))
  const canFillExample = computed(() => workspace.draftReady.value && engineOnline.value && !generationBusy.value
    && !workspace.preparedModelPending.value && !drawingHasContent.value)
  const firstDrawingHint = computed(() => {
    if (!workspace.draftReady.value) return t('restoreStudio')
    if (workspace.preparedModelPending.value) return t('confirmDrawingModel')
    if (!engineOnline.value) return t('firstDrawingNotReady')
    if (drawingHasContent.value && generateBlockReason.value && !generationBusy.value) return generateBlockReason.value
    return drawingHasContent.value ? t('firstDrawingReady') : t('firstDrawingExample')
  })
  async function fillExample(event: MouseEvent) {
    if (!canFillExample.value) return
    const transferFocus = document.activeElement === event.currentTarget
    pb.visualDescription = 'An anime illustration of a young woman sitting by a studio window, warming her hands around an ivory teacup. A soft afternoon beam catches the steam, with books and a small vase in the background. Medium shot, warm natural light.'
    await nextTick()
    if (transferFocus && document.activeElement === document.body) exampleEditButton.value?.focus({ preventScroll: true })
  }

  const currentSceneTitle = computed(() => {
    const subject = pb.subject
    return subject.kind === 'popular'
      ? pb.sceneBlueprints.find(scene => scene.id === subject.blueprintId && scene.characterId === subject.characterId)?.title
      : pb.activeScene?.title
  })
  const activeCharacterId = computed(() => pb.subject.kind === 'popular' ? pb.subject.characterId : pb.char)
  const currentCharacterLabel = computed(() => {
    const subject = pb.subject
    if (subject.kind === 'popular') {
      const found = pb.popularCharacters.find(item => item.id === subject.characterId)
      return found?.displayName || drawingCastEditorText('popular')
    }
    if (pb.castLead?.source === 'custom') return pb.castLead.name || drawingCastRosterText('original')
    if (pb.isUnbound) return drawingCastEditorText('unbound')
    return pb.char === 'natsume' ? drawingCastEditorText('natsumeFull') : pb.char === 'triad' ? drawingCastEditorText('bothStudioNames') : drawingCastEditorText('neneFull')
  })

  const dataToolsComp = shallowRef<Awaited<ReturnType<typeof loadDataTools>>['default']>()
  const dataToolsOpen = ref(false)
  const dataToolsLoading = ref(false)

  async function openDataTools() {
    if (dataToolsLoading.value) return
    if (dataToolsComp.value) {
      dataToolsOpen.value = true
      return
    }
    dataToolsLoading.value = true
    try {
      const mod = await loadDataTools()
      dataToolsComp.value = mod.default
      await nextTick()
      dataToolsOpen.value = true
    } catch {
      pb.flash(tComposablesPrompt('dlDataToolsLoading'))
    } finally {
      dataToolsLoading.value = false
    }
  }
  async function openMaterials(section: string) {
    pb.focusMode = false
    directorLayout.show('materials')
    await nextTick()
    await materialDrawer.value?.selectSection(section)
  }
  async function openRecovery() {
    pb.focusMode = false
    if (directorLayout.desktop.value) directorLayout.show('inspector')
    await nextTick()
    await inspector.value?.selectSection(drawEngine.value === 'sd' ? 'delivery' : 'render', true)
  }
  async function toggleLayout(side: 'materials' | 'inspector') {
    directorLayout.toggle(side)
    await nextTick()
    if (directorLayout.compact.value && side === 'materials' && !directorLayout.collapsed.value.materials)
      layoutRoot.value?.querySelector<HTMLButtonElement>('.material-switch button[aria-selected="true"]')?.focus({ preventScroll: true })
  }
  async function closeCompactMaterials(event: Event) {
    if (!directorLayout.compact.value || directorLayout.collapsed.value.materials || event.defaultPrevented) return
    if (event instanceof KeyboardEvent && (event.isComposing || event.keyCode === 229)) return
    event.preventDefault()
    event.stopPropagation()
    directorLayout.toggle('materials')
    await nextTick()
    document.getElementById('director-materials-toggle')?.focus()
  }
  async function resetLayout() {
    directorLayout.reset()
    if (directorLayout.compact.value) {
      await nextTick()
      document.getElementById('director-materials-toggle')?.focus()
    }
  }

  let descriptionFocusPending = false
  async function editDescription() {
    descriptionFocusPending = true
    await openMaterials('story')
    focusDescription()
  }
  function focusDescription() {
    if (!descriptionFocusPending) return
    const input = layoutRoot.value?.querySelector<HTMLTextAreaElement>('#visualDescription')
    if (!input) return
    descriptionFocusPending = false
    if (!input.getClientRects().length) return
    input?.focus({ preventScroll: true })
    input?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
  }
  async function clearCanvasResult() {
    const source = workspace.displayResultUrl.value
    if (!source || generationBusy.value) return
    if (!workspace.resultArchived.value && !await confirmAction({ title: tComposablesPrompt('dlClearTitle'), message: tComposablesPrompt('dlClearMessage'), confirmLabel: tComposablesPrompt('dlClearConfirm') })) return
    if (source !== workspace.displayResultUrl.value || generationBusy.value || route.path !== '/prompt-builder') return
    stagePanel.value?.playClear()
    onClearResult()
  }

  return {
    canvasSizeManuallySet, setCanvasSize, customMossLayout, animaSizeLimits, getBlueprint,
    resizeSides, materialsVisible, inspectorVisible, actionBarDocked, popularSourceState, selectCharacterSource,
    descriptionInHeader, exampleEditButton, drawingSetupRoute, interrogateMode, interrogateSubjectMode,
    interrogateAssist, interrogateLayout, setInterrogateAssist, canFillExample, firstDrawingHint, fillExample,
    currentSceneTitle, activeCharacterId, currentCharacterLabel, dataToolsComp, dataToolsOpen, dataToolsLoading,
    openDataTools, openMaterials, openRecovery, toggleLayout, closeCompactMaterials, resetLayout,
    editDescription, focusDescription, clearCanvasResult,
  }
}

type Side = 'materials' | 'inspector'
interface LayoutPreference { materials: number | null; inspector: number | null; hideMaterials: boolean; hideInspector: boolean }
const defaults = (): LayoutPreference => ({ materials: null, inspector: null, hideMaterials: false, hideInspector: false })
// Match the gallery's horizontal intent tolerance, within the 16 CSS px resize hit area.
const RESIZE_INTENT_PX = 6
function parseDirectorLayout(raw: string | null): LayoutPreference {
  try {
    const value: unknown = JSON.parse(raw || 'null')
    if (!value || typeof value !== 'object') return defaults()
    const item = value as Record<string, unknown>
    const width = (key: Side) => typeof item[key] === 'number' && Number.isFinite(item[key]) ? Math.max(240, Math.min(560, item[key])) : null
    return { materials: width('materials'), inspector: width('inspector'), hideMaterials: item.hideMaterials === true, hideInspector: item.hideInspector === true }
  } catch { return defaults() }
}

function readPreferences() { return parseDirectorLayout(directorPreferences.layout()) }

/** Remember rail preferences; actual widths always fit the current CSS viewport. */
export function useDirectorLayout(root: Ref<HTMLElement | null>) {
  const preferences = ref(readPreferences())
  // Start at the current viewport, rather than a laptop-sized placeholder that
  // collapses and then reopens the materials rail on wide desktop windows.
  const width = ref(window.innerWidth), viewport = ref(window.innerWidth), dragging = ref<Side | null>(null)
  // Keep narrow laptop viewports compact; 1360px+ (including 1440x900) keeps all three columns usable.
  // Hiding the inspector leaves enough space for materials beside the canvas.
  const compact = computed(() => viewport.value >= 1024 && (viewport.value < 1360 || width.value < 1120) && !preferences.value.hideInspector)
  const compactMaterialsOpen = ref(false)
  watch(compact, async () => {
    // Capture ownership before Vue hides a rail; only that rail may hand off focus.
    const materials = root.value?.querySelector<HTMLElement>('#drawing-materials')
    const active = document.activeElement
    const ownedFocus = active instanceof HTMLElement && materials?.contains(active)
    compactMaterialsOpen.value = false
    if (!ownedFocus) return
    await nextTick()
    if (!observing || !materials?.isConnected || materials.getClientRects().length) return
    const current = document.activeElement
    if (current !== active && current !== document.body) return
    const toggle = root.value?.closest('.pb')?.querySelector<HTMLButtonElement>('#director-materials-toggle')
    if (toggle?.getClientRects().length) toggle.focus({ preventScroll: true })
  })
  let observer: ResizeObserver | null = null
  let observing = false
  const scrollPositions = new Map<HTMLElement, { left: number; top: number }>()
  function forgetRemovedSurfaces() {
    for (const surface of scrollPositions.keys()) {
      if (!root.value?.contains(surface)) scrollPositions.delete(surface)
    }
  }
  // KeepAlive retains the rails, but detaching their DOM can clamp scrollTop.
  // Remember real active scrolls before detachment; hidden layout changes do not
  // replace the reading position, and restoration never animates or delays input.
  useEventListener(root, 'scroll', event => {
    const surface = event.target
    if (observing && surface instanceof HTMLElement) {
      // Replacing panels during a long editing session can detach whole
      // scrolled subtrees without ever deactivating the drawing workspace.
      if (!scrollPositions.has(surface)) forgetRemovedSurfaces()
      scrollPositions.set(surface, { left: surface.scrollLeft, top: surface.scrollTop })
    }
  }, { capture: true })
  let activePointer: { element: HTMLElement; id: number; side: Side; x: number; width: number; preview: number | null } | null = null
  let pendingWidth: number | null = null
  let suppressClick = false, suppressDoubleClick = false
  // Resizing may use spare canvas width, including a compact portrait workspace.
  const available = computed(() => Math.max(0, width.value - 440 - 48))
  // Theme navigation and page framing reduce the actual workspace even before
  // a user resizes either rail. Clamp defaults too, without rewriting preferences.
  function fitWidths(material: number | null, inspector: number | null) {
    const preferredInspector = inspector ?? (viewport.value <= 1520 ? 320 : 368)
    const reserved = preferences.value.hideInspector ? 0 : Math.min(preferredInspector, Math.max(280, available.value - 240))
    const materials = Math.max(240, Math.min(material ?? (viewport.value <= 1520 ? 288 : 336), available.value - reserved))
    return {
      materials,
      inspector: compact.value ? 320 : Math.max(280, Math.min(preferredInspector, available.value - (preferences.value.hideMaterials ? 0 : materials))),
    }
  }
  const settledWidths = computed(() => fitWidths(preferences.value.materials, preferences.value.inspector))
  const materialsWidth = computed(() => settledWidths.value.materials)
  const inspectorWidth = computed(() => settledWidths.value.inspector)
  const collapsed = computed(() => ({ materials: compact.value ? !compactMaterialsOpen.value : preferences.value.hideMaterials, inspector: preferences.value.hideInspector }))
  function paintWidths() {
    if (!root.value) return
    let fit = settledWidths.value
    if (activePointer && activePointer.preview !== null) {
      const { side, preview } = activePointer
      fit = fitWidths(side === 'materials' ? preview : preferences.value.materials, side === 'inspector' ? preview : preferences.value.inspector)
    }
    root.value.style.setProperty('--director-material-width', `${fit.materials}px`)
    root.value.style.setProperty('--director-inspector-width', `${fit.inspector}px`)
    if (activePointer) {
      const handle = activePointer.element
      const value = Math.round(fit[activePointer.side])
      handle.setAttribute('aria-valuenow', String(value))
      handle.setAttribute('aria-valuetext', tComposablesPrompt('dlPixels', { value }))
    }
  }
  watch([root, settledWidths], paintWidths, { flush: 'post' })
  function save() {
    void directorPreferences.saveLayout(preferences.value)
  }
  function measure() {
    if (!observing || !root.value?.isConnected) return
    width.value = root.value.clientWidth || 960; viewport.value = window.innerWidth
  }
  function boundedWidth(side: Side, value: number) {
    const otherSide = side === 'materials' ? 'inspector' : 'materials'
    const other = collapsed.value[otherSide] ? 0 : currentWidth(otherSide)
    return Math.round(Math.max(side === 'materials' ? 240 : 280, Math.min(value, 560, available.value - other)))
  }
  /* compositor-exempt: real rail resizing must reflow text and the canvas.
     Only the active gesture submits widths per frame; existing size limits remain. */
  function applyResize() {
    const value = pendingWidth; pendingWidth = null
    if (!activePointer || value === null) return
    const next = boundedWidth(activePointer.side, value)
    if (activePointer.preview === next) return
    activePointer.preview = next
    paintWidths()
  }
  function finish(event?: PointerEvent) {
    const active = activePointer
    if (!active || (event && active.id !== event.pointerId)) return
    const commit = event?.type === 'pointerup'
    if (commit && event) move(event)
    cancelFrame(applyResize)
    if (commit) applyResize()
    else pendingWidth = null
    const resized = dragging.value !== null
    suppressClick = resized || !commit
    if (commit && active.preview !== null) preferences.value[active.side] = boundedWidth(active.side, active.preview)
    active.preview = null
    paintWidths()
    activePointer = null; dragging.value = null
    if (active.element.hasPointerCapture(active.id)) active.element.releasePointerCapture(active.id)
    if (commit && resized) save()
  }
  function escapeResize(event: KeyboardEvent) {
    if (!activePointer || event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
    event.preventDefault(); event.stopImmediatePropagation()
    finish()
  }
  function click(event: MouseEvent) {
    if (event.detail === 0) return
    // A drag can be either click in a native double-click sequence.
    suppressDoubleClick = suppressClick || (event.detail > 1 && suppressDoubleClick)
    if (suppressClick) { event.preventDefault(); event.stopPropagation() }
  }
  function currentWidth(side: Side) { return side === 'materials' ? materialsWidth.value : inspectorWidth.value }
  function start(side: Side, event: PointerEvent) {
    if (!observing || activePointer || event.button !== 0 || !event.isPrimary) return
    measure()
    const element = event.currentTarget as HTMLElement
    activePointer = { element, id: event.pointerId, side, x: event.clientX, width: currentWidth(side), preview: null }
    suppressClick = false
    element.setPointerCapture(event.pointerId)
    element.focus({ preventScroll: true })
    event.preventDefault()
  }
  function move(event: PointerEvent) {
    const active = activePointer
    if (!active || active.id !== event.pointerId) return
    const distance = event.clientX - active.x
    if (!dragging.value && Math.abs(distance) < RESIZE_INTENT_PX) return
    dragging.value = active.side
    pendingWidth = active.width + distance * (active.side === 'materials' ? 1 : -1)
    frame.update(applyResize)
  }
  function key(side: Side, event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    finish()
    const step = event.shiftKey ? 40 : 10
    const current = currentWidth(side)
    let value: number
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const sign = event.key === 'ArrowRight' ? 1 : -1
      value = current + sign * step * (side === 'materials' ? 1 : -1)
    } else if (event.key === 'Home') value = side === 'materials' ? 240 : 280
    else if (event.key === 'End') value = 560
    else return
    preferences.value[side] = boundedWidth(side, value)
    event.preventDefault(); save()
  }
  function toggle(side: Side) {
    finish()
    if (compact.value && side === 'materials') { compactMaterialsOpen.value = !compactMaterialsOpen.value; return }
    const key = side === 'materials' ? 'hideMaterials' : 'hideInspector'
    preferences.value[key] = !preferences.value[key]; save()
  }
  function show(side: Side) { if (collapsed.value[side]) toggle(side) }
  function reset(event?: MouseEvent) {
    if (event && suppressDoubleClick) { event.preventDefault(); event.stopPropagation(); return }
    finish(); compactMaterialsOpen.value = false; preferences.value = defaults(); save()
  }
  function changed(event: StorageEvent) { if (observing && event.key === DIRECTOR_LAYOUT_KEY && !activePointer) preferences.value = readPreferences() }
  // Workspace size comes from ResizeObserver. Window resize only changes the
  // viewport breakpoint; reading clientWidth here would force layout first.
  useEventListener(window, 'resize', () => { if (observing) viewport.value = window.innerWidth })
  useEventListener(window, 'storage', changed)
  useEventListener(window, 'keydown', escapeResize, { capture: true })
  useEventListener(window, 'blur', () => finish())
  function observe() {
    if (observing) return
    observing = true
    preferences.value = readPreferences()
    // ResizeObserver already supplies the content width; do not force another
    // layout read whenever the workspace height or a rail changes.
    observer ??= new ResizeObserver(entries => {
      if (!observing) return
      const entry = entries.find(item => item.target === root.value)
      if (entry) width.value = entry.contentRect.width
      viewport.value = window.innerWidth
    })
    if (root.value) observer.observe(root.value)
    viewport.value = window.innerWidth
  }
  function stopObserving() {
    observing = false
    forgetRemovedSurfaces()
    finish()
    suppressClick = suppressDoubleClick = false
    observer?.disconnect()
  }
  watch(root, () => {
    observer?.disconnect()
    if (!observing) return
    if (root.value) observer?.observe(root.value)
  })
  onMounted(observe)
  onActivated(() => {
    observe()
    forgetRemovedSurfaces()
    for (const [surface, position] of scrollPositions) {
      surface.scrollLeft = position.left
      surface.scrollTop = position.top
    }
  })
  onDeactivated(stopObserving)
  onBeforeUnmount(() => { stopObserving(); scrollPositions.clear() })
  return { collapsed, compact, dragging, desktop: computed(() => viewport.value >= 1024), materialsWidth, inspectorWidth, start, move, finish, click, key, toggle, show, reset }
}
