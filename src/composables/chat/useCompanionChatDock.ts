import { computed, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import type { CompanionDesktopBridge } from '@/types/desktop'
import { tComposablesCompanionLazy } from '@/i18n/composablesCompanionLazy'

/** A click in the title bar must never persist a change to the window's dock. */
export function useCompanionChatDock(bridge: CompanionDesktopBridge | undefined, visible: Ref<boolean>, report: (message: string) => void) {
  const preference = ref<boolean>()
  const docked = computed(() => preference.value ?? true)
  const docking = ref(false)
  let reading: Promise<void> | undefined
  let cancelDrag: (() => void) | undefined
  let alive = true

  onMounted(() => {
    if (!bridge?.getChatDocked) return
    reading = bridge.getChatDocked().then(value => {
      if (alive && reading && typeof value === 'boolean') preference.value = value
    }).catch(() => {}).finally(() => { reading = undefined })
  })
  function cancelWindowDrag() { cancelDrag?.() }
  watch(visible, shown => { if (!shown) cancelWindowDrag() }, { flush: 'sync' })
  onBeforeUnmount(() => { alive = false; cancelWindowDrag() })

  async function toggleDock() {
    if (!alive || docking.value || !bridge?.setChatDocked) return
    cancelWindowDrag()
    reading = undefined // A late startup read cannot overwrite an explicit choice.
    docking.value = true
    try {
      const value = await bridge.setChatDocked(!docked.value)
      if (alive) preference.value = value
    } catch { if (alive) report(tComposablesCompanionLazy('dockFailedRetry')) }
    finally { docking.value = false }
  }

  function startWindowDrag(event: PointerEvent) {
    const move = bridge?.startDragging
    if (!move || !alive || !visible.value || docking.value || !event.isPrimary || event.button !== 0
      || event.target instanceof Element && event.target.closest('button, input, select, textarea, a, summary, [role="button"]')) return
    cancelWindowDrag()
    const handle = event.currentTarget as HTMLElement
    const { pointerId, clientX: x, clientY: y } = event
    const width = innerWidth, height = innerHeight
    const grab = { x: x / width, y: y / height }
    const crossed = (e: PointerEvent) => Math.hypot(e.clientX - x, e.clientY - y) >= 4
    const controller = new AbortController()
    const { signal } = controller
    let started = false, waitingForRelease = false
    let released: typeof grab | undefined

    function cancel() {
      controller.abort()
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
      cancelDrag = undefined
    }

    // A quick flick can finish before either IPC reply. Keep the original
    // grab/release points, never a later cursor position from another gesture.
    const handoff = async () => {
      started = true
      waitingForRelease = false
      if (reading) {
        await reading
        if (signal.aborted) return
      }
      docking.value = true
      try {
        if (docked.value) {
          const previous = preference.value
          const value = await bridge.setChatDocked?.(false) ?? false
          if (!alive) return
          preference.value = value
          if (signal.aborted) {
            if (previous && !value && bridge.setChatDocked) preference.value = await bridge.setChatDocked(true)
            return
          }
          if (value) { report(tComposablesCompanionLazy('undockFailedRetry')); return }
        }
        if (!released) {
          const handled = await move({ kind: 'pointer', grab })
          if (handled || signal.aborted) return
          // Windows can observe button-up before the browser receives it.
          if (!released) { waitingForRelease = true; return }
        }
        await move({ kind: 'released', grab, end: released })
      } catch { if (alive) report(tComposablesCompanionLazy('moveChatWindowFailed')) }
      finally {
        docking.value = false
        if (!waitingForRelease) cancel()
      }
    }

    event.preventDefault()
    handle.setPointerCapture(pointerId)
    cancelDrag = cancel
    handle.addEventListener('pointermove', e => {
      if (e.pointerId === pointerId && !started && (e.buttons & 1) && crossed(e)) void handoff()
    }, { signal })
    handle.addEventListener('pointerup', e => {
      if (e.pointerId !== pointerId || released) return
      if (!crossed(e)) { cancel(); return }
      released = { x: e.clientX / width, y: e.clientY / height }
      if (!started || waitingForRelease) void handoff()
    }, { signal })
    const lost = (e: PointerEvent) => { if (e.pointerId === pointerId && !released) cancel() }
    handle.addEventListener('pointercancel', lost, { signal })
    handle.addEventListener('lostpointercapture', lost, { signal })
    window.addEventListener('blur', cancel, { signal })
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); cancel() }
    }, { capture: true, signal })
  }
  return { docked, docking, toggleDock, startWindowDrag, cancelWindowDrag }
}
