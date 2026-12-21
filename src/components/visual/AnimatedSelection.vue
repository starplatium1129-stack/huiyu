<template>
  <span
    ref="indicator"
    class="animated-selection tw:absolute tw:[inset:0_auto_auto_0] tw:pointer-events-none tw:[border-radius:var(--selection-radius,_var(--r-md))] tw:[border:1px_solid_var(--glass-edge)] tw:[box-shadow:var(--selection-shadow,_var(--shadow-glass-sm))]"
    :class="{
      'animated-selection--pill': variant === 'pill',
      'animated-selection--underline': variant === 'underline',
      'animated-selection--bookmark': variant === 'bookmark',
      'animated-selection--character': tone === 'character',
    }"
    data-liquid-only
    aria-hidden="true"
  ><span ref="highlight" class="animated-selection-highlight"></span></span>
</template>
<script setup lang="ts">
import { onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue'
import { frame, cancelFrame } from 'motion'
import { createContentSpring, createFluidMotion, SELECTION_SPRING, type ContentSpring } from '@/utils/fluidSpring'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'
import { canUseLiquidGlassMotion } from '@/utils/fluidGlass'

const props = withDefaults(defineProps<{
  target?: string
  stretch?: boolean
  variant?: 'surface' | 'pill' | 'underline' | 'bookmark'
  /** Keep ordinary segmented controls neutral per DESIGN.md; opt into character accent explicitly. */
  tone?: 'neutral' | 'character'
}>(), {
  target: '[aria-pressed="true"], [aria-selected="true"], [aria-checked="true"]',
  stretch: false,
  variant: 'surface',
  tone: 'neutral',
})

const indicator = ref<HTMLElement | null>(null)
const highlight = ref<HTMLElement | null>(null)
let resize: ResizeObserver | undefined
let mutations: MutationObserver | undefined
let fluid: ReturnType<typeof createFluidMotion> | undefined
let underline: ContentSpring | undefined
let stopUnderlineListener: (() => void) | undefined
let settlingScrub = false
let suspended = false
let globalListenersBound = false
type Measurement = { control: HTMLElement; x: number; y: number; width: number; height: number }
let measurement: Measurement | null = null
let destination: Measurement | null = null
const observedControls = new Set<HTMLElement>()
let parent: HTMLElement | null = null
let observing = false
let parentBox = ''
let keyboardInput = false
let liquidMoving = false
let scrubbing = false
let scrubFrame = 0
let suppressOrigin: HTMLElement | null = null
let suppressTimer: ReturnType<typeof setTimeout> | undefined
type ScrubBox = { el: HTMLElement; x: number; y: number; w: number }
type ScrubPose = [x: number, y: number, width: number, height: number, sheen: number, sheenX: number]
let scrubState: {
  id: number
  startX: number
  lastX: number
  lastTime: number
  vx: number
  offset: number
  parentLeft: number
  minX: number
  rightEdge: number
  baseW: number
  baseH: number
  origin: HTMLElement | null
  controls: ScrubBox[]
  hovered: HTMLElement | null
  pose?: ScrubPose
} | null = null

function supportsDropletVariant() {
  return props.variant !== 'underline' && props.variant !== 'bookmark'
}

function setLiquidMoving(next: boolean) {
  if (liquidMoving === next) return
  liquidMoving = next
  // Toggle only the DOM attribute (zero Vue re-render, zero nested SVG backdrop-filter inside .nav-links).
  indicator.value?.toggleAttribute('data-liquid-moving', next)
}

function keyboard(event: KeyboardEvent) {
  // Keep keyboard selection and its painted state together in every group;
  // managed tablists still retain ownership of their own roving focus.
  // Focus and content commit immediately; the decorative spring keeps its
  // current position/velocity through repeated arrow keys and pointer presses.
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  keyboardInput = true
  if (parent && event.target instanceof HTMLButtonElement && parent.contains(event.target)) {
    // Reka tabs with data-orientation own their own roving focus. Plain button groups and custom tablists use roving keys here.
    if (parent.dataset.segmentKeyboard === 'managed' || parent.hasAttribute('data-orientation') || parent.closest('[data-reka-tabs-list]')) return
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']
    if (!keys.includes(event.key)) return
    const buttons = Array.from(parent.querySelectorAll<HTMLButtonElement>('button')).filter(button =>
      !button.disabled && button.getAttribute('aria-disabled') !== 'true' && button.getBoundingClientRect().width > 0
      && (button.parentElement === parent || button.parentElement?.classList.contains('studio-tooltip-anchor') || button.closest('.studio-segments') === parent))
    const index = buttons.indexOf(event.target)
    if (index < 0 || buttons.length <= 1) return
    const rtl = getComputedStyle(parent).direction === 'rtl'
    const previous = event.key === 'ArrowUp' || event.key === (rtl ? 'ArrowRight' : 'ArrowLeft')
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (previous ? -1 : 1) + buttons.length) % buttons.length
    event.preventDefault()
    event.stopPropagation()
    focusSegment(buttons[next])
    buttons[next].click()
    return
  }
}

