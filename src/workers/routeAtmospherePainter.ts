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

const GLOW_SPECS: ReadonlyArray<readonly [number, number, number, number, number, number, number, number, number]> = [
  [18, .1, .04, -.015, .032, -.01, .024, 1.06, 0],
  [24, .92, .1, .018, -.034, -.012, .028, 1.07, 1],
  [15, .50, -.02, 0, 0, 0, .015, 1.04, 2],
]

function paint(
  ctx: Context,
  scene: AtmosphereScene,
  colors: string[],
  gradients: readonly CanvasGradient[],
  elapsed: number,
  still: boolean,
) {
  const { width: w, height: h, viewportHeight: vh, rem } = scene
  ctx.clearRect(0, 0, w, h)
  // Radial stops and transform origins follow the original CSS ellipses. Draw
  // only their bounding boxes instead of filling the entire surface three times.
  const radii: ReadonlyArray<readonly [number, number]> = [
    [.74 * Math.min(.50 * w, 48 * rem), .74 * Math.min(.40 * vh, 32 * rem)],
    [.74 * Math.min(.42 * w, 38 * rem), .74 * Math.min(.36 * vh, 28 * rem)],
    [scene.highlightStop * Math.min(.66 * w, 58 * rem), scene.highlightStop * Math.min(.24 * vh, 18 * rem)],
  ]
  for (let i = 0; i < GLOW_SPECS.length; i++) {
    const [seconds, x, y, x0, x1, y0, y1, scale] = GLOW_SPECS[i]
    const [rx, ry] = radii[i]
    const t = .5 - .5 * Math.cos(Math.PI * elapsed / (seconds * 1000))
    const s = 1 + (scale - 1) * t
    const cx = w * (.5 + (x - .5) * s + x0 + (x1 - x0) * t)
    const cy = h * (.5 + (y - .5) * s + y0 + (y1 - y0) * t)
    ctx.save()
    ctx.translate(cx, cy)
    ctx.scale(rx * s, ry * s)
    ctx.fillStyle = gradients[i]
    ctx.globalAlpha = .78 + .22 * t
    ctx.fillRect(-1, -1, 2, 2)
    ctx.restore()
  }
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
  const cachedGradientColors: string[] = ['', '', '']
  const cachedGradients: CanvasGradient[] = []
  function resolveGradients(colors: string[]): readonly CanvasGradient[] {
    for (let i = 0; i < 3; i++) {
      const tone = colors[i]
      if (!cachedGradients[i] || cachedGradientColors[i] !== tone) {
        const gradient = ctx!.createRadialGradient(0, 0, 0, 0, 0, 1)
        gradient.addColorStop(0, tone)
        gradient.addColorStop(1, 'transparent')
        cachedGradients[i] = gradient
        cachedGradientColors[i] = tone
      }
    }
    return cachedGradients
  }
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
    const colors = palette()
    paint(ctx!, state.scene, colors, resolveGradients(colors), elapsed, false)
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
        paint(ctx, scene, to, resolveGradients(to), elapsed, true)
      } else if (previous.mode !== 'animate') tick()
    },
    dispose: pause,
  }
}
