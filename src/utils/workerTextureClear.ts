import type { ParticleClearCommand, ParticleClearEvent } from '../workers/particleClearProtocol'

interface Lifecycle { onHandoff?: () => void; onComplete?: () => void }
/** Render image-backed clear effects without a main-thread particle RAF. The
 * poster owns the original pixels until the first worker frame is ready. */
export function startWorkerTextureClear(image: HTMLImageElement, host: HTMLElement, lifecycle?: Lifecycle, startMain?: (lifecycle: Lifecycle) => (() => void) | null): (() => void) | null {
  if (typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function' || typeof createImageBitmap !== 'function'
    || typeof HTMLCanvasElement.prototype.transferControlToOffscreen !== 'function' || document.hidden) return null
  if (!image.complete || !image.naturalWidth || !image.naturalHeight) return null
  const bounds = host.getBoundingClientRect(), box = image.getBoundingClientRect()
  if (!(bounds.width > 0 && bounds.height > 0 && box.width > 0 && box.height > 0)) return null
  const fit = Math.min(box.width / image.naturalWidth, box.height / image.naturalHeight)
  const width = image.naturalWidth * fit, height = image.naturalHeight * fit
  const left = box.left - bounds.left - host.clientLeft + (box.width - width) / 2
  const top = box.top - bounds.top - host.clientTop + (box.height - height) / 2
  const surface = document.createElement('canvas'), poster = document.createElement('canvas')
  const scale = Math.min(window.devicePixelRatio || 1, 1.6, 1440 / Math.max(bounds.width, bounds.height),
    Math.sqrt(900_000 / (bounds.width * bounds.height)))
  surface.width = Math.max(1, Math.floor(bounds.width * scale)); surface.height = Math.max(1, Math.floor(bounds.height * scale))
  const ratio = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight), Math.sqrt(800_000 / (image.naturalWidth * image.naturalHeight)))
  poster.width = Math.max(1, Math.floor(image.naturalWidth * ratio)); poster.height = Math.max(1, Math.floor(image.naturalHeight * ratio))

  let worker: Worker, transferred: OffscreenCanvas
  try {
    const paint = poster.getContext('2d')
    if (!paint) return null
    paint.drawImage(image, 0, 0, poster.width, poster.height)
    transferred = surface.transferControlToOffscreen()
    worker = new Worker(new URL('../workers/particleClear.worker.ts', import.meta.url), { type: 'module' })
  } catch {
    poster.width = poster.height = 0
    return null
  }

  let stopped = false, handedOff = false, started = false, workerRetired = false, fallback: Animation | undefined
  let stopMain: (() => void) | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  const themeRoot = host.closest<HTMLElement>('[data-theme]') ?? document.documentElement
  const light = () => themeRoot.dataset.theme === 'light'
  const observer = new MutationObserver(() => send({ kind:'appearance', light:light() }))
  const visibility = () => send({ kind:'visibility', paused:document.hidden })
  const handoff = () => { if (!handedOff) { handedOff = true; lifecycle?.onHandoff?.() } }
  function retireWorker() {
    if (workerRetired) return
    workerRetired = true
    clearTimeout(timer); timer = undefined
    observer.disconnect(); document.removeEventListener('visibilitychange', visibility)
    worker.onmessage = worker.onmessageerror = worker.onerror = null
    worker.terminate(); surface.remove()
  }
  function stop() {
    if (stopped) return
    stopped = true; retireWorker(); fallback?.cancel(); stopMain?.()
    poster.remove(); poster.width = poster.height = 0
    lifecycle?.onComplete?.()
  }
  function unavailable() {
    if (stopped || workerRetired) return
    retireWorker()
    if (!handedOff && startMain) {
      stopMain = startMain({ onHandoff:handoff, onComplete:stop })
      if (stopMain) { poster.remove(); poster.width = poster.height = 0; return }
    }
    if (!poster.isConnected) { stop(); return }
    poster.style.visibility = 'visible'
    // A transferred canvas cannot be reclaimed on the main thread. If the
    // worker's driver fails after admission, fade its independently owned poster.
    handoff()
    try {
      fallback = poster.animate([{ opacity:1 }, { opacity:0 }], { duration:240, easing:'ease-out', fill:'forwards' })
      void fallback.finished.then(stop, stop)
    } catch { stop() }
  }
  function send(message: ParticleClearCommand, transfers: Transferable[] = []) {
    if (stopped || workerRetired || (!started && message.kind !== 'start')) return
    try { worker.postMessage(message, transfers) }
    catch { unavailable() }
  }
  surface.className = 'canvas-texture-particles'; surface.dataset.mode = 'clear'
  for (const canvas of [surface, poster]) canvas.setAttribute('aria-hidden', 'true')
  Object.assign(surface.style, { position:'absolute', inset:'0', width:'100%', height:'100%', pointerEvents:'none', zIndex:'4' })
  Object.assign(poster.style, { position:'absolute', left:`${left}px`, top:`${top}px`, width:`${width}px`, height:`${height}px`, pointerEvents:'none', zIndex:'4' })
  host.append(surface, poster)
  worker.onmessageerror = unavailable
  worker.onerror = event => { event.preventDefault(); unavailable() }
  worker.onmessage = ({ data }: MessageEvent<ParticleClearEvent>) => {
    if (stopped || workerRetired) return
    if (data === 'ready') { clearTimeout(timer); timer = undefined; poster.style.visibility = 'hidden' }
    else if (data === 'handoff') handoff()
    else if (data === 'done') stop()
    else unavailable()
  }
  document.addEventListener('visibilitychange', visibility)
  observer.observe(themeRoot, { attributes:true, attributeFilter:['data-theme'] })
  timer = setTimeout(unavailable, 1800)
  void createImageBitmap(poster).then(bitmap => {
    if (stopped || workerRetired) { bitmap.close(); return }
    started = true
    send({ kind:'start', canvas:transferred, bitmap, viewport:[bounds.width, bounds.height],
      rect:[left, top, width, height], light:light(), paused:document.hidden }, [transferred, bitmap])
    if (workerRetired || stopped) bitmap.close()
  }, unavailable)
  return stop
}
