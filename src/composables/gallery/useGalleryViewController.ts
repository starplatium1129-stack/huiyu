import { computed, nextTick, onActivated, onDeactivated, onScopeDispose, reactive, ref, shallowRef, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { useRoute } from 'vue-router'
import type { ArtworkRecord } from '@/types/artwork'
import { useGalleryWorkspace } from '@/composables/gallery/useGalleryWorkspace'
import { useGalleryCollections } from '@/composables/gallery/useGalleryCollections'
import { artworkCharacterIds } from '@/composables/gallery/galleryStorage'
import { useArtworkViewerSurface } from '@/composables/useArtworkViewerSurface'
import { useToast } from '@/composables/useToast'
import { characterParticleTheme } from '@/utils/characterTheme'
import { tComposablesGallery } from '@/i18n/composablesGallery'

type GestureViewerHost = Pick<ReturnType<typeof useGalleryWorkspace>, 'current' | 'viewerIndex' | 'viewerEl' | 'closeBtn' | 'compareMode'>

function useGalleryGestureViewer({ current, viewerIndex, viewerEl, closeBtn, compareMode }: GestureViewerHost) {
  const PhotoSwipeStage = shallowRef<typeof import('@/components/gallery/PhotoSwipeStage.vue')['default'] | null>(null)
  const gestureViewer = ref(false)
  const gestureLoading = ref(false), gestureError = ref(false)
  let gestureRequest = 0
  function cancelGesture() { gestureRequest++; gestureViewer.value = false; gestureLoading.value = false; gestureError.value = false }
  async function failGesture() {
    const focused = document.activeElement, owned = focused?.closest('.photoswipe-stage')
    cancelGesture(); gestureError.value = true
    const request = gestureRequest
    await nextTick()
    if (owned && request === gestureRequest && viewerIndex.value >= 0 && document.activeElement === document.body)
      closeBtn.value?.focus({ preventScroll: true })
  }
  async function toggleGesture() {
    if (gestureViewer.value || gestureLoading.value) { cancelGesture(); return }
    if (viewerIndex.value < 0 || !current.value) return
    const request = ++gestureRequest, id = current.value.id
    // A retry removes its own button; the mode toggle survives every loading state.
    if (gestureError.value) viewerEl.value?.querySelector<HTMLElement>('[data-gesture-toggle]')?.focus({ preventScroll: true })
    gestureLoading.value = true; gestureError.value = false; compareMode.value = false
    const currentRequest = () => request === gestureRequest && viewerIndex.value >= 0 && current.value?.id === id
    try {
      const component = PhotoSwipeStage.value || (await import('@/components/gallery/PhotoSwipeStage.vue')).default
      if (currentRequest()) { PhotoSwipeStage.value = component; gestureViewer.value = true }
    } catch { if (currentRequest()) gestureError.value = true }
    finally { if (currentRequest()) gestureLoading.value = false }
  }
  onScopeDispose(cancelGesture)
  watch(() => current.value?.id, () => { if (gestureLoading.value || gestureError.value) cancelGesture() }, { flush: 'sync' })
  watch(compareMode, value => { if (value) cancelGesture() }, { flush: 'sync' })
  onDeactivated(cancelGesture)
  return { PhotoSwipeStage, gestureViewer, gestureLoading, gestureError, cancelGesture, failGesture, toggleGesture }
}

export function useGalleryViewController() {
  const originalViewer = ref(false)
  const selectionDock = ref<HTMLElement | null>(null)
  const dockActive = ref(true)
  const selectionDockHeight = ref(140)
  useResizeObserver(() => dockActive.value ? selectionDock.value : null, ([entry]) => {
    if (entry && dockActive.value) selectionDockHeight.value = entry.borderBoxSize[0].blockSize
  }, { box: 'border-box' })
  onActivated(() => { dockActive.value = true })
  onDeactivated(() => { dockActive.value = false })

  const workspace = useGalleryWorkspace()
  const gesture = useGalleryGestureViewer(workspace)
  const {
    tagFilter, characterFilter, collectionPreviewItems,
    viewerEl, infoEl, shellEl,
    selectMode, toggleSelectMode,
    trashMode, toggleTrashMode,
    visible, resetGalleryFilters,
    sceneTitle, openViewer, prefetchViewerImage,
    formatDate, stamp,
    pagedVisible,
    viewerIndex, idleMediaSuspended, infoDrawerHidden,
    closeViewer, onViewerClosed,
    compareMode, retryParentImage,
    current, characterName,
    compareOpen,
  } = workspace

  function retryComparisonOriginal(event: MouseEvent) {
    if (event.currentTarget instanceof HTMLElement) {
      event.currentTarget.closest('.viewer-compare-host')?.querySelector<HTMLElement>('[role="slider"]')?.focus({ preventScroll: true })
    }
    void retryParentImage()
  }

  const activeStudioCharacter = computed(() =>
    characterFilter.value === 'nene' || characterFilter.value === 'natsume' ? characterFilter.value : '',
  )

  const displayedCurrent = ref(current.value)
  const displayedIndex = ref(viewerIndex.value)

  function characterAccentOf(item?: typeof displayedCurrent.value): string {
    if (!item) return 'var(--accent)'
    const ids = artworkCharacterIds(item)
    if (ids.includes('nene') && ids.includes('natsume')) return 'var(--accent-violet)'
    const primary = ids[0] || ''
    if (primary === 'nene') return 'var(--nene-violet)'
    if (primary === 'natsume') return 'var(--natsume-amber)'
    if (primary) return characterParticleTheme(primary).accent
    return 'var(--accent)'
  }

  const viewerCharacterStyle = computed(() =>
    displayedCurrent.value ? { '--viewer-char-accent': characterAccentOf(displayedCurrent.value) } : undefined,
  )

  const cardLabels = computed(() => new Map(pagedVisible.value.map(item => [item.id, {
    title: sceneTitle(item.scene, item),
    character: characterName(item.character, item),
    date: formatDate(stamp(item)),
    accent: characterAccentOf(item),
  }])))

  function toggleOriginalViewer() {
    originalViewer.value = !originalViewer.value
    gesture.cancelGesture()
    compareMode.value = false
    void nextTick(() => viewerEl.value?.querySelector<HTMLElement>('.zoomable-image-viewer')?.focus({ preventScroll: true }))
  }

  watch(viewerIndex, (index, previous) => {
    if (index < 0 || previous < 0) gesture.cancelGesture()
    if (index >= 0 && previous < 0) originalViewer.value = false
  }, { flush: 'sync' })

  const viewerSurface = useArtworkViewerSurface({
    active: () => viewerIndex.value >= 0 && !idleMediaSuspended.value,
    imageKey: () => current.value?.id,
    mode: () => `${originalViewer.value}/${compareMode.value}/${gesture.gestureViewer.value}`,
    source: id => {
      const card = shellEl.value?.querySelector<HTMLElement>(`.artwork[data-card-id="${CSS.escape(String(id))}"]`)
      return card?.querySelector<HTMLImageElement>('.artwork-image-hd.is-loaded')
        ?? card?.querySelector<HTMLImageElement>('.artwork-image:not(.artwork-image-hd)') ?? null
    },
  })
  watch(idleMediaSuspended, suspended => viewerSurface.setMediaSuspended(suspended), { flush: 'sync' })

  const route = useRoute()
  const { show: showToast } = useToast()
  let cardOpenRevision = 0
  function cancelCardOpen() { cardOpenRevision++ }
  // The cached gallery retains its cards, but a previous visit no longer owns a modal.
  watch(() => route.path, cancelCardOpen, { flush: 'sync' })
  onDeactivated(cancelCardOpen)
  onScopeDispose(cancelCardOpen)
  async function openFromCard(index: number, event: MouseEvent, ensureReady?: () => Promise<void>) {
    const button = event.currentTarget as HTMLElement
    const item = visible.value[index]
    if (!item) return
    const revision = ++cardOpenRevision
    const current = () => revision === cardOpenRevision && route.name === 'gallery'
      && button.isConnected && !selectMode.value && !trashMode.value && visible.value[index]?.id === item.id
    prefetchViewerImage(item)
    try { await ensureReady?.() }
    catch {
      if (current()) showToast(tComposablesGallery('gvcViewerLoadFailed'), 'warning')
      return
    }
    if (!current()) return
    const sourceImg = button.querySelector<HTMLImageElement>('.artwork-image-hd.is-loaded')
      ?? button.querySelector<HTMLImageElement>('.artwork-image:not(.artwork-image-hd)')
    viewerSurface.captureOrigin(sourceImg, item.id)
    void openViewer(index)
  }

  const collections = useGalleryCollections(workspace)

  // Keep visited panels alive so closing selection or a dialog retains undo and exit state.
  const visitedPanels = reactive({ albums: false, organization: false, editor: false, comparison: false })
  watch([collections.albumsOpen, selectMode, collections.editorOpen, compareOpen], ([albums, organization, editor, comparison]) => {
    if (albums) visitedPanels.albums = true
    if (organization) visitedPanels.organization = true
    if (editor) visitedPanels.editor = true
    if (comparison) visitedPanels.comparison = true
  }, { immediate: true, flush: 'sync' })

  watch(collections.syncPreviews, items => { collectionPreviewItems.value = items }, { immediate: true })

  function showAlbumOverview(section: 'characters' | 'albums') {
    if (selectMode.value) toggleSelectMode()
    if (trashMode.value) toggleTrashMode()
    void collections.showOverview(section)
  }

  function startAlbumSelection() {
    resetGalleryFilters()
    if (trashMode.value) toggleTrashMode()
    if (!selectMode.value) toggleSelectMode()
    void collections.showImages()
  }

  const refinement = ref<{ focusTag: () => void } | null>(null)
  const selectionToggle = ref<HTMLButtonElement | null>(null)

  const favoriteFilter = ref<HTMLButtonElement | null>(null)
  let favoriteFocus: { id: ArtworkRecord['id']; position: number; button: HTMLElement; present: boolean } | undefined
  let favoriteWrites = 0
  onDeactivated(() => { favoriteFocus = undefined })

  async function toggleCardFavorite(item: ArtworkRecord) {
    const button = document.activeElement
    if (!workspace.favoriteOnly.value || !item.favorite || !(button instanceof HTMLElement)
      || !button.matches('[data-card-action="favorite"]:focus-visible')
      || button.closest<HTMLElement>('[data-card-id]')?.dataset.cardId !== String(item.id)) {
      favoriteFocus = undefined
      return workspace.toggleFavorite(item)
    }
    favoriteFocus = { id: item.id, position: pagedVisible.value.findIndex(card => card.id === item.id), button, present: true }
    favoriteWrites++
    try { await workspace.toggleFavorite(item) }
    finally {
      favoriteWrites--
      if (!favoriteWrites) favoriteFocus = undefined
    }
  }

  // Web filtering removes the card optimistically; a paged gallery may wait
  // for a refresh. Observe actual membership, not the timing of the receipt.
  watch(pagedVisible, async cards => {
    const handoff = favoriteFocus
    if (!handoff) return
    const button = document.activeElement
    if (!workspace.favoriteOnly.value || !(button instanceof HTMLElement) || !button.matches(':focus-visible')
      || !shellEl.value?.contains(button)) {
      favoriteFocus = undefined
      return
    }
    const ownsFocus = button === handoff.button
    const present = cards.some(card => card.id === handoff.id)
    const changed = present !== handoff.present
    const transfer = ownsFocus && changed
    handoff.present = present
    // A rollback can also rebuild the row after the user tabbed elsewhere.
    // Preserve their chosen control, never pull them back to the old heart.
    const next = cards[handoff.position] ?? cards[handoff.position - 1]
    const id = transfer ? (present ? handoff.id : next?.id) : button.closest<HTMLElement>('[data-card-id]')?.dataset.cardId
    const action = transfer ? 'favorite' : button.dataset.cardAction
    if (!action) return
    // Never scroll a reader back to a card they already scrolled past.
    const bounds = changed ? button.getBoundingClientRect() : null
    await nextTick()
    if (favoriteFocus !== handoff || !shellEl.value?.isConnected || (!changed && button.isConnected)
      || (document.activeElement !== document.body && document.activeElement !== button)) return
    const selector = `[data-card-id="${CSS.escape(String(id))}"] [data-card-action="${CSS.escape(action)}"]`
    const target = (id === undefined ? null : shellEl.value.querySelector<HTMLElement>(selector)) ?? favoriteFilter.value
    if (!target) return
    if (ownsFocus) handoff.button = target
    target.focus({ preventScroll: true })
    if (bounds && bounds.bottom > 0 && bounds.top < window.innerHeight)
      target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  })

  async function finishSelection() {
    toggleSelectMode()
    await nextTick()
    ;(selectionToggle.value?.disabled ? collections.imageHeading.value : selectionToggle.value)?.focus({ preventScroll: true })
  }

  async function filterByTag(tag: string) {
    closeViewer()
    tagFilter.value = tag
    await nextTick()
    refinement.value?.focusTag()
  }

  watch(() => current.value?.id, async (id, previous) => {
    if (id == null || id === previous || viewerIndex.value < 0) return
    const focused = infoEl.value?.contains(document.activeElement) ? document.activeElement : null
    await nextTick()
    if (current.value?.id !== id || viewerIndex.value < 0 || !infoEl.value?.isConnected) return
    const body = infoEl.value?.querySelector<HTMLElement>('.viewer-info-body')
    body?.scrollTo(0, 0)
    if (focused && !focused.isConnected && !infoDrawerHidden.value && viewerIndex.value >= 0) {
      body?.querySelector<HTMLElement>('.viewer-title')?.focus({ preventScroll: true })
    }
  })

  watch([current, viewerIndex], ([value, index]) => {
    if (value && index >= 0 && visible.value[index]?.id === value.id) {
      displayedCurrent.value = value
      displayedIndex.value = index
    }
  }, { flush: 'sync' })

  function finishViewerClose() {
    onViewerClosed()
    if (viewerIndex.value < 0) {
      displayedCurrent.value = null
      displayedIndex.value = -1
    }
  }

  return {
    workspace,
    gesture,
    collections,
    originalViewer,
    selectionDock,
    selectionDockHeight,
    retryComparisonOriginal,
    activeStudioCharacter,
    viewerCharacterStyle,
    cardLabels,
    toggleOriginalViewer,
    viewerSurface,
    openFromCard,
    visitedPanels,
    showAlbumOverview,
    startAlbumSelection,
    refinement,
    selectionToggle,
    favoriteFilter,
    toggleCardFavorite,
    finishSelection,
    filterByTag,
    displayedCurrent,
    displayedIndex,
    finishViewerClose,
  }
}
