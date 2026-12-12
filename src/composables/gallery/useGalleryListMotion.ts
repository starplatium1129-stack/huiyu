import {
  computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, watch, type Ref, ref,
  onUnmounted,
} from 'vue'
import { useVisualActivity } from '@/composables/useVisualActivity'
import type { ArtworkRecord } from '@/types/artwork'
import { createContentSpring, type ContentSpring, type SpringPresentation } from '@/utils/fluidSpring'

export interface GalleryRow<T extends Pick<ArtworkRecord, 'id'> = ArtworkRecord> {
  id: T['id']
  items: T[]
  ratio: number
  fill: number
}
export interface MasonryGroup<T extends Pick<ArtworkRecord, 'id'> = ArtworkRecord> {
  key: string
  rows: GalleryRow<T>[]
}

export function galleryRatio(value: number) { return Number.isFinite(value) && value > 0 ? value : .75 }

/** Equal-height image rows give landscapes proportional width without cropping.
 * Previously painted rows stay together when dimensions resolve or pages append. */
export function buildMasonryGroups<T extends Pick<ArtworkRecord, 'id'> = ArtworkRecord>(
  groups: Array<{ key: string; items: T[] }>,
  ratioOf: (item: T) => number,
  columnCount: number,
  previous: MasonryGroup<T>[] = []
): MasonryGroup<T>[] {
  const target = Math.max(1, columnCount) * .75
  const byKey = new Map<string, MasonryGroup<T>>()
  for (const group of previous) if (!byKey.has(group.key)) byKey.set(group.key, group)
  return groups.map(group => {
    const prior = byKey.get(group.key)
    const current = prior && new Map(group.items.map(item => [item.id, item]))
    const row = (items: T[], stable?: GalleryRow<T>): GalleryRow<T> => {
      const ratio = items.reduce((sum, item) => sum + galleryRatio(ratioOf(item)), 0)
      const fill = ratio >= target * .75 ? 1 : ratio / target
      if (stable?.ratio === ratio && stable.fill === fill && items.every((item, i) => item === stable.items[i])) return stable
      return { id: items[0]!.id, items, ratio, fill }
    }
    const placed = new Set<T['id']>()
    const rows = (prior?.rows ?? []).map(previousRow => row(previousRow.items.map(item => {
      placed.add(item.id)
      return current!.get(item.id)!
    }), previousRow))
    let pending: T[] = [], ratio = 0
    const flush = () => {
      if (pending.length) rows.push(row(pending))
      pending = []; ratio = 0
    }
    for (const item of group.items) {
      if (placed.has(item.id)) continue
      const next = galleryRatio(ratioOf(item))
      if (pending.length && ratio + next > target && Math.abs(target - ratio) <= Math.abs(target - ratio - next)) flush()
      pending.push(item); ratio += next
      if (ratio >= target) flush()
    }
    flush()
    // An image decoded elsewhere must not invalidate this group's virtualizer.
    if (prior && prior.rows.length === rows.length && rows.every((value, index) => value === prior.rows[index])) return prior
    return { key: group.key, rows }
  })
}

/**
 * 响应式列数探测
 */
export function useMasonryColumns(containerRef?: Ref<HTMLElement | null>) {
  const columnCount = ref(4)
  let active = false

  function update(measuredWidth?: number) {
    if (!active) return
    const width = measuredWidth ?? (containerRef ? containerRef.value?.clientWidth ?? 0 : (typeof window !== 'undefined' ? window.innerWidth : 1440))
    // A cached or temporarily hidden wall has no layout width. Retain its last
    // columns instead of rebuilding it against the unrelated window width.
    if (width <= 0) return
    if (width >= 2300) {
      columnCount.value = 6
    } else if (width >= 1800) {
      columnCount.value = 5
    } else if (width >= 1280) {
      columnCount.value = 4
    } else if (width >= 860) {
      columnCount.value = 3
    } else if (width >= 520) {
      columnCount.value = 2
    } else {
      columnCount.value = 1
    }
  }

  let resizeObserver: ResizeObserver | null = null
  const onWindowResize = () => update()

  function start() {
    if (active) return
    active = true
    if (containerRef?.value && typeof ResizeObserver !== 'undefined') {
      // Use layout's delivered geometry on first mount as well as cached returns;
      // reading clientWidth here forces a full layout inside Vue's mount flush.
      resizeObserver = new ResizeObserver(entries => {
        const entry = entries[0]
        if (entry) update(entry.contentRect.width)
      })
      resizeObserver.observe(containerRef.value)
    } else if (typeof window !== 'undefined') {
      update()
      window.addEventListener('resize', onWindowResize, { passive: true })
    }
  }

  function stop() {
    if (!active) return
    active = false
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', onWindowResize)
    }
    if (resizeObserver) {
      resizeObserver.disconnect()
      resizeObserver = null
    }
  }
  if (containerRef) watch(containerRef, () => {
    if (!active) return
    stop()
    start()
  }, { flush: 'post' })
  onMounted(start)
  onActivated(start)
  onDeactivated(stop)
  onUnmounted(stop)

  return {
    columnCount: computed(() => columnCount.value),
    update,
  }
}

