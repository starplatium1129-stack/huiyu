import type { CanvasParticleMotion } from '@/utils/canvasTextureParticles'
import type { GenerationOrbitSurface } from '@/utils/generationPalette'
import { onBeforeUnmount, ref, watch, type Ref } from 'vue'
import { useEventListener, useResizeObserver } from '@vueuse/core'

/** The live orbit owns the wait. Only departing and arriving images need a texture surface. */
export function useCanvasGenerationMotion(host: Ref<HTMLElement | null>, enabled: Readonly<Ref<boolean>>,
  source: () => string, busy: () => boolean, comparing: () => boolean,
  progress: () => number | null, palette: () => readonly string[], resultPalette: () => readonly string[],
  orbit: () => GenerationOrbitSurface | null,
) {
  const active = ref(false)
  let effect: CanvasParticleMotion | null = null
  let startParticles: typeof import('@/utils/canvasTextureParticles')['startCanvasTextureParticles'] | undefined
  let generationSource = ''
  function stop() {
    effect?.stop()
    effect = null
    active.value = false
  }
  function start(image: HTMLImageElement | null) {
    if (!host.value || !enabled.value || comparing() || !startParticles) return null
    effect = startParticles(image, host.value, {
      generation: { progress, palette: palette(), orbit },
      onComplete: () => { effect = null; active.value = false },
    })
    active.value = !!effect
    return effect
  }
  watch([source, busy, enabled], () => {
    if (!startParticles && enabled.value && (source() || busy()))
      void import('@/utils/canvasTextureParticles').then(module => { startParticles = module.startCanvasTextureParticles }).catch(() => {})
  }, { immediate: true })
  watch([source, busy, comparing], ([url, generating, comparison], [previous, wasGenerating]) => {
    if (comparison) { stop(); return }
    if (generating && !wasGenerating) {
      stop()
      generationSource = previous
      const image = host.value?.querySelector<HTMLImageElement>('img.cg-image-target')
      if (image?.complete && image.naturalWidth) start(image)
    } else if (!generating && (wasGenerating ? !url || url === generationSource : url !== previous)) stop()
  })
  watch(enabled, allowed => { if (!allowed) stop() }, { flush: 'sync' })
  useResizeObserver(host, () => effect?.resize())
  onBeforeUnmount(stop)
  function reveal(image: HTMLImageElement, duration: number) {
    return (effect ?? start(null))?.reveal(image, duration, resultPalette()) ?? null
  }
  return { active, reveal, stop }
}

type Dissolve = typeof import('@/utils/canvasDissolve')['startCanvasDissolve']

/** Presentation only: snapshot the displayed pixels without owning the result. */
export function useCanvasClearMotion(
  host: Ref<HTMLElement | null>, enabled: Readonly<Ref<boolean>>, source: () => string, busy: () => boolean, comparing: () => boolean,
) {
  let dissolve: Dissolve | null = null
  let loading = false
  let cleanup: (() => void) | null = null
  let hostWidth = 0
  let captureVersion = 0
  const coveringResult = ref(false)
  function stop() {
    captureVersion++
    const release = cleanup
    cleanup = null
    coveringResult.value = false
    release?.()
  }
  // Keep the pixel algorithm outside the workbench's static bundle, ready before the usual clear click.
  watch(source, url => {
    if (!url || dissolve || loading) return
    loading = true
    void import('@/utils/canvasDissolve').then(module => { dissolve = module.startCanvasDissolve })
      .catch(() => {}).finally(() => { loading = false })
  }, { immediate: true })
  function playClear() {
    if (!source() || busy()) return stop()
    playSnapshot()
  }
  function playSnapshot() {
    stop()
    const root = host.value
    // Comparison has two independently clipped images; never replace it with an incorrect full image.
    if (!root || comparing() || !enabled.value) return
    const image = root.querySelector<HTMLImageElement>('img.cg-image-target')
    if (!image?.complete || !image.naturalWidth) return
    hostWidth = root.getBoundingClientRect().width
    const version = captureVersion
    const lifecycle = {
      onHandoff: () => { if (version === captureVersion) coveringResult.value = false },
      onComplete: () => {
        if (version !== captureVersion) return
        cleanup = null
        coveringResult.value = false
      },
    }
    coveringResult.value = true
    try {
      cleanup = dissolve?.(image, root, 'canvas', lifecycle) ?? fadeSnapshot(image, root, lifecycle)
      coveringResult.value = Boolean(cleanup)
    } catch {
      stop() // A decorative effect must never prevent the synchronous clear action.
    }
  }
  watch([source, busy, comparing], ([url, generating, comparison], [oldUrl]) => {
    if ((url && url !== oldUrl) || comparison || generating) stop()
  }, { flush: 'sync' })
  watch(enabled, allowed => { if (!allowed) stop() }, { flush: 'sync' })
  useEventListener(window, 'resize', stop)
  useResizeObserver(host, () => {
    if (cleanup && host.value && Math.abs(host.value.getBoundingClientRect().width - hostWidth) > 1) stop()
  })
  onBeforeUnmount(stop)
  return { playClear, coveringResult }
}

/** A tainted canvas can still be displayed; never read pixels or alter CORS for the fallback. */
function fadeSnapshot(image: HTMLImageElement, host: HTMLElement,
  lifecycle: { onHandoff: () => void; onComplete: () => void }): (() => void) | null {
  const rect = image.getBoundingClientRect(), parent = host.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) return null
  const canvas = document.createElement('canvas')
  const ratio = Math.min(1, 1024 / Math.max(rect.width, rect.height), Math.sqrt(600_000 / (rect.width * rect.height)))
  canvas.width = Math.max(1, Math.floor(rect.width * ratio))
  canvas.height = Math.max(1, Math.floor(rect.height * ratio))
  let animation: Animation | null = null
  let disposed = false
  const release = () => {
    if (disposed) return
    disposed = true
    animation?.cancel(); animation = null
    canvas.remove(); canvas.width = canvas.height = 0
    lifecycle.onComplete()
  }
  try {
    const context = canvas.getContext('2d')
    if (!context || typeof canvas.animate !== 'function') { release(); return null }
    const fit = Math.min(canvas.width / image.naturalWidth, canvas.height / image.naturalHeight)
    const width = image.naturalWidth * fit, height = image.naturalHeight * fit
    context.drawImage(image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height)
    canvas.setAttribute('aria-hidden', 'true')
    canvas.className = 'canvas-clear-fallback'
    Object.assign(canvas.style, {
      position: 'absolute', pointerEvents: 'none', zIndex: '2',
      left: `${rect.left - parent.left - host.clientLeft + host.scrollLeft}px`,
      top: `${rect.top - parent.top - host.clientTop + host.scrollTop}px`,
      width: `${rect.width}px`, height: `${rect.height}px`,
    })
    host.append(canvas)
    const opacity = Number.parseFloat(getComputedStyle(image).opacity)
    const style = getComputedStyle(host), time = style.getPropertyValue('--motion-surface').trim()
    const duration = Number.parseFloat(time) * (time.endsWith('ms') ? 1 : 1000)
    // The snapshot owns the cleared pixels until its real completion. Neither
    // business state nor handoff waits for a timer guessing the animation end.
    animation = canvas.animate([{ opacity: Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : 1 }, { opacity: 0 }], { duration, easing:style.getPropertyValue('--ease-out').trim(), fill: 'forwards' })
    void animation.finished.then(release, release)
    return release
  } catch { release(); return null }
}
