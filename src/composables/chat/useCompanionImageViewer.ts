import { onScopeDispose, ref, shallowRef, computed, nextTick, onBeforeUnmount, onMounted, type Ref } from 'vue'
import type { CompanionChatImage } from '@/types/companion'
import { artworkRepository, type ArtworkRepository } from '@/storage/artworkRepository'
import { fetchRuntimeResult } from '@/api/runtimeTasks'
import { isRuntimeResultPath } from '@/application/artwork/taskResultIdentity'
import { onDesktopRuntime } from '@/platform/desktop/runtime'
import { useOriginalImage } from '../useOriginalImage'
import { imageMediaSession as mediaSession } from '@/platform/imageMediaSession'
import { tComposablesCompanionLazy } from '@/i18n/composablesCompanionLazy'

const DRAG_THRESHOLD_PX = 4
const VIEWPORT_PADDING_PX = 8

type DialogPosition = { left: number; top: number }
type DragSession = {
  pointerId: number
  startX: number
  startY: number
  originLeft: number
  originTop: number
  width: number
  height: number
  moved: boolean
}

function chromeTopInset() {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--desktop-chrome-height')
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function clampDialogPosition(left: number, top: number, width: number, height: number): DialogPosition {
  const minLeft = VIEWPORT_PADDING_PX
  const maxLeft = Math.max(minLeft, window.innerWidth - width - VIEWPORT_PADDING_PX)
  const minTop = chromeTopInset() + VIEWPORT_PADDING_PX
  const maxTop = Math.max(minTop, window.innerHeight - height - VIEWPORT_PADDING_PX)
  return {
    left: Math.min(Math.max(left, minLeft), maxLeft),
    top: Math.min(Math.max(top, minTop), maxTop),
  }
}

/**
 * 为原生 `<dialog>` 提供标题栏指针拖拽、方向键微调、视口防出界钳制与双击/按钮居中复位。
 * 拖拽中仅更新 `translate3d` 避免每帧触发布局，释放后提交最终 `left`/`top`。
 */
export function useDraggableDialog(
  dialog: Ref<HTMLDialogElement | null>,
  header: Ref<HTMLElement | null>,
  handle: Ref<HTMLButtonElement | null>,
) {
  const position = ref<DialogPosition | null>(null)
  const dragDelta = ref({ x: 0, y: 0 })
  const isDragging = ref(false)
  const announcement = ref('')
  let session: DragSession | null = null
  let suppressBackdropUntil = 0
  let announcementTimer: number | undefined

  const dialogStyle = computed<Record<string, string>>(() => {
    if (!position.value) return {}
    const style: Record<string, string> = {
      left: `${Math.round(position.value.left)}px`,
      top: `${Math.round(position.value.top)}px`,
    }
    if (isDragging.value && (dragDelta.value.x || dragDelta.value.y)) {
      style.transform = `translate3d(${Math.round(dragDelta.value.x)}px, ${Math.round(dragDelta.value.y)}px, 0)`
    }
    return style
  })

  function announce(text: string) {
    announcement.value = ''
    window.clearTimeout(announcementTimer)
    void nextTick(() => {
      announcement.value = text
      announcementTimer = window.setTimeout(() => { announcement.value = '' }, 1000)
    })
  }

  function reset() {
    session = null
    isDragging.value = false
    dragDelta.value = { x: 0, y: 0 }
    position.value = null
  }

  function recenter() {
    reset()
    announce(tComposablesCompanionLazy('previewCentered'))
  }

  function shouldIgnoreBackdropClick() {
    return isDragging.value || performance.now() < suppressBackdropUntil
  }

  function onPointerDown(event: PointerEvent) {
    if (event.button !== 0 || !dialog.value || !header.value) return
    const control = (event.target as HTMLElement | null)?.closest('button, input, select, textarea, a')
    if (control && control !== handle.value) return
    const rect = dialog.value.getBoundingClientRect()
    session = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originLeft: rect.left,
      originTop: rect.top,
      width: rect.width,
      height: rect.height,
      moved: false,
    }
    header.value.setPointerCapture(event.pointerId)
  }

  function onPointerMove(event: PointerEvent) {
    if (!session || event.pointerId !== session.pointerId) return
    const rawDx = event.clientX - session.startX
    const rawDy = event.clientY - session.startY
    if (!session.moved && Math.hypot(rawDx, rawDy) < DRAG_THRESHOLD_PX) return
    if (!session.moved) {
      session.moved = true
      isDragging.value = true
      if (!position.value) {
        position.value = clampDialogPosition(session.originLeft, session.originTop, session.width, session.height)
      }
    }
    const base = position.value ?? { left: session.originLeft, top: session.originTop }
    const clamped = clampDialogPosition(session.originLeft + rawDx, session.originTop + rawDy, session.width, session.height)
    dragDelta.value = { x: clamped.left - base.left, y: clamped.top - base.top }
  }

  function commitDrag() {
    if (!session) return
    const current = session
    session = null
    if (current.moved && position.value) {
      position.value = clampDialogPosition(
        position.value.left + dragDelta.value.x,
        position.value.top + dragDelta.value.y,
        current.width,
        current.height,
      )
      suppressBackdropUntil = performance.now() + 180
    }
    isDragging.value = false
    dragDelta.value = { x: 0, y: 0 }
  }

  function onPointerEnd(event: PointerEvent) {
    if (!session || event.pointerId !== session.pointerId) return
    if (header.value?.hasPointerCapture(event.pointerId)) {
      header.value.releasePointerCapture(event.pointerId)
    }
    commitDrag()
  }

  function onDoubleClick(event: MouseEvent) {
    const control = (event.target as HTMLElement | null)?.closest('button')
    if (control && control !== handle.value) return
    if (position.value) recenter()
  }

  function onHandleKeydown(event: KeyboardEvent) {
    if (!dialog.value?.open) return
    if (event.key === 'Home') {
      event.preventDefault()
      recenter()
      return
    }
    const step = event.shiftKey ? 64 : 24
    let dx = 0, dy = 0, label = ''
    if (event.key === 'ArrowLeft') { dx = -step; label = tComposablesCompanionLazy('previewMovedLeft') }
    else if (event.key === 'ArrowRight') { dx = step; label = tComposablesCompanionLazy('previewMovedRight') }
    else if (event.key === 'ArrowUp') { dy = -step; label = tComposablesCompanionLazy('previewMovedUp') }
    else if (event.key === 'ArrowDown') { dy = step; label = tComposablesCompanionLazy('previewMovedDown') }
    else return
    event.preventDefault()
    const rect = dialog.value.getBoundingClientRect()
    position.value = clampDialogPosition(rect.left + dx, rect.top + dy, rect.width, rect.height)
    announce(label)
  }

  function onWindowResize() {
    if (!dialog.value?.open || !position.value) return
    const rect = dialog.value.getBoundingClientRect()
    position.value = clampDialogPosition(position.value.left, position.value.top, rect.width, rect.height)
  }

  onMounted(() => window.addEventListener('resize', onWindowResize))
  onBeforeUnmount(() => {
    window.removeEventListener('resize', onWindowResize)
    window.clearTimeout(announcementTimer)
  })

  return {
    position,
    isDragging,
    announcement,
    dialogStyle,
    reset,
    recenter,
    shouldIgnoreBackdropClick,
    onPointerDown,
    onPointerMove,
    onPointerEnd,
    onLostCapture: commitDrag,
    onDoubleClick,
    onHandleKeydown,
  }
}