function focusSegment(button: HTMLButtonElement) {
  button.focus({ preventScroll: true })
  // Scroll only clipped controls, by the missing distance. Native focus scrolling
  // can leave a wrapped row partly outside a short nested viewport.
  for (let ancestor = button.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor === document.scrollingElement) break
    const style = getComputedStyle(ancestor), bounds = ancestor.getBoundingClientRect()
    const box = button.getBoundingClientRect()
    const left = bounds.left + ancestor.clientLeft + (parseFloat(style.scrollPaddingLeft) || 0)
    const top = bounds.top + ancestor.clientTop + (parseFloat(style.scrollPaddingTop) || 0)
    const right = Math.min(bounds.right, bounds.left + ancestor.clientLeft + ancestor.clientWidth) - (parseFloat(style.scrollPaddingRight) || 0)
    const bottom = Math.min(bounds.bottom, bounds.top + ancestor.clientTop + ancestor.clientHeight) - (parseFloat(style.scrollPaddingBottom) || 0)
    const x = /auto|scroll/.test(style.overflowX) ? box.left < left ? box.left - left : Math.max(0, box.right - right) : 0
    const y = /auto|scroll/.test(style.overflowY) ? box.top < top ? box.top - top : Math.max(0, box.bottom - bottom) : 0
    if (x || y) ancestor.scrollBy({ left: x, top: y, behavior: 'instant' })
    // A native top-layer dialog is not clipped by its DOM ancestors behind it.
    if (ancestor instanceof HTMLDialogElement && ancestor.open) return
  }
  const box = button.getBoundingClientRect()
  const style = getComputedStyle(button)
  const margin = parseFloat(style.getPropertyValue('--s-2')) || 0
  const top = margin + (parseFloat(style.getPropertyValue('--desktop-chrome-height')) || 0)
    + (parseFloat(style.getPropertyValue('--app-navigation-visible-height')) || 0)
  const x = box.left < margin ? box.left - margin : Math.max(0, box.right - innerWidth + margin)
  const y = box.top < top ? box.top - top : Math.max(0, box.bottom - innerHeight + margin)
  if (x || y) window.scrollBy({ left: x, top: y, behavior: 'instant' })
}

