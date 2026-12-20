import { noticesText as t } from '@/i18n/notices'
import { computed, readonly, ref } from 'vue'
import { hostApi } from '@/platform/desktop/hostApi'
import { onDesktopRuntime } from '@/platform/desktop/connection'

interface ZoomBridge { getWindowZoom(): Promise<number>; setWindowZoom(value: number): Promise<number> }
const available = ref(false), zoom = ref(1), zoomFailed = ref(false)
const error = computed(() => zoomFailed.value ? t('zoomNotSaved') : '')
let bridge: ZoomBridge | undefined, requested = 1, saving = false, disposed = false
let installation = 0
const bounded = (value: number) => Math.max(.75, Math.min(2, Math.round(value * 100) / 100))

async function flush() {
  const activeBridge = bridge, generation = installation
  if (saving || !activeBridge || disposed) return
  saving = true
  try {
    while (!disposed && generation === installation) {
      const target = requested
      const actual = await activeBridge.setWindowZoom(target)
      if (disposed || generation !== installation) break
      zoom.value = bounded(actual); zoomFailed.value = false
      if (target === requested) break
    }
  } catch {
    if (!disposed && generation === installation) { requested = zoom.value; zoomFailed.value = true }
  } finally {
    saving = false
    // A replacement installation may have queued its target while this write was pending.
    if (generation !== installation && available.value) void flush()
  }
}
function setZoom(value: number) {
  if (!available.value || !Number.isFinite(value)) return
  requested = bounded(value); void flush()
}
export function useDesktopZoom() { return { available: readonly(available), zoom: readonly(zoom), error: readonly(error), setZoom } }

/** Native WebView zoom only: CSS scaling cannot keep text and hit coordinates correct. */
export function installDesktopZoom() {
  // Presence selects the adapter only; the host authenticates origin and role.
  // Normal browsers do not load the desktop module or change browser shortcuts.
  if (!hostApi()) return () => {}
  const generation = ++installation
  disposed = false
  // Reuse the authenticated window snapshot. An offline start can recover
  // without a second host handshake or issuing another workspace session.
  let attempt = 0
  const stopActivation = onDesktopRuntime(({ connection, bootstrap }) => {
    const current = ++attempt
    if (connection !== 'ready' || !bootstrap?.runtime || bootstrap.windowRole === 'companion') return
    const stale = () => disposed || generation !== installation || current !== attempt
    void import('@/platform/desktop/bootstrap').then(async desktop => {
      if (stale()) return
      const value = await desktop.desktopWindowZoom.getWindowZoom()
      if (stale()) return
      bridge = desktop.desktopWindowZoom
      zoom.value = requested = bounded(value); available.value = true
      stopActivation()
    }).catch(() => {})
  })
  function keydown(event: KeyboardEvent) {
    if (!available.value || event.defaultPrevented || !event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return
    if (!['+', '=', '-', '0'].includes(event.key)) return
    event.preventDefault()
    setZoom(event.key === '0' ? 1 : requested + (event.key === '-' ? -.1 : .1))
  }
  function wheel(event: WheelEvent) {
    if (!available.value || !event.ctrlKey || event.defaultPrevented || !event.deltaY) return
    event.preventDefault(); setZoom(requested + (event.deltaY < 0 ? .1 : -.1))
  }
  document.addEventListener('keydown', keydown)
  document.addEventListener('wheel', wheel, { passive: false })
  return () => {
    stopActivation()
    if (generation === installation) { disposed = true; available.value = false; bridge = undefined }
    document.removeEventListener('keydown', keydown); document.removeEventListener('wheel', wheel)
  }
}
