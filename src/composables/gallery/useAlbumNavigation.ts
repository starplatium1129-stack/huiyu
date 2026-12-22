import { nextTick, onDeactivated, onScopeDispose, ref, watch, type Ref } from 'vue'
import { captureScrollAnchor, restoreScrollAnchor, watchForUserScroll, type ScrollAnchor } from '@/utils/scrollAnchor'
import { cancelSharedCoverFlight, captureSharedCover, playSharedCoverFlight, type SharedCoverSnapshot } from '@/utils/sharedElementFlight'

// Both the panel and the grid translate as they appear. Layout offsets
// exclude those temporary transforms, so repeated switches don't drift.
function coverTop(card: HTMLElement) {
  let top = card.offsetTop
  for (let parent = card.offsetParent; parent instanceof HTMLElement; parent = parent.offsetParent) {
    top += parent.offsetTop + parent.clientTop
  }
  return top
}

/** Both image libraries enter a collection from its cover and return to that same cover. */
export function useAlbumNavigation<T extends string>(selection: Ref<T>, section?: Readonly<Ref<string>>) {
  const albumsOpen = ref(false)
  const albumRoot = ref<HTMLElement | null>(null)
  const imageHeading = ref<HTMLElement | null>(null)
  const albumPositions = new Map<string, { anchor: ScrollAnchor | null; focusedId: string; coverTop?: number }>()
  let imageAnchor: ScrollAnchor | null = null
  let cancelRestore = () => {}
  let stopUserScroll = () => {}
  let revision = 0
  let renderedSection = ''
  let panelReady = !section
  let waitingForPanel = -1

  function cancel() { revision++; cancelRestore(); stopUserScroll(); cancelSharedCoverFlight() }
  function findLeadGridImage() {
    const host = imageHeading.value?.parentElement
    if (!host) return null
    return host.querySelector<HTMLElement>('.sample .sample-image, .gallery-card img, [data-card-id] img')
  }
  function restore(anchor: ScrollAnchor | null, turn: number) {
    if (!anchor) return
    stopUserScroll = watchForUserScroll(cancel)
    let waiting = true
    const finish = () => { waiting = false; stopUserScroll() }
    cancelRestore = restoreScrollAnchor(anchor, {
      immediate: true, shouldContinue: () => revision === turn,
      onRestored: finish, onAbandoned: finish,
    })
    // A deferred restore hasn't issued its instant scroll yet. Stop any smooth
    // trip to the old toolbar now so it can't swallow the reader's first wheel.
    if (waiting && turn === revision) {
      window.scrollTo({ left: window.scrollX, top: window.scrollY, behavior: 'instant' })
    }
  }
  function rememberAlbums(key = section?.value ?? '') {
    // A same-turn reversal can skip rendering the intermediate section.
    // Its saved card must not be overwritten by the still-mounted grid.
    if (!albumsOpen.value || key !== renderedSection) return
    const focused = document.activeElement instanceof HTMLElement
      ? document.activeElement.closest<HTMLElement>('[data-album-id]') : null
    const card = focused && albumRoot.value?.contains(focused) ? focused : null
    const previous = albumPositions.get(key)
    albumPositions.set(key, {
      anchor: captureScrollAnchor(), focusedId: card?.dataset.albumId || previous?.focusedId || '',
      coverTop: card ? coverTop(card) - window.scrollY : previous?.coverTop,
    })
  }
  function albumPanelMounted() {
    panelReady = true
    if (waitingForPanel === revision) void arriveAlbums(revision)
  }
  async function arriveAlbums(turn: number, cover?: SharedCoverSnapshot | null) {
    await nextTick()
    if (turn !== revision) return
    renderedSection = section?.value ?? ''
    const position = albumPositions.get(renderedSection)
    const covers = [...(albumRoot.value?.querySelectorAll<HTMLButtonElement>('[data-album-id]') || [])]
    const selected = covers.find(button => button.dataset.albumId === selection.value)
      ?? covers.find(button => button.dataset.albumId === position?.focusedId)
    if (waitingForPanel === turn) {
      waitingForPanel = -1
      stopUserScroll()
      if (!selected || !albumsOpen.value || document.activeElement !== albumRoot.value) return
    }
    ;(selected || albumRoot.value)?.focus({ preventScroll: true })
    if (!selected) {
      if (panelReady && position?.anchor) restore(position.anchor, turn)
      else albumRoot.value?.scrollIntoView({ block: 'start', behavior: 'instant' })
      // A deep link can open the grid before its lazy panel has arrived.
      // Yield to the reader if they leave, scroll or move focus in the meantime.
      if (!panelReady && selection.value) {
        waitingForPanel = turn
        stopUserScroll = watchForUserScroll(cancel)
      }
      return
    }
    // Keyboard navigation to the section switch can scroll the old grid back
    // to the toolbar. Restore the cover's viewport offset when available, or
    // reveal a new selection from a filter link or smart-album editor.
    const anchor = position?.anchor ?? captureScrollAnchor()
    if (!anchor) return
    const top = coverTop(selected)
    const saved = position && position.focusedId === selected.dataset.albumId ? position.coverTop : undefined
    const height = selected.offsetHeight
    const style = getComputedStyle(selected)
    const inset = (parseFloat(style.getPropertyValue('--desktop-chrome-height')) || 0)
      + (parseFloat(style.getPropertyValue('--app-navigation-visible-height')) || 0)
    const offset = Math.max(inset, Math.min(saved ?? top - anchor.top, window.innerHeight - height))
    let target = Math.max(0, top - offset)
    // Reflow can leave less space after the last row. If the card already
    // fits in the document, don't wait for a footer that will never grow.
    const end = document.documentElement.scrollHeight
    if (top + height <= end) target = Math.min(target, Math.max(0, end - window.innerHeight))
    const destination = { ...anchor, top: target }
    albumPositions.set(renderedSection, { anchor: destination, focusedId: selected.dataset.albumId || '', coverTop: offset })
    restore(destination, turn)
    if (cover) playSharedCoverFlight(cover, selected)
  }
  async function showAlbums() {
    if (albumsOpen.value) return
    const cover = captureSharedCover(findLeadGridImage())
    cancel(); const turn = revision
    imageAnchor = captureScrollAnchor()
    albumsOpen.value = true
    await arriveAlbums(turn, cover)
  }
  async function showImages() {
    if (!albumsOpen.value) return
    cancel(); const turn = revision
    rememberAlbums()
    albumsOpen.value = false
    await nextTick()
    if (turn !== revision) return
    imageHeading.value?.focus({ preventScroll: true })
    restore(imageAnchor, turn)
  }
  async function openAlbum(id: T) {
    const sourceCard = albumRoot.value?.querySelector<HTMLElement>(`[data-album-id="${CSS.escape(id)}"]`)
    const cover = captureSharedCover(sourceCard)
    cancel(); const turn = revision
    rememberAlbums()
    selection.value = id
    albumsOpen.value = false
    imageAnchor = null
    await nextTick()
    if (turn !== revision) return
    imageHeading.value?.focus({ preventScroll: true })
    imageHeading.value?.scrollIntoView({ block: 'start', behavior: 'instant' })
    if (cover) playSharedCoverFlight(cover, findLeadGridImage())
  }
  if (section) watch(section, (_next, previous) => {
    if (!albumsOpen.value) return
    rememberAlbums(previous)
    cancel()
    // Capture the outgoing cards synchronously, but let Vue queue the section
    // render before arriveAlbums waits for the incoming buttons and restores focus.
    const turn = revision
    void nextTick(() => arriveAlbums(turn))
  }, { flush: 'sync' })
  onDeactivated(cancel)
  onScopeDispose(cancel)
  return { albumsOpen, albumRoot, albumPanelMounted, imageHeading, showAlbums, showImages, openAlbum }
}