function stopScrub() {
  cancelAnimationFrame(scrubFrame)
  scrubFrame = 0
  window.removeEventListener('pointermove', onScrubMove)
  window.removeEventListener('pointerup', onScrubEnd)
  window.removeEventListener('pointercancel', onScrubCancel)
  scrubState = null
  scrubbing = false
}
function preventSegmentDrag(event: DragEvent) {
  if (scrubState || scrubbing) event.preventDefault()
}
function onScrubMove(event: PointerEvent) {
  const state = scrubState
  if (!state || event.pointerId !== state.id || !indicator.value) return
  if (!canUseLiquidGlassMotion()) { onScrubCancel(); return }
  const dt = Math.max(1, event.timeStamp - state.lastTime)
  state.vx = .35 * (event.clientX - state.lastX) / dt + .65 * state.vx
  state.lastX = event.clientX
  state.lastTime = event.timeStamp
  if (!scrubbing) {
    if (Math.abs(event.clientX - state.startX) < 6) return
    scrubbing = true
    disposeMotion()
    setLiquidMoving(true)
  }
  const localPointerX = event.clientX - state.parentLeft
  let closest = state.controls.find(box => localPointerX >= box.x && localPointerX <= box.x + box.w)
  if (!closest) {
    closest = state.controls[0]
    let bestDist = Infinity
    for (const box of state.controls) {
      const dist = Math.abs((box.x + box.w / 2) - localPointerX)
      if (dist < bestDist) { bestDist = dist; closest = box }
    }
  }
  state.hovered = closest.el
  const pointerX = localPointerX - state.offset
  const maxX = state.rightEdge - closest.w
  const clampedX = Math.max(state.minX, Math.min(maxX, pointerX))
  const over = pointerX - clampedX
  const rubber = 14 * over / (14 + Math.abs(over))
  const speed = Math.min(1, Math.abs(state.vx) / 1.4)
  const stretchX = 1 + speed * .14
  const squishY = 1 / Math.sqrt(stretchX)
  state.pose = [clampedX + rubber, closest.y, closest.w * 1.04 * stretchX, state.baseH * 1.04 * squishY,
    .24 + speed * .55, Math.sign(state.vx) * speed * 22]
  if (!scrubFrame) scrubFrame = requestAnimationFrame(() => {
    scrubFrame = 0
    if (state.pose) paintScrubPose(state.pose, state.baseW, state.baseH)
  })
}
function paintScrubPose([x, y, width, height, sheen, sheenX]: ScrubPose, baseW: number, baseH: number) {
  if (indicator.value) indicator.value.style.transform = `translate3d(${x}px,${y}px,0) scale(${width / baseW},${height / baseH})`
  if (highlight.value) {
    highlight.value.style.opacity = String(sheen)
    highlight.value.style.transform = `translateX(${sheenX}%)`
  }
}
function clearUnderline() {
  underline?.cancel()
  underline = undefined
  stopUnderlineListener?.()
  stopUnderlineListener = undefined
}
function disposeMotion() {
  clearUnderline()
  fluid?.dispose()
  fluid = undefined
  settlingScrub = false
}
function finishScrubSettle() {
  disposeMotion()
  setLiquidMoving(false)
}
function retargetScrubSettle({ x, y, width, height }: Measurement) {
  const el = indicator.value
  if (!el) return
  el.style.width = width + 'px'
  el.style.height = height + 'px'
  fluid?.to([x, y, width, height, 0, 0], !canUseLiquidGlassMotion(), finishScrubSettle)
}
function settleIndicatorFromScrub(pose: ScrubPose) {
  if (!destination || document.hidden || !canUseLiquidGlassMotion()) {
    snapIndicatorToDestination()
    return
  }
  settlingScrub = true
  fluid = createFluidMotion(pose, values => {
    if (destination) paintScrubPose(values as ScrubPose, destination.width, destination.height)
  }, SELECTION_SPRING.frequency, SELECTION_SPRING.damping)
  retargetScrubSettle(destination)
}
function snapIndicatorToDestination() {
  setLiquidMoving(false)
  if (destination && indicator.value) {
    indicator.value.style.width = destination.width + 'px'
    indicator.value.style.height = destination.height + 'px'
    paintScrubPose([destination.x, destination.y, destination.width, destination.height, 0, 0], destination.width, destination.height)
  }
}
function onScrubEnd(event: PointerEvent) {
  if (!scrubState || event.pointerId !== scrubState.id) return
  const { hovered, origin, pose } = scrubState
  stopScrub()
  if (!pose) return
  const current = selectedElement()
  if (hovered && hovered !== current) {
    // Dispatch the target click BEFORE arming origin click suppression so we never
    // swallow our own programmatic commit; only a stray trailing click on origin is blocked.
    hovered.focus({ preventScroll: true })
    hovered.click()
  }
  if (origin && (hovered === current || origin !== hovered)) {
    suppressOrigin = origin
    clearTimeout(suppressTimer)
    suppressTimer = setTimeout(() => { suppressOrigin = null }, 60)
  }
  settleIndicatorFromScrub(pose)
  refreshLayout()
}
function onScrubCancel(event?: PointerEvent) {
  if (event && event.pointerId !== scrubState?.id) return
  const wasScrubbing = scrubbing
  stopScrub()
  if (!wasScrubbing) return
  snapIndicatorToDestination()
}
function onParentClickCapture(event: MouseEvent) {
  if (!suppressOrigin) return
  if (event.target instanceof Node && suppressOrigin.contains(event.target)) {
    suppressOrigin = null
    clearTimeout(suppressTimer)
    event.preventDefault()
    event.stopPropagation()
  }
}
function pointer(event: PointerEvent) {
  keyboardInput = false
  if (event.button !== 0 || scrubState || suspended || !parent || !supportsDropletVariant()) return
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  const isSegments = parent.classList.contains('studio-segments')
  const isNavLinks = parent.classList.contains('nav-links') && props.variant === 'pill'
  if (!isSegments && !isNavLinks) return
  if (!canUseLiquidGlassMotion()) return
  const controlSelector = isNavLinks ? ':scope > a' : 'button, [role="tab"], [role="radio"]'
  const controls = Array.from(parent.querySelectorAll<HTMLElement>(controlSelector)).filter(control =>
    !control.matches(':disabled') && control.getAttribute('aria-disabled') !== 'true' && control.offsetWidth > 0)
  if (controls.length < 2) return
  const current = selectedElement() ?? controls[0]
  const origin = event.target instanceof Element
    ? event.target.closest<HTMLElement>(isNavLinks ? 'a' : 'button, [role="tab"], [role="radio"]')
    : null
  const boxes: ScrubBox[] = controls.map(el => ({ el, x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth }))
  const minX = Math.min(...boxes.map(b => b.x))
  const rightEdge = Math.max(...boxes.map(b => b.x + b.w))
  const rect = parent.getBoundingClientRect()
  const activeBox = boxes.find(b => b.el === current) ?? boxes[0]
  scrubState = {
    id: event.pointerId,
    startX: event.clientX,
    lastX: event.clientX,
    lastTime: event.timeStamp,
    vx: 0,
    offset: Math.max(0, Math.min(activeBox.w, event.clientX - (rect.left + activeBox.x))),
    parentLeft: rect.left,
    minX,
    rightEdge,
    baseW: destination?.width || activeBox.w,
    baseH: destination?.height || activeBox.el.offsetHeight || 1,
    origin,
    controls: boxes,
    hovered: current,
  }
  window.addEventListener('pointermove', onScrubMove, { passive: true })
  window.addEventListener('pointerup', onScrubEnd)
  window.addEventListener('pointercancel', onScrubCancel)
}
function cancelScheduled() {
  cancelFrame(render)
  measurement = destination = null
}
function onVisibilityChange() {
  if (typeof document !== 'undefined' && document.hidden) {
    onScrubCancel()
    if (settlingScrub) snapIndicatorToDestination()
    stopObserving()
    cancelScheduled()
    setLiquidMoving(false)
    disposeMotion()
  } else {
    startObserving()
  }
}
function bindGlobalListeners() {
  if (globalListenersBound) return
  globalListenersBound = true
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('resize', refreshLayout)
  document.fonts?.addEventListener('loadingdone', refreshLayout)
}
function unbindGlobalListeners() {
  if (!globalListenersBound) return
  globalListenersBound = false
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    document.fonts?.removeEventListener('loadingdone', refreshLayout)
  }
  window.removeEventListener('resize', refreshLayout)
}
function startObserving() {
  if (observing || suspended || document.hidden || !parent) return
  observing = true
  resize?.observe(parent)
  observeControls()
  mutations?.observe(parent, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-current', 'aria-pressed', 'aria-selected', 'aria-checked', 'data-state', 'hidden'] })
}
function stopObserving() {
  observing = false
  resize?.disconnect()
  mutations?.disconnect()
  observedControls.clear()
  parentBox = ''
}
function resized(entries: ResizeObserverEntry[]) {
  if (!observing || suspended || document.hidden) return
  const entry = entries.find(entry => entry.target === parent)
  if (entry) {
    const box = `${entry.contentRect.width}:${entry.contentRect.height}`
    const reflowed = parentBox !== '' && parentBox !== box
    parentBox = box
    if (reflowed && !scrubbing) {
      // A row/size change belongs to layout, not selection travel. Snap before
      // the next indicator paint and discard stale spring width/scale.
      cancelScheduled()
      disposeMotion()
    }
  }
  // Sibling resizes can move the selection. Read only the active control after
  // layout, then let all groups share Motion's render phase.
  const control = selectedElement()
  const width = control?.offsetWidth, height = control?.offsetHeight
  measurement = control && width && height
    ? { control, x: control.offsetLeft, y: control.offsetTop, width, height }
    : null
  // Plain underlines are absolute. Start them before this paint without
  // waiting for another frame or moving the tab's focus target.
  if (props.variant === 'underline' && !props.stretch) render()
  else frame.render(render)
}
function observeControls() {
  if (!parent) return
  const controls = new Set(parent.querySelectorAll<HTMLElement>('button, a, [role="tab"], [role="radio"]'))
  const selected = selectedElement()
  if (selected) controls.add(selected)
  for (const control of observedControls) if (!controls.has(control)) {
    resize?.unobserve(control); observedControls.delete(control)
  }
  for (const control of controls) {
    if (!observedControls.has(control)) { observedControls.add(control); resize?.observe(control) }
  }
}
function selectedElement() {
  const selector = props.target
  return parent?.querySelector<HTMLElement>(selector)
    ?? (selector.includes(':scope >') ? parent?.querySelector<HTMLElement>(selector.replace(':scope >', ':scope ')) : null)
}
function refreshLayout() {
  if (!observing || !parent || suspended || document.hidden) return
  // Reordering and breakpoint gap changes can move controls without resizing
  // them. Request a fresh natural-layout delivery instead of reading now.
  resize?.unobserve(parent); resize?.observe(parent)
}
function mutated(records: MutationRecord[]) {
  if (records.some(record => record.type === 'childList')) observeControls()
  refreshLayout()
}
function moveUnderline(el: HTMLElement, from: Measurement | null, to: Measurement) {
  const { x, y, width, height } = to
  // The resting style is also the fallback on interruption or reduced motion.
  el.style.transform = `translate3d(${x}px,${y}px,0)`
  if (!from || from.control === to.control || prefersReducedMotion()) { clearUnderline(); return }
  // The browser interpolates the line. Retarget the same spring so a second
  // selection takes over at the current position and velocity.
  underline ??= createContentSpring(el, [from.x, from.y, from.width, from.height],
    ([left, top, w, h]) => ({
      transform: `translate3d(${left}px,${top}px,0) scale(${w / destination!.width},${h / destination!.height})`,
    }), { frequency: 5, damping: .93 })
  stopUnderlineListener ??= listenMotionChanges(() => {
    if (document.hidden || prefersReducedMotion()) clearUnderline()
  })
  underline.to([x, y, width, height], clearUnderline)
}
function render() {
  const el = indicator.value
  if (!el || suspended || document.hidden) return
  if (!measurement) {
    setLiquidMoving(false)
    disposeMotion()
    destination = null
    el.style.opacity = '0'
    return
  }
  const { x, y, width, height, control } = measurement
  const previous = destination
  destination = measurement
  if (scrubbing) return
  if (previous && previous.x === x && previous.y === y && previous.width === width && previous.height === height) return
  if (settlingScrub) { retargetScrubSettle(destination); return }
  el.style.width = width + 'px'
  el.style.height = height + 'px'
  el.style.opacity = '1'
  if (props.variant === 'underline' && !props.stretch) {
    moveUnderline(el, previous, measurement)
    return
  }
  fluid ??= createFluidMotion([x, y, width, height], ([left, top, width, height]) => {
    if (!destination) return
    const { x: targetX, y: targetY, width: baseWidth, height: baseHeight } = destination
    // Lucian #039 / #043 · MIT (c) 2026 Seokwoooo. Smooth C1 stretch ramp
    // elongates during long leaps and tapers softly to 0 without cusps on overshoot.
    const dx = targetX - left
    const distX = Math.abs(dx)
    const liquid = document.documentElement.dataset.glassMaterial === 'liquid'
    let extension = 0
    let leadingLeft = left
    let squishY = 1
    if ((props.stretch || liquid) && !keyboardInput && distX > 0.5) {
      const ramp = Math.min(1, distX / Math.max(24, baseWidth * 0.6))
      const eased = ramp * ramp * (3 - 2 * ramp)
      extension = Math.min(baseWidth * (liquid ? 0.56 : 0.48), distX * (liquid ? 0.30 : 0.26) * eased)
      leadingLeft = dx < 0 ? left - extension : left
      if (liquid) squishY = 1 - Math.min(0.08, (extension / Math.max(1, baseWidth)) * 0.22)
    }
    el.style.transform = `translate3d(${leadingLeft}px,${top}px,0) scale(${(width + extension) / baseWidth},${(height / baseHeight) * squishY})`
    // Light travels with the existing geometry spring and disappears when settled.
    // No timer, layout read, restarting keyframe or extra animation loop on rapid input.
    const energy = Math.min(1, Math.hypot(dx, targetY - top, (baseWidth - width) * 0.5, (baseHeight - height) * 0.5) / Math.max(40, baseWidth))
    setLiquidMoving(liquid && !keyboardInput && energy > 0.14 && canUseLiquidGlassMotion())
    const light = highlight.value
    if (light) {
      light.style.opacity = String(energy * (liquid ? 0.85 : 0.42))
      light.style.transform = `translate3d(${Math.sign(dx) * energy * (liquid ? 22 : 14)}%,0,0)`
    }
  }, SELECTION_SPRING.frequency, SELECTION_SPRING.damping)
  // Layout changes under the same selection snap. Selecting another control
  // retargets the current spring and preserves its velocity.
  fluid.to([x, y, width, height], !previous || previous.control === control, () => setLiquidMoving(false))
}

onMounted(() => {
  parent = indicator.value?.parentElement ?? null
  if (!parent) return
  resize = new ResizeObserver(resized)
  mutations = new MutationObserver(mutated)
  bindGlobalListeners()
  startObserving()
  parent.addEventListener('keydown', keyboard, true)
  parent.addEventListener('pointerdown', pointer, true)
  parent.addEventListener('click', onParentClickCapture, true)
  parent.addEventListener('dragstart', preventSegmentDrag)
})
onActivated(() => {
  suspended = false
  bindGlobalListeners()
  startObserving()
})
onDeactivated(() => {
  suspended = true
  stopScrub()
  clearTimeout(suppressTimer); suppressOrigin = null
  unbindGlobalListeners()
  stopObserving()
  cancelScheduled()
  setLiquidMoving(false)
  disposeMotion()
})
watch(() => props.target, refreshLayout, { flush: 'post' })
onUnmounted(() => {
  suspended = true
  stopScrub()
  clearTimeout(suppressTimer); suppressOrigin = null
  unbindGlobalListeners()
  stopObserving()
  setLiquidMoving(false)
  disposeMotion()
  cancelScheduled()
  parent?.removeEventListener('keydown', keyboard, true)
  parent?.removeEventListener('pointerdown', pointer, true)
  parent?.removeEventListener('click', onParentClickCapture, true)
  parent?.removeEventListener('dragstart', preventSegmentDrag)
})
</script>
<style>
/* One painted control family across workspaces, independent of glass opt-in. */
html body .studio-segments[role] {
  --selection-radius: var(--r-sm);
  --selection-shadow: inset 0 1px 0 var(--glass-highlight), var(--shadow-sm);
  position: relative;
  isolation: isolate;
  display: flex;
  align-items: stretch;
  gap: var(--s-1);
  padding: var(--s-1);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-surface);
  box-shadow: none;
}
html body .studio-segments[role] > :is(button, a, .studio-tooltip-anchor) { flex: 1 1 auto; min-width: 0; }
html body :is(.appearance-segments, .preferences-tabs).studio-segments[role] > button { flex: 1 1 0; white-space: normal; text-align: center; line-height: 1.3; }
html body .char-source.studio-segments[role] button { white-space: normal; line-height: 1.25; }
html body .studio-segments[role] .animated-selection {
  border-color: var(--border-strong);
  border-radius: var(--selection-radius);
  background: linear-gradient(var(--glass-highlight), transparent), var(--bg-elevated);
  box-shadow: var(--selection-shadow);
}
html body .studio-segments[role] :is(button, a) {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--s-2);
  z-index: var(--z-raised);
  min-width: 0;
  min-height: var(--control-height);
  padding: var(--s-2) var(--s-3);
  border: 1px solid transparent;
  border-radius: var(--selection-radius);
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font: 500 var(--fs-label)/var(--lh-label) var(--font-sans);
  text-decoration: none;
  white-space: nowrap;
  overflow: hidden;
  user-select: none;
  -webkit-user-select: none;
  transition:none;
}
html body .studio-segments[role] :is(button, a) > .studio-control-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
html body :is(.appearance-segments, .preferences-tabs, .char-source).studio-segments[role] :is(button, a) > .studio-control-label { overflow: visible; text-overflow: clip; }
html body .studio-segments--compact[role] :is(button, a) { min-height: var(--control-height-sm); padding: var(--s-1) var(--s-2); }
html body .studio-segments[role] :is(button, a):is([aria-pressed='true'], [aria-selected='true'], [aria-checked='true'], [aria-current='page']) { color: var(--text-primary); background: transparent; border-color: transparent; box-shadow: none; }
html body .studio-segments[role] :is(button, a):hover:not(:disabled):not([aria-disabled='true']) { color: var(--text-primary); background: transparent; }
html body .studio-segments[role] :is(button, a):focus-visible { outline: none; box-shadow: var(--focus-shadow); }
html body .studio-segments[role] :is(button, a):active { transform: none; }
html body .studio-segments[role] :is(button, a):is(:disabled, [aria-disabled='true']) { color: var(--text-disabled); cursor:not-allowed; }
@media (forced-colors: active) {
  html body .studio-segments[role] { background: Canvas; border-color: ButtonText; }
  html body .studio-segments[role] .animated-selection { background: Canvas; border-color: Highlight; box-shadow: none; }
  html body .studio-segments[role] :is(button, a):is([aria-pressed='true'], [aria-selected='true'], [aria-checked='true'], [aria-current='page']) { color: Highlight; }
}
</style>