export const companionImageKey = (image: CompanionChatImage) => JSON.stringify([image.imageId || '', image.path])
const mediaId = (image: CompanionChatImage) => image.imageId || (/^(?:image-|img_|task-)/.test(image.path) ? image.path : '')
/** Message cards retain only derived previews; an open dialog owns one original. */
export function useCompanionImageMedia(isActive: () => boolean, onSessionChange: (ready: boolean) => void) {
  const sources = shallowRef<Record<string, string>>({})
  const failures = shallowRef<Record<string, boolean>>({})
  const thumbnailsLoading = ref(false)
  const original = useOriginalImage()
  const { url: originalUrl, loading: originalLoading, error: originalError, release: releaseOriginal } = original
  const rejectedThumbnails = new Set<string>()
  let thumbnails: AbortController | null = null
  let previewRepository = artworkRepository
  let thumbnailImages: CompanionChatImage[] = [], thumbnailKeys = new Set<string>()
  let disposed = false

  async function readOriginal(image: CompanionChatImage, signal: AbortSignal, repository: ArtworkRepository) {
    signal.throwIfAborted()
    const id = mediaId(image)
    let blob = id ? await repository.getImage(id, signal) : null
    signal.throwIfAborted()
    // A generated task can still own its result after the optional album alias is gone.
    if (!blob && isRuntimeResultPath(image.path)) blob = await fetchRuntimeResult(image.path, signal)
    signal.throwIfAborted()
    if (!blob?.size || !blob.type.startsWith('image/')) throw new Error(tComposablesCompanionLazy('imageTempUnreadable'))
    return blob
  }

  function releaseThumbnails() {
    thumbnails?.abort(); thumbnails = null
    sources.value = {}; failures.value = {}; thumbnailsLoading.value = false
    thumbnailImages = []; thumbnailKeys.clear()
  }
  async function loadThumbnails(images: readonly CompanionChatImage[], retry = false): Promise<void> {
    if (disposed || !isActive()) return
    if (previewRepository !== artworkRepository) { releaseThumbnails(); rejectedThumbnails.clear(); previewRepository = artworkRepository }
    const list = [...new Map(images.map(image => [companionImageKey(image), { ...image }])).values()]
    const keys = new Set(list.map(companionImageKey))
    thumbnailImages = list
    sources.value = Object.fromEntries(Object.entries(sources.value).filter(([key]) => keys.has(key)))
    failures.value = Object.fromEntries(Object.entries(failures.value).filter(([key]) => keys.has(key)))
    for (const key of rejectedThumbnails) if (!keys.has(key)) rejectedThumbnails.delete(key)
    const appendOnly = [...thumbnailKeys].every(key => keys.has(key))
    thumbnailKeys = keys
    if (!retry && thumbnails && appendOnly) return
    thumbnails?.abort(); thumbnails = null; thumbnailsLoading.value = false
    const pending = list.filter(image => !sources.value[companionImageKey(image)] && (retry || !failures.value[companionImageKey(image)]))
    if (!pending.length) return
    const request = new AbortController(), repository = artworkRepository, session = mediaSession()
    thumbnails = request; thumbnailsLoading.value = true
    const current = () => !disposed && isActive() && thumbnails === request && !request.signal.aborted
      && repository === artworkRepository && session === mediaSession()
    try {
      // Serial fallback decoding avoids requesting every full attachment in a message at once.
      for (const image of pending) {
        if (!current()) return
        const key = companionImageKey(image), id = mediaId(image)
        try {
          let thumbnail = id && !rejectedThumbnails.has(key) ? await repository.getThumbnail(id).catch(() => null) : null
          if (!current()) return
          if (!thumbnail?.startsWith('data:image/')) {
            const blob = await readOriginal(image, request.signal, repository)
            if (!current()) return
            const { blobThumbDataUrl } = await import('@/utils/imageThumb')
            if (!current()) return
            thumbnail = await blobThumbDataUrl(blob)
            if (!current()) return
          }
          if (thumbnail?.startsWith('data:image/')) {
            sources.value = { ...sources.value, [key]: thumbnail }
            const remaining = { ...failures.value }; delete remaining[key]; failures.value = remaining
          }
          else failures.value = { ...failures.value, [key]: true }
        } catch {
          if (current()) failures.value = { ...failures.value, [key]: true }
        }
      }
    } finally {
      if (thumbnails === request) {
        thumbnails = null; thumbnailsLoading.value = false
        // Appended images wait for the current serial reader; successful entries stay
        // visible. A replacement authority clears its own old previews on entry.
        if (!disposed && isActive() && !request.signal.aborted
          && session === mediaSession()) await loadThumbnails(thumbnailImages)
      }
    }
  }

  function rejectThumbnail(image: CompanionChatImage) {
    const key = companionImageKey(image), next = { ...sources.value }
    // A syntactically valid cached data URL can still fail decoding. An explicit
    // retry must rebuild this preview instead of reading that same broken value.
    rejectedThumbnails.add(key)
    delete next[key]; sources.value = next
    failures.value = { ...failures.value, [key]: true }
  }

  function loadOriginal(image: CompanionChatImage) {
    const selection = { ...image }
    return original.load({ current: () => !disposed && isActive(), read: (signal, repository) => readOriginal(selection, signal, repository) })
  }
  function originalFailed() {
    if (!originalUrl.value) return
    releaseOriginal()
    originalError.value = tComposablesCompanionLazy('originalDisplayFailed')
  }
  function release() { releaseThumbnails(); releaseOriginal(); rejectedThumbnails.clear() }
  let session = mediaSession()
  const stopRuntime = onDesktopRuntime(state => {
    const next = mediaSession()
    if (next === session) return
    session = next
    release(); onSessionChange(state.connection === 'ready')
  })
  onScopeDispose(() => { disposed = true; stopRuntime(); release() })
  return { sources, failures, thumbnailsLoading, originalUrl, originalLoading, originalError,
    loadThumbnails, rejectThumbnail, loadOriginal, releaseOriginal, originalFailed, release }
}
