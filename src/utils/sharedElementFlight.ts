import { prefersReducedMotion } from './motionPreference'

export interface SharedCoverSnapshot {
  src: string
  rect: DOMRect
  radius: string
  objectPosition: string
  objectFit: string
}

const FLIGHT_SPRING_HZ = 3.5
const FLIGHT_SAMPLE_HZ = 120
let cachedCurve: { samples: number[]; duration: number } | undefined
let cancelActiveFlight = () => {}

function flightCurve() {
  if (cachedCurve) return cachedCurve
  const omega = 2 * Math.PI * FLIGHT_SPRING_HZ
  const samples = [0]
  for (let i = 1; i <= 96; i++) {
    const wt = omega * (i / FLIGHT_SAMPLE_HZ)
    const value = 1 - (1 + wt) * Math.exp(-wt)
    if (value >= 0.996) break
    samples.push(value)
  }
  samples.push(1)
  cachedCurve = { samples, duration: Math.max(240, Math.round((samples.length - 1) * 1000 / FLIGHT_SAMPLE_HZ)) }
  return cachedCurve
}

function visibleInViewport(rect: DOMRect): boolean {
  return rect.width >= 12 && rect.height >= 12
    && rect.bottom > 0 && rect.top < window.innerHeight
    && rect.right > 0 && rect.left < window.innerWidth
}

function findCoverImage(root: HTMLElement | null | undefined): HTMLImageElement | null {
  if (!root) return null
  if (root instanceof HTMLImageElement) return root
  const ready = root.querySelector<HTMLImageElement>('img.is-ready')
  if (ready && ready.complete && ready.naturalWidth > 0) return ready
  for (const img of root.querySelectorAll<HTMLImageElement>('img')) {
    if (img.complete && img.naturalWidth > 0 && img.getClientRects().length) return img
  }
  return root.querySelector<HTMLImageElement>('img')
}

export function captureSharedCover(root: HTMLElement | null | undefined): SharedCoverSnapshot | null {
  if (typeof window === 'undefined' || document.hidden || prefersReducedMotion()) return null
  const img = findCoverImage(root)
  if (!img || !img.complete || img.naturalWidth <= 0) return null
  const src = img.currentSrc || img.src
  if (!src) return null
  const rect = img.getBoundingClientRect()
  if (!visibleInViewport(rect)) return null
  const style = getComputedStyle(img)
  const hostRadius = getComputedStyle(img.parentElement ?? img).borderRadius
  return {
    src,
    rect,
    radius: style.borderRadius && style.borderRadius !== '0px' ? style.borderRadius : (hostRadius || '10px'),
    objectPosition: style.objectPosition || 'center center',
    objectFit: style.objectFit || 'cover',
  }
}

export function cancelSharedCoverFlight() {
  cancelActiveFlight()
}

export function playSharedCoverFlight(
  snapshot: SharedCoverSnapshot | null | undefined,
  targetRoot: HTMLElement | null | undefined,
) {
  cancelActiveFlight()
  if (!snapshot || !targetRoot || typeof window === 'undefined' || document.hidden || prefersReducedMotion()) return
  const targetImg = findCoverImage(targetRoot)
  const targetBox = targetImg ?? targetRoot
  const toRect = targetBox.getBoundingClientRect()
  if (!visibleInViewport(toRect)) return
  const dx = (snapshot.rect.left + snapshot.rect.width / 2) - (toRect.left + toRect.width / 2)
  const dy = (snapshot.rect.top + snapshot.rect.height / 2) - (toRect.top + toRect.height / 2)
  const sx = snapshot.rect.width / toRect.width
  const sy = snapshot.rect.height / toRect.height
  if (Math.hypot(dx, dy) < 8 && Math.abs(sx - 1) < 0.04 && Math.abs(sy - 1) < 0.04) return

  const targetRadius = getComputedStyle(targetBox.parentElement ?? targetBox).borderRadius || '10px'
  const proxy = document.createElement('div')
  proxy.setAttribute('aria-hidden', 'true')
  proxy.style.cssText = `position:fixed;left:${toRect.left}px;top:${toRect.top}px;width:${toRect.width}px;height:${toRect.height}px;border-radius:${targetRadius};overflow:hidden;pointer-events:none;z-index:var(--z-overlay,300);will-change:transform,opacity;box-shadow:var(--shadow-lg);`
  const img = document.createElement('img')
  img.src = snapshot.src
  img.alt = ''
  img.decoding = 'sync'
  img.style.cssText = `display:block;width:100%;height:100%;object-fit:${snapshot.objectFit};object-position:${snapshot.objectPosition};`
  proxy.append(img)
  document.body.append(proxy)

  const { samples, duration } = flightCurve()
  const frames: Keyframe[] = samples.map(progress => {
    const remaining = 1 - progress
    const curX = dx * remaining
    const curY = dy * remaining
    const curSx = sx + (1 - sx) * progress
    const curSy = sy + (1 - sy) * progress
    const opacity = progress > 0.8 ? Math.max(0, 1 - (progress - 0.8) / 0.2) : 1
    return {
      transform: `translate3d(${curX.toFixed(2)}px, ${curY.toFixed(2)}px, 0) scale(${curSx.toFixed(4)}, ${curSy.toFixed(4)})`,
      opacity: opacity.toFixed(3),
    }
  })
  // Match starting radius smoothly if browsers interpolate px values.
  if (snapshot.radius !== targetRadius) {
    frames[0]!.borderRadius = snapshot.radius
    frames[frames.length - 1]!.borderRadius = targetRadius
  }

  let finished = false
  let proxyAnim: Animation | undefined
  let targetAnim: Animation | undefined
  const cleanup = () => {
    if (finished) return
    finished = true
    if (cancelActiveFlight === cleanup) cancelActiveFlight = () => {}
    proxyAnim?.cancel()
    targetAnim?.cancel()
    proxy.remove()
  }
  cancelActiveFlight = cleanup
  try {
    proxyAnim = proxy.animate(frames, { duration, easing: 'linear', fill: 'both' })
    targetAnim = targetBox.animate(
      [{ opacity: 0.15 }, { opacity: 0.15, offset: 0.65 }, { opacity: 1 }],
      { duration, easing: 'ease-out', fill: 'both' },
    )
    void proxyAnim.finished.then(cleanup, cleanup)
  } catch {
    cleanup()
  }
}
