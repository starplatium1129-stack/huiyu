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
function createPressRipple() {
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

/**
 * 瞬时冲击帧（Impact Frame）+ 顿帧（Hitstop）：
 * - 仅使用 GPU 合成属性（transform / opacity），严守动效合成器铁律；
 * - 在 prefers-reduced-motion、隐藏标签页或无 WAAPI 环境下静默优雅降级。
 */
export function playImpactFrame(target: HTMLElement, options: { hitstopMs?: number; flashMs?: number } = {}): void {
  if (typeof document === 'undefined' || document.hidden || prefersReducedMotion() || typeof target.animate !== 'function') return
  const hitstopMs = Math.max(0, options.hitstopMs ?? 36)
  const flashMs = Math.max(0, options.flashMs ?? 58)
  // Hitstop：极短顿帧锁定在微压峰值再干脆弹回，提供物理击中感。
  if (hitstopMs > 0) {
    target.animate(
      [
        { transform: 'scale(0.968)', offset: 0 },
        { transform: 'scale(0.968)', offset: 0.32 },
        { transform: 'scale(1.012)', offset: 0.72 },
        { transform: 'scale(1)', offset: 1 },
      ],
      { duration: Math.max(110, hitstopMs * 3.2), easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    )
  }
  // Impact Frame：一帧极短的高对比高光闪烁覆盖层（纯 opacity + transform）。
  if (flashMs > 0) {
    const flash = document.createElement('span')
    flash.className = 'studio-press-ripple-surface'
    flash.setAttribute('aria-hidden', 'true')
    Object.assign(flash.style, {
      background: 'currentColor',
      opacity: '0',
      pointerEvents: 'none',
    })
    const anim = flash.animate(
      [
        { opacity: 0.22, transform: 'scale(0.99)' },
        { opacity: 0.16, transform: 'scale(1)', offset: 0.45 },
        { opacity: 0, transform: 'scale(1.01)' },
      ],
      { duration: flashMs, easing: 'ease-out' },
    )
    target.append(flash)
    const cleanup = () => {
      anim.onfinish = anim.oncancel = null
      flash.remove()
    }
    anim.onfinish = anim.oncancel = cleanup
  }
}

/** One delegated listener per desktop window; locally styled actions keep their own effect. */
export function installActionPressFeedback() {
  const ripple = createPressRipple()
  const primarySelector = 'button:is(.btn-primary,.btn-danger):not(.studio-press-ripple)'
  const tactileSelector = 'button:is([aria-pressed],[data-impact],.artwork-tool,.orbit-action,.toast-action):not(.studio-press-ripple,.btn-primary,.btn-danger)'
  // Perceived Latency：pointerdown 阶段立刻给轻微预压反馈，不等 click 抬手。
  function pointerDown(event: PointerEvent) {
    if (event.defaultPrevented || event.button !== 0 || !(event.target instanceof Element)) return
    if (document.hidden || prefersReducedMotion()) return
    const primary = event.target.closest<HTMLButtonElement>(primarySelector)
    const button = primary ?? event.target.closest<HTMLButtonElement>(tactileSelector)
    if (!button || button.matches(':disabled, [aria-disabled="true"], [aria-busy="true"]') || typeof button.animate !== 'function') return
    button.animate(
      [{ transform: 'scale(1)' }, { transform: primary ? 'scale(0.976)' : 'scale(0.984)' }],
      { duration: 48, easing: 'ease-out' },
    )
  }
  function click(event: MouseEvent) {
    if (event.defaultPrevented || !(event.target instanceof Element)) return
    const primary = event.target.closest<HTMLButtonElement>(primarySelector)
    if (primary) {
      ripple.play(event, primary)
      if (!primary.matches(':disabled, [aria-disabled="true"], [aria-busy="true"]')) {
        playImpactFrame(primary)
      }
      return
    }
    const tactile = event.target.closest<HTMLButtonElement>(tactileSelector)
    if (tactile && !tactile.matches(':disabled, [aria-disabled="true"], [aria-busy="true"]')) {
      playImpactFrame(tactile, { hitstopMs: 22, flashMs: 42 })
    }
  }
  ripple.start()
  document.addEventListener('pointerdown', pointerDown, true)
  document.addEventListener('click', click, true)
  return () => {
    document.removeEventListener('pointerdown', pointerDown, true)
    document.removeEventListener('click', click, true)
    ripple.stop()
  }
}
