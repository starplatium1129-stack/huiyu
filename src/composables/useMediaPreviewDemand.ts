import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, type Ref } from 'vue'
import { observeWindowVisibility } from '@/platform/windowVisibility'

// One observer for an entire batch. Do not renew a paused clip just because
// the last control clicked still holds focus after the user scrolled away.
const previews = new WeakMap<Element, (shown: boolean) => void>()
let observer: IntersectionObserver | undefined

export function useMediaPreviewDemand(container: Ref<HTMLElement | null>, deferred: boolean) {
  const fullscreen = ref(false), onScreen = ref(false), focused = ref(false), windowVisible = ref(false)
  const visible = computed(() => !deferred || (windowVisible.value && (onScreen.value || focused.value)))
  let detach: (() => void) | undefined
  function observe() {
    const target = container.value
    if (detach || !target) return
    const stop = deferred ? observeWindowVisibility(value => { windowVisible.value = value }) : undefined
    const enter = () => { focused.value = true }
    const leave = () => { focused.value = false }
    const hide = () => {
      previews.delete(target)
      observer?.unobserve(target)
      onScreen.value = focused.value = false
    }
    const syncFullscreen = () => {
      const top = document.fullscreenElement
      fullscreen.value = top === target
      if (!deferred) return
      // Fullscreen removes a clip from layout. Ignore intersections that occur
      // behind it, then measure the restored layout afresh on exit.
      if (top && !top.contains(target)) { hide(); return }
      if (typeof IntersectionObserver === 'undefined') { onScreen.value = true; return }
      observer ??= new IntersectionObserver(entries => {
        for (const entry of entries) previews.get(entry.target)?.(entry.isIntersecting)
      })
      previews.set(target, shown => {
        onScreen.value = shown
        if (!shown) focused.value = false
      })
      observer.observe(target)
    }
    if (deferred) {
      target.addEventListener('focusin', enter)
      target.addEventListener('focusout', leave)
    }
    document.addEventListener('fullscreenchange', syncFullscreen)
    syncFullscreen()
    detach = () => {
      stop?.()
      if (deferred) {
        hide()
        target.removeEventListener('focusin', enter)
        target.removeEventListener('focusout', leave)
      }
      document.removeEventListener('fullscreenchange', syncFullscreen)
      windowVisible.value = fullscreen.value = false
      detach = undefined
    }
  }
  onMounted(observe)
  onActivated(observe)
  onDeactivated(() => detach?.())
  onBeforeUnmount(() => detach?.())
  return { visible, fullscreen }
}
