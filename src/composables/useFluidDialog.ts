import { onBeforeUnmount, onDeactivated, type Ref } from 'vue'
import { createFluidSurface, useFluidSurface } from './useFluidSurface'
import { prepareNativeModal } from './useFocusTrap'
import { cssTimeToMilliseconds, prefersReducedMotion } from '@/utils/motionPreference'
import { acquireOverlayBackdrop } from '@/utils/overlayBackdrop'
import '@/assets/css/fluid-dialog.css'

/** Native close removes the top layer immediately. Lease only its inert picture to the exit motion. */
function createDialogExit(source: HTMLDialogElement, state: { value: number; velocity: number },
  motion = createFluidSurface(undefined, { animatePanel: true })) {
  if (prefersReducedMotion() || document.hidden) return
  const rect = source.getBoundingClientRect(), style = getComputedStyle(source)
  const matrix = new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform)
  const origin = style.transformOrigin.split(' ').map(parseFloat)
  const backdrop = getComputedStyle(source, '::backdrop')
  const layer = document.createElement('div')
  layer.className = 'fluid-dialog-exit'
  layer.inert = true
  layer.setAttribute('aria-hidden', 'true')
  layer.setAttribute('popover', 'manual')
  const scrim = document.createElement('div')
  scrim.className = 'fluid-dialog-exit-scrim'
  scrim.style.background = backdrop.background
  scrim.style.backdropFilter = backdrop.backdropFilter
  const panel = source.cloneNode(true) as HTMLDialogElement
  panel.setAttribute('open', '')
  panel.removeAttribute('data-fluid-dialog')
  const enterX = style.getPropertyValue('--dialog-enter-x').trim()
  const enterY = style.getPropertyValue('--dialog-enter-y').trim()
  panel.style.cssText += `;position:fixed;inset:auto;margin:0;box-sizing:border-box;left:${rect.left - (1 - matrix.a) * origin[0] - matrix.e}px;top:${rect.top - (1 - matrix.d) * origin[1] - matrix.f}px;width:${rect.width / matrix.a}px;height:${rect.height / matrix.d}px;max-width:none;max-height:none;opacity:1;transform:none;transform-origin:${style.transformOrigin};animation:none;transition:none;`
  if (enterX) panel.style.setProperty('--dialog-enter-x', enterX)
  if (enterY) panel.style.setProperty('--dialog-enter-y', enterY)
  source.querySelectorAll('canvas').forEach((canvas, index) => {
    const copy = panel.querySelectorAll('canvas')[index]
    if (copy && canvas.width && canvas.height) {
      copy.width = canvas.width; copy.height = canvas.height; copy.getContext('2d')?.drawImage(canvas, 0, 0)
      const current = getComputedStyle(canvas)
      Object.assign(copy.style, { transform: current.transform, clipPath: current.clipPath, opacity: current.opacity })
    }
  })
  for (const element of [panel, ...panel.querySelectorAll('[id]')]) element.removeAttribute('id')
  layer.append(scrim, panel)
  document.body.append(layer)
  const originals = source.querySelectorAll<HTMLElement>('*')
  panel.querySelectorAll<HTMLElement>('*').forEach((copy, index) => {
    copy.scrollTop = originals[index]?.scrollTop ?? 0
    copy.scrollLeft = originals[index]?.scrollLeft ?? 0
  })
  layer.showPopover?.()
  const fade = scrim.animate([{ opacity: backdrop.opacity }, { opacity: 0 }], {
    duration: cssTimeToMilliseconds(style.getPropertyValue('--motion-control')),
    easing: style.getPropertyValue('--ease-out').trim(), fill: 'both',
  })
  void fade.finished.catch(() => {})
  const cancel = () => { motion.dispose(panel); fade.cancel(); layer.remove() }
  motion.adopt(panel, state)
  motion.leave(panel, cancel)
  return { capture: () => {
    const current = motion.capture(panel)
    return current ? { ...current, backdrop: Number.parseFloat(getComputedStyle(scrim).opacity) } : undefined
  }, cancel }
}

/**
 * 模态弹窗打开期间依靠原生 CSS 滚动隔离（dialog:modal 与 dialog::backdrop
 * 的 overflow:hidden + overscroll-behavior:contain，见 fluid-dialog.css），
 * 不再改写 html 的 overflow / scrollbar-gutter，避免弹窗遮罩右侧露出空白滚动条槽、
 * 引起横向跳动或破坏底层 sticky 布局。仅记录打开前坐标以拦截原生 autofocus 误滚。
 */
