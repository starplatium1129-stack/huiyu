/*!
 * Adapted from Magic UI RippleButton to Vue and the atelier motion contract.
 * Source: https://github.com/magicuidesign/magicui/blob/85f97fd27b053339af74ba9dd4ca428ee25989fb/apps/www/registry/magicui/ripple-button.tsx
 * MIT License
 *
 * Copyright (c) Magic UI
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { onActivated, onDeactivated, onMounted, onScopeDispose } from 'vue'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'
import { cssTimeToMilliseconds } from '@/utils/motionPreference'

/** Visual feedback only. Native click, disabled state and keyboard activation stay with the button. */
export function createPressRipple() {
  const active = new Map<HTMLElement, { layer: HTMLElement; animation: Animation }>()
  let release: (() => void) | undefined

  function remove(button: HTMLElement) {
    const ripple = active.get(button)
    if (!ripple) return
    active.delete(button)
    ripple.animation.onfinish = ripple.animation.oncancel = null
    ripple.animation.cancel()
    ripple.layer.remove()
  }
  function clear() { for (const button of active.keys()) remove(button) }
  function preference() { if (document.hidden || prefersReducedMotion()) clear() }
  function start() { release ??= listenMotionChanges(preference) }
  function stop() { clear(); release?.(); release = undefined }
  function play(event: MouseEvent, button: HTMLButtonElement) {
    if (button.matches(':disabled, [aria-disabled="true"], [aria-busy="true"]') || event.detail === 0 || event.button !== 0
      || document.hidden || prefersReducedMotion() || typeof button.animate !== 'function') return
    remove(button)
    const rect = button.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    // Convert the pressed, scaled rect back to local CSS coordinates.
    const x = (event.clientX - rect.left) * button.offsetWidth / rect.width - button.clientLeft
    const y = (event.clientY - rect.top) * button.offsetHeight / rect.height - button.clientTop
    const size = 2 * Math.hypot(Math.max(x, button.clientWidth - x), Math.max(y, button.clientHeight - y))
    const style = getComputedStyle(button)
    const duration = cssTimeToMilliseconds(style.getPropertyValue('--motion-surface'))
    const easing = style.getPropertyValue('--ease-out').trim()
    if (!(duration > 0)) return
    const layer = document.createElement('span')
    layer.className = 'studio-press-ripple-surface'
    layer.setAttribute('aria-hidden', 'true')
    const dot = document.createElement('span')
    dot.className = 'studio-press-ripple-dot'
    Object.assign(dot.style, { width: `${size}px`, height: `${size}px`, left: `${x - size / 2}px`, top: `${y - size / 2}px` })
    layer.append(dot)
    // Build the pulse off-DOM so a failed animation cannot leave a clipped overlay.
    const animation = dot.animate([
      { transform: 'scale(.06)', opacity: .2 },
      { transform: 'scale(1)', opacity: 0 },
    ], { duration, easing: easing || 'ease-out' })
    button.append(layer)
    active.set(button, { layer, animation })
    animation.onfinish = animation.oncancel = () => remove(button)
  }
  return { start, stop, play }
}

export function usePressRipple(enabled: () => boolean = () => true) {
  const ripple = createPressRipple()
  onMounted(ripple.start)
  onActivated(ripple.start)
  onDeactivated(ripple.stop)
  onScopeDispose(ripple.stop)

  return (event: MouseEvent) => {
    if (event.currentTarget instanceof HTMLButtonElement && enabled()) ripple.play(event, event.currentTarget)
  }
}

/** One delegated listener per desktop window; locally styled actions keep their own effect. */
export function installActionPressFeedback() {
  const ripple = createPressRipple()
  function click(event: MouseEvent) {
    if (event.defaultPrevented || !(event.target instanceof Element)) return
    const button = event.target.closest<HTMLButtonElement>('button:is(.btn-primary,.btn-danger):not(.studio-press-ripple)')
    if (button) ripple.play(event, button)
  }
  ripple.start()
  document.addEventListener('click', click, true)
  return () => { document.removeEventListener('click', click, true); ripple.stop() }
}