<style scoped>
.animated-selection {
  opacity: 0;
  overflow: hidden;
  transform-origin: 0 0;
  background: linear-gradient(135deg, var(--glass-highlight), transparent), var(--bg-elevated);
  transition: opacity var(--motion-hover) var(--ease-out);
}
.animated-selection-highlight {
  position: absolute;
  inset: 0 -20%;
  border-radius: inherit;
  opacity: 0;
  background: linear-gradient(105deg, transparent 15%, var(--glass-highlight) 45%, var(--glass-highlight) 65%, transparent 85%);
}
/* Pill variant keeps neutral elevated surface with pill silhouette. */
.animated-selection.animated-selection--pill {
  --selection-radius: var(--r-pill);
  border-radius: var(--r-pill);
}
/* The same geometry spring can travel beneath labels without painting a panel. */
.animated-selection.animated-selection--underline { z-index: var(--z-raised); border: 0; border-radius: 0; box-shadow: none; background: none; }
.animated-selection--underline::after { content: ''; position: absolute; inset: auto 0 0; height: 2px; border-radius: var(--r-pill); background: var(--selection-ink, var(--text-primary)); }
.animated-selection--underline .animated-selection-highlight { display: none; }
/* Artbook bookmark variant: neutral tactile tab with soft top sheen and slim cloth-ribbon marker. */
.animated-selection.animated-selection--bookmark {
  --selection-radius: var(--r-sm);
  border-color: var(--border-strong);
  border-radius: var(--selection-radius);
  background: linear-gradient(180deg, var(--glass-highlight) 0%, transparent 56%), color-mix(in srgb, var(--bg-elevated) 92%, transparent);
  box-shadow: inset 0 1px 0 var(--glass-highlight), var(--shadow-sm);
}
.animated-selection--bookmark::before {
  content: '';
  position: absolute;
  inset: 0 14% auto;
  height: 1px;
  pointer-events: none;
  background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--selection-ink, var(--text-primary)) 34%, var(--glass-highlight)), transparent);
}
.animated-selection--bookmark::after {
  content: '';
  position: absolute;
  inset: auto 24% 2px;
  height: 2.5px;
  border-radius: var(--r-pill);
  background: var(--selection-ink, var(--text-primary));
  opacity: 0.78;
  box-shadow: 0 0 8px color-mix(in srgb, var(--selection-ink, var(--text-primary)) 24%, transparent);
}
/* Explicit opt-in character accent (ordinary segments stay neutral by default). */
.animated-selection.animated-selection--character {
  --selection-ink: var(--character-ink, var(--character-accent, var(--accent)));
}
@media (prefers-reduced-motion: reduce) {
  :root:not([data-motion='full']) .animated-selection { transition: opacity var(--motion-press) var(--ease-out); }
  :root:not([data-motion='full']) .animated-selection-highlight { display: none; }
}
:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .animated-selection {
  transition: opacity var(--motion-press) var(--ease-out);
}
:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .animated-selection-highlight {
  display: none;
}
@media (forced-colors: active) {
  .animated-selection-highlight,
  .animated-selection--bookmark::before { display: none; }
  .animated-selection--underline::after,
  .animated-selection--bookmark::after { background: Highlight; box-shadow: none; }
}
</style>