let modalLocks = 0
let previousScrollX = 0
let previousScrollY = 0
let previousScrollPath = ''
let scrollRevision = 0
const scrollLocation = () => `${window.location.pathname}${window.location.search}${window.location.hash}`

function lockPageScroll() {
  scrollRevision++
  if (modalLocks++ > 0) return
  previousScrollX = window.scrollX
  previousScrollY = window.scrollY
  previousScrollPath = scrollLocation()
}

function unlockPageScroll() {
  if (modalLocks === 0) return null
  modalLocks--
  scrollRevision++
  const x = previousScrollX, y = previousScrollY, path = previousScrollPath, revision = scrollRevision
  const restore = () => {
    if (revision !== scrollRevision || scrollLocation() !== path) return
    // Coordinates can still match while native focus has queued smooth scrolling.
    // Cancel that pending trip too, including when another modal holds the lock.
    window.scrollTo({ left: x, top: y, behavior: 'instant' })
  }
  restore()
  // Correct before the first paint and once more after native focus tasks. Every
  // lock/unlock and full SPA location invalidates old corrections.
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => { restore(); window.requestAnimationFrame(restore) })
  }
  return restore
}

/** Native semantics close now; a leased picture carries the reversible exit. */
export function useFluidDialog(dialog: Ref<HTMLDialogElement | null>, imageMotion?: ReturnType<typeof useFluidSurface>) {
  const surface = imageMotion ?? useFluidSurface(undefined, { animatePanel: true })
  let releaseBackdrop: (() => void) | undefined
  let listenerTarget: HTMLDialogElement | null = null
  let returnFocus: HTMLElement | null = null
  let returnLocation = ''
  let restoreAfterClose: (() => void) | null = null
  let exit: ReturnType<typeof createDialogExit>
  /**
   * 原生 close 事件在本轮任务队列末尾派发。`close(() => open())` 这类同轮重开会在
   * 事件到达前重新 showModal，此时弹窗仍然是打开状态，旧事件不能把重开所需持有的
   * 滚动锁释放掉；只有确认当前没有打开的弹窗才解锁。
   */
  function onNativeClose() {
    if ((dialog.value ?? listenerTarget)?.open) return
    releaseScrollLock()
    const target = returnFocus
    returnFocus = null
    if (target?.isConnected && scrollLocation() === returnLocation && !target.closest('[inert], [hidden]')
      && (!modalLocks || target.closest('dialog[open]'))) {
      target.focus({ preventScroll: true })
    } else if (document.activeElement === document.body) {
      const activeDialog = Array.from(document.querySelectorAll<HTMLDialogElement>('dialog[open]'))
        .filter(d => !d.hasAttribute('data-fluid-leaving'))
        .pop()
      const fallback = activeDialog
        ? activeDialog.querySelector<HTMLElement>('button:not([disabled]), [tabindex="0"], input:not([disabled]), a[href]')
        : document.querySelector<HTMLElement>('main [tabindex="0"], main button:not([disabled]), [role="main"] button:not([disabled]), #app header button, nav a.active')
      fallback?.focus({ preventScroll: true })
    }
    // close() invokes this synchronously; the eventual native event may itself
    // follow another focus scroll, so repeat the guarded correction at that event.
    restoreAfterClose?.()
  }
  function trackClose(el: HTMLDialogElement) {
    if (listenerTarget === el) return
    listenerTarget?.removeEventListener('close', onNativeClose)
    el.addEventListener('close', onNativeClose)
    listenerTarget = el
  }
  function releaseScrollLock() {
    if (!releaseBackdrop) return
    releaseBackdrop(); releaseBackdrop = undefined
    restoreAfterClose = unlockPageScroll()
  }
  function open(source: HTMLElement | null = document.activeElement as HTMLElement | null) {
    const el = dialog.value
    if (!el) return
    restoreAfterClose = null
    // Capture the laid-out reading position before changing any dialog styles.
    if (!releaseBackdrop) { lockPageScroll(); releaseBackdrop = acquireOverlayBackdrop() }
    el.setAttribute('data-fluid-dialog', '')
    if (!el.open) {
      returnFocus = source && source !== document.body ? source : null
      returnLocation = scrollLocation()
      const state = exit?.capture()
      exit?.cancel(); exit = undefined
      surface.dispose(el)
      prepareNativeModal(el)
      try { el.showModal() } catch (error) { releaseScrollLock(); throw error }
      // Measure after showModal: a closed native dialog has zero geometry.
      if (state) surface.adopt(el, state)
      // Native autofocus can queue smooth scrolling without changing the current
      // coordinates yet. Always cancel that trip before the first fade frame.
      window.scrollTo({ left: previousScrollX, top: previousScrollY, behavior: 'instant' })
      trackClose(el)
      // Anchor centered modals subtly toward their trigger button (macOS spatial
      // continuity) without dragging large sheets off-center.
      const sourceRect = !el.hasAttribute('data-image-transition') && returnFocus?.isConnected && returnFocus.getClientRects().length
        ? returnFocus.getBoundingClientRect()
        : null
      if (sourceRect && sourceRect.width > 0 && sourceRect.height > 0) {
        const dialogRect = el.getBoundingClientRect()
        const sx = sourceRect.left + sourceRect.width / 2
        const sy = sourceRect.top + sourceRect.height / 2
        const dx = sx - (dialogRect.left + dialogRect.width / 2)
        const dy = sy - (dialogRect.top + dialogRect.height / 2)
        const maxOx = dialogRect.width * 0.34, maxOy = dialogRect.height * 0.34
        const ox = Math.max(-maxOx, Math.min(maxOx, dx * 0.45))
        const oy = Math.max(-maxOy, Math.min(maxOy, dy * 0.45))
        el.style.transformOrigin = `calc(50% + ${ox.toFixed(1)}px) calc(50% + ${oy.toFixed(1)}px)`
        const tx = Math.max(-20, Math.min(20, dx * 0.08))
        const ty = Math.max(-14, Math.min(18, dy * 0.08))
        el.style.setProperty('--dialog-enter-x', `${tx.toFixed(1)}px`)
        el.style.setProperty('--dialog-enter-y', `${ty.toFixed(1)}px`)
      } else {
        el.style.transformOrigin = 'center center'
        el.style.removeProperty('--dialog-enter-x')
        el.style.removeProperty('--dialog-enter-y')
      }
    }
    surface.enter(el, () => {})
  }
  function close(after?: () => void) {
    const el = dialog.value
    if (!el?.open) { releaseScrollLock(); after?.(); return }
    exit?.cancel()
    exit = createDialogExit(el, surface.capture(el) ?? { value: 1, velocity: 0 }, surface)
    surface.dispose(el); el.style.transform = ''; el.style.opacity = ''
    el.style.removeProperty('--dialog-enter-x'); el.style.removeProperty('--dialog-enter-y')
    el.close(); onNativeClose(); after?.()
  }
  function dispose() {
    returnFocus = null
    restoreAfterClose = null
    // 卸载时 Vue 会先把模板 ref 置空，这里回退到实际打开过的那个元素，
    // 否则会留下一个仍处于 open 状态的游离 dialog 和它的 close 监听。
    const el = dialog.value ?? listenerTarget
    if (listenerTarget) { listenerTarget.removeEventListener('close', onNativeClose); listenerTarget = null }
    if (el?.open) {
      exit?.cancel()
      exit = createDialogExit(el, surface.capture(el) ?? { value: 1, velocity: 0 }, surface)
      el.close()
    }
    if (el) surface.dispose(el)
    releaseScrollLock()
    restoreAfterClose = null
  }
  onDeactivated(() => { dispose(); exit?.cancel(); exit = undefined })
  onBeforeUnmount(dispose)
  return { open, close, dispose }
}

/**
 * 判定原生 `<dialog>` 的点击事件是否真正命中背景遮罩（`::backdrop`）。
 * 原生 `<dialog>` 的 padding/border/空白间隙点击时 `event.target` 也是 dialog 元素本身，
 * 必须比对客户端坐标与 boundingClientRect，只有在矩形外部才属于 backdrop。
 */
export function isBackdropClick(event: MouseEvent, dialog: HTMLElement | null): boolean {
  if (!dialog || event.target !== dialog) return false
  const rect = dialog.getBoundingClientRect()
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  )
}