type Dissolve = typeof import('@/utils/canvasDissolve')['startCanvasDissolve']
const MAX_DUST_CARDS = 2
const MAX_MOVING_CARDS = 24
const MAX_MEASURED_CARDS = 80

/** One owner for filtered masonry and confirmed deletion; records stay repository-owned. */
export function useGalleryListMotion(
  root: Ref<HTMLElement | null>, items: () => ArtworkRecord[], loading: () => boolean, active: () => boolean,
) {
  const { canAnimate, lowEffects } = useVisualActivity(root)
  let dissolve: Dissolve | null = null
  let revision = 0
  const dust = new Map<string, { stop: () => void; timer: ReturnType<typeof setTimeout> }>()
  const moves = new Map<HTMLElement, ContentSpring>()
  let surface: ContentSpring | null = null
  let handoff: HTMLElement | null = null
  let positions = new Map<string, { rect: DOMRect; state?: SpringPresentation }>()
  let previousIds = new Set<string>()
  let listChanged = false
  let positionTimer: ReturnType<typeof setTimeout> | undefined
  let viewActive = false
  let boundRoot: HTMLElement | null = null
  function stopDust(id: string) {
    const active = dust.get(id)
    if (!active) return
    clearTimeout(active.timer); active.stop(); dust.delete(id)
  }
  function finishHandoff() {
    if (moves.size || surface || positions.size || listChanged) return
    handoff?.removeAttribute('data-list-motion'); handoff = null
  }
  function beginHandoff() {
    const wall = root.value?.querySelector<HTMLElement>('.gallery-wall') ?? null
    if (handoff !== wall) handoff?.removeAttribute('data-list-motion')
    handoff = wall; handoff?.setAttribute('data-list-motion', '')
  }
  function stop() {
    revision++
    for (const id of dust.keys()) stopDust(id)
    for (const animation of moves.values()) animation.cancel()
    surface?.cancel(); surface = null
    moves.clear(); positions.clear(); previousIds.clear(); listChanged = false; clearTimeout(positionTimer)
    finishHandoff()
  }
  onMounted(() => {
    void import('@/utils/canvasDissolve').then(module => { dissolve = module.startCanvasDissolve }).catch(() => {})
  })
  function visibleRect(element: HTMLElement) {
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight
      && rect.right > 0 && rect.left < window.innerWidth ? rect : null
  }
  function cards() {
    return Array.from(root.value?.querySelectorAll<HTMLElement>('.artwork[data-card-id]') ?? []).slice(0, MAX_MEASURED_CARDS)
  }
  function capture(exclude = new Set<string>()) {
    for (const card of cards()) {
      const id = card.dataset.cardId!, rect = visibleRect(card)
      if (rect && !exclude.has(id)) positions.set(id, { rect, state: moves.get(card)?.capture() })
      if (positions.size === MAX_MOVING_CARDS) break
    }
  }
  function onDeleted(ids: Array<string | number>) {
    revision++
    for (const id of dust.keys()) stopDust(id)
    positions.clear(); clearTimeout(positionTimer)
    listChanged = false
    const host = root.value
    if (!viewActive || !host || !active() || !canAnimate.value || lowEffects.value) return
    listChanged = true
    const deleted = new Set(ids.map(String))
    // The wall uses virtual image rows, not a TransitionGroup. Capture only
    // visible survivors and animate their transform after Vue settles the rows.
    capture(deleted)
    beginHandoff()
    previousIds = new Set(items().map(item => String(item.id)))
    for (const card of cards()) {
      const id = card.dataset.cardId!, rect = visibleRect(card)
      if (!rect) continue
      if (!deleted.has(id)) continue
      if (!dissolve || dust.size >= MAX_DUST_CARDS) continue
      const image = card.querySelector<HTMLImageElement>('img.artwork-image-hd.is-loaded')
        ?? card.querySelector<HTMLImageElement>('img.artwork-image:not(.artwork-image-hd)')
      if (!image?.complete || !image.naturalWidth) continue
      // Two compact effects total <=2400 grains and <=1.2MP of retained canvas buffers.
      // Reuse decoded displayed images only; never fetch original artwork for motion.
      const release = dissolve(image, host, 'thumbnail')
      if (!release) continue
      dust.set(id, { stop: release, timer: setTimeout(() => stopDust(id), 800) })
    }
    positionTimer = setTimeout(() => { positions.clear(); listChanged = false; finishHandoff() }, 800)
    const token = revision
    void nextTick(() => { if (token === revision) settle() })
  }
  function settle() {
    if (!viewActive || !active() || loading() || !root.value || !canAnimate.value || lowEffects.value || !positions.size && !listChanged) return
    const previous = positions; positions = new Map(); clearTimeout(positionTimer)
    beginHandoff()
    // Read every visible destination and live transform before cancelling or writing.
    const visible: HTMLElement[] = []
    const targets: Array<{ card: HTMLElement; x: number; y: number; state?: SpringPresentation }> = []
    for (const card of cards()) {
      const before = previous.get(card.dataset.cardId!), after = visibleRect(card)
      if (!after || typeof card.animate !== 'function') continue
      visible.push(card)
      if (!before) {
        if (listChanged && !previousIds.has(card.dataset.cardId!) && targets.length < MAX_MOVING_CARDS) targets.push({ card, x: 0, y: 10 })
        continue
      }
      if (Math.abs(before.rect.width - after.width) > 1) continue
      const live = moves.get(card)?.capture()
      const x = before.rect.left - after.left + (live?.values[0] ?? 0), y = before.rect.top - after.top + (live?.values[1] ?? 0)
      if (Math.abs(x) + Math.abs(y) >= .5 || before.state) targets.push({ card, x, y, state: before.state ?? { values: [0, 0, 1], velocities: [0, 0, 0] } })
    }
    const wall = root.value.querySelector<HTMLElement>('.gallery-wall')
    const wallState = surface?.capture()
    for (const animation of moves.values()) animation.cancel()
    moves.clear(); surface?.cancel(); surface = null
    // Remounted survivors keep their already visible state; the wall owns this change.
    for (const card of visible) card.setAttribute('data-revealed', '')
    // No visible cards to move: a quiet handoff also covers filtered empty states.
    if (listChanged && !targets.length) {
      if (wall && typeof wall.animate === 'function') {
        const animation = createContentSpring(wall, wallState?.values ?? [.96], ([opacity]) => ({ opacity }), { velocities: wallState?.velocities, opacity: 0 })
        surface = animation
        const release = () => { if (surface === animation) surface = null; animation.cancel(); finishHandoff() }
        animation.to([1], release)
      }
    } else for (const { card, x, y, state } of targets.slice(0, MAX_MOVING_CARDS)) {
      try {
        const animation = createContentSpring(card, [x, y, state?.values[2] ?? .8],
          ([x, y, opacity]) => ({ transform: `translate(${x}px, ${y}px)`, opacity }), { velocities: state?.velocities, opacity: 2 })
        moves.set(card, animation)
        const release = () => { if (moves.get(card) === animation) moves.delete(card); animation.cancel(); finishHandoff() }
        animation.to([0, 0, 1], release)
      } catch { /* Instant masonry layout remains correct without animation support. */ }
    }
    listChanged = false; previousIds.clear()
    finishHandoff()
  }
  const ids = computed(() => items().map(item => String(item.id)))
  watch(ids, (next, previous) => {
    // Appending a page retains placement; decoding thumbnails never changes IDs.
    if (next.length === previous.length && previous.every((id, index) => next[index] === id)) return
    if (previous.length && next.length > previous.length && previous.every((id, index) => next[index] === id)) return
    if (!viewActive || !active() || loading() || !canAnimate.value || lowEffects.value || root.value?.closest('[inert], [hidden]')) return
    if (!previous.length && root.value?.dataset.routeEntering === 'true') return
    previousIds = new Set(previous); listChanged = true
    if (!positions.size) capture()
    beginHandoff()
  }, { flush: 'pre' })
  watch([ids, loading], () => {
    if (!viewActive || !active()) return
    // Restoring/reintroducing an ID ends its stale deletion visual immediately.
    if (dust.size) for (const id of ids.value) stopDust(id)
    settle()
  }, { flush: 'post' })
  watch([canAnimate, lowEffects, active], () => { if (!viewActive || !active() || !canAnimate.value || lowEffects.value) stop() }, { flush: 'sync' })
  // A new action invalidates delayed deletion feedback, while retained cards keep
  // their current position/velocity for the next filter's layout.
  function interact() { revision++; for (const id of dust.keys()) stopDust(id) }
  function unbindListeners() {
    if (boundRoot) {
      boundRoot.removeEventListener('pointerdown', interact)
      boundRoot.removeEventListener('keydown', interact)
      boundRoot.removeEventListener('wheel', stop)
      boundRoot = null
    }
    window.removeEventListener('scroll', stop, true)
    window.removeEventListener('resize', stop)
  }
  function bindListeners() {
    if (!viewActive) return
    unbindListeners()
    const el = root.value
    if (el) {
      el.addEventListener('pointerdown', interact, { passive: true })
      el.addEventListener('keydown', interact)
      el.addEventListener('wheel', stop, { passive: true })
      boundRoot = el
    }
    // Album navigation restores scroll/focus in the same frame as its arrival.
    window.addEventListener('scroll', stop, { passive: true, capture: true })
    window.addEventListener('resize', stop, { passive: true })
  }
  function activate() {
    if (viewActive) return
    viewActive = true
    bindListeners()
  }
  function deactivate() {
    viewActive = false
    unbindListeners()
    stop()
  }
  watch(root, () => { if (viewActive) bindListeners() }, { flush: 'post' })
  onMounted(activate)
  onActivated(activate)
  onDeactivated(deactivate)
  onBeforeUnmount(deactivate)
  // Bind success feedback to the interaction that requested deletion. Leaving,
  // scrolling or another interaction invalidates it even if storage finishes later.
  function forAction() {
    const token = revision
    return (ids: Array<string | number>) => { if (token === revision) onDeleted(ids) }
  }
  return { onDeleted, forAction, stop }
}
