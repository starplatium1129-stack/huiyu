// Shared by the dedicated worker and the on-demand main-thread fallback.
// Scene dimensions are *CSS* pixels; devicePixelRatio must never enter this path.
export interface AtmosphereScene {
  width: number
  height: number
  viewportHeight: number
  rem: number
  colors: string[] // primary, secondary, veil, then the three mote tones
  highlightStop: number
  moteOpacity: number
}
export type AtmosphereState = { mode: 'paused' } | { mode: 'animate' | 'still'; scene: AtmosphereScene }
export type AtmosphereCommand = { canvas: OffscreenCanvas; state: AtmosphereState } | { state: AtmosphereState }
type Surface = HTMLCanvasElement | OffscreenCanvas
type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

// Original nine motes: fractional x/y, size, period, initial phase (seconds), travel.
const MOTES = [
  [.08, .24, 4, 15, 2, 18, -42], [.19, .62, 3, 19, 9, -14, -54],
  [.31, .38, 5, 17, 5, 22, -48], [.44, .74, 3, 21, 13, -16, -58],
  [.56, .28, 4, 16, 3, 14, -44], [.67, .66, 3, 20, 11, -20, -50],
  [.78, .34, 5, 18, 7, 16, -46], [.89, .58, 4, 22, 15, -18, -52],
  [.94, .22, 3, 14, 6, -12, -38],
]
const FRAME_MS = 50
const FADE_MS = 480

function paint(ctx: Context, scene: AtmosphereScene, colors: string[], elapsed: number, still: boolean) {
  const { width: w, height: h, viewportHeight: vh, rem } = scene
  ctx.clearRect(0, 0, w, h)
  // Radial stops and transform origins follow the original CSS ellipses. Draw
  // only their bounding boxes instead of filling the entire surface three times.
  function glow(index: number, seconds: number, x: number, y: number, rx: number, ry: number,
    x0: number, x1: number, y0: number, y1: number, scale: number) {
    const t = .5 - .5 * Math.cos(Math.PI * elapsed / (seconds * 1000))
    const s = 1 + (scale - 1) * t
    const cx = w * (.5 + (x - .5) * s + x0 + (x1 - x0) * t)
    const cy = h * (.5 + (y - .5) * s + y0 + (y1 - y0) * t)
    ctx.save()
    ctx.translate(cx, cy)
    ctx.scale(rx * s, ry * s)
    const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
    gradient.addColorStop(0, colors[index])
    gradient.addColorStop(1, 'transparent')
    ctx.fillStyle = gradient
    ctx.globalAlpha = .78 + .22 * t
    ctx.fillRect(-1, -1, 2, 2)
    ctx.restore()
  }
  glow(0, 18, .1, .04, .74 * Math.min(.50 * w, 48 * rem), .74 * Math.min(.40 * vh, 32 * rem), -.015, .032, -.01, .024, 1.06)
  glow(1, 24, .92, .1, .74 * Math.min(.42 * w, 38 * rem), .74 * Math.min(.36 * vh, 28 * rem), .018, -.034, -.012, .028, 1.07)
  glow(2, 15, .50, -.02, scene.highlightStop * Math.min(.66 * w, 58 * rem), scene.highlightStop * Math.min(.24 * vh, 18 * rem), 0, 0, 0, .015, 1.04)
  if (still) return
  for (let i = 0; i < MOTES.length; i++) {
    const [x, y, size, seconds, offset, dx, dy] = MOTES[i]
    const f = ((elapsed / 1000 + offset) % seconds) / seconds
    const opacity = f < .22 ? f / .22 : f < .70 ? 1 - .2 * (f - .22) / .48 : .8 * (1 - f) / .30
    const r = size * (.55 + .51 * Math.sin(Math.PI * f)) / 2
    ctx.globalAlpha = scene.moteOpacity * opacity
    ctx.fillStyle = colors[3 + i % 3]
    ctx.beginPath()
    ctx.arc(w * x + size / 2 + dx * f, h * y + size / 2 + 14 * (1 - f) + dy * f, r, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.globalAlpha = 1
}

export function createAtmospherePainter(canvas: Surface) {
  const ctx = canvas.getContext('2d') as Context | null
  if (!ctx) return
  // CSS can support color-mix before the Canvas parser does. An older
  // implementation should show the static CSS fallback rather than black.
  ctx.fillStyle = 'transparent'
  const transparent = ctx.fillStyle
  ctx.fillStyle = 'color-mix(in srgb, white 100%, transparent)'
  if (ctx.fillStyle === transparent) return
  let state: AtmosphereState = { mode: 'paused' }
  let timer: ReturnType<typeof setTimeout> | undefined
  let elapsed = 0, fadeStart = 0
  let previousTick: number | undefined
  let from: string[] = [], to: string[] = [], source: string[] = []
  function palette() {
    const t = Math.min(1, (elapsed - fadeStart) / FADE_MS)
    if (t >= 1 || from === to) return to
    return to.map((tone, i) => {
      if (from[i] === tone) return tone
      // Canvas serializes the *resolved* mix. Rapid retargets start at the
      // current color rather than growing a tree of unevaluated color strings.
      ctx!.fillStyle = `color-mix(in srgb, ${from[i]} ${((1 - t) ** 2 * 100).toFixed(2)}%, ${tone})`
      return ctx!.fillStyle as string
    })
  }
  function tick() {
    timer = undefined
    if (state.mode !== 'animate') return
    const now = performance.now()
    if (previousTick !== undefined) elapsed += Math.min(2 * FRAME_MS, Math.max(0, now - previousTick))
    previousTick = now
    paint(ctx!, state.scene, palette(), elapsed, false)
    timer = setTimeout(tick, FRAME_MS)
  }
  function pause() {
    clearTimeout(timer)
    timer = previousTick = undefined
  }
  return {
    update(next: AtmosphereState) {
      const previous = state
      state = next
      if (next.mode === 'paused') { pause(); return }
      const scene = next.scene
      const width = Math.max(1, Math.ceil(scene.width / 4)), height = Math.max(1, Math.ceil(scene.height / 4))
      if (canvas.width !== width) canvas.width = width
      if (canvas.height !== height) canvas.height = height
      ctx.setTransform(width / scene.width, 0, 0, height / scene.height, 0, 0)
      if (!source.length || source.some((tone, i) => tone !== scene.colors[i])) {
        const resolved = scene.colors.map(css => {
          ctx.fillStyle = 'transparent'; ctx.fillStyle = css
          return ctx.fillStyle as string
        })
        from = to.length ? palette() : resolved
        to = resolved; source = scene.colors; fadeStart = elapsed
      }
      if (next.mode === 'still') {
        from = to; pause()
        paint(ctx, scene, to, elapsed, true)
      } else if (previous.mode !== 'animate') tick()
    },
    dispose: pause,
  }
}
