/** Original WebGL2 texture-particle implementation; Telegram-inspired dust motion,
 * independently written. Image particles meet the fine-line waiting surface at both ends. */
import { FRAGMENT, vertexSource } from '../workers/textureParticleShaders'
import { registerParticleFrame } from './particleScheduler'
import { generationOrbitPose, sampleGenerationPalette, smoothGenerationPhase, visibleGenerationPigment, type GenerationOrbitSurface } from './generationPalette'

interface CanvasParticleReveal { stop: () => void; finished: Promise<void>; resize?: () => void }
interface CanvasParticleMotion {
  stop: () => void
  resize: () => void
  reveal: (image: HTMLImageElement, duration: number, palette: readonly string[]) => CanvasParticleReveal | null
}
interface Options {
  generation?: { progress: () => number | null; palette: readonly string[]; orbit: () => GenerationOrbitSurface | null }
  onComplete?: () => void
  onHandoff?: () => void
}

/** Normal motion follows every display RAF, with bounded texture and backing sizes.
 * A null source starts the same orbit on an empty canvas. */
export function startCanvasTextureParticles(image: HTMLImageElement | null, host: HTMLElement, options: Options): CanvasParticleMotion | null {
  let bounds = host.getBoundingClientRect()
  if (!(bounds.width > 0 && bounds.height > 0)) return null
  if (image && (!image.complete || !image.naturalWidth || !image.naturalHeight)) return null
  if (!image && !options.generation) return null
  const generation = Boolean(options.generation)
  const columns = generation ? 96 : 132, rows = generation ? 144 : 192
  const backingLimit = generation ? 640_000 : 900_000, scaleLimit = generation ? 1.35 : 1.6
  const canvas = document.createElement('canvas')
  function sizeBacking() {
    const scale = Math.min(window.devicePixelRatio || 1, scaleLimit, 1440 / Math.max(bounds.width, bounds.height), Math.sqrt(backingLimit / (bounds.width * bounds.height)))
    canvas.width = Math.max(1, Math.floor(bounds.width * scale)); canvas.height = Math.max(1, Math.floor(bounds.height * scale))
  }
  sizeBacking()
  let gl: WebGL2RenderingContext | null
  try { gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: false, powerPreference: 'low-power' }) }
  catch { return null }
  if (!gl) return null
  const shaders: WebGLShader[] = []
  let program: WebGLProgram | null = null, texture: WebGLTexture | null = null, resultTexture: WebGLTexture | null = null, vao: WebGLVertexArrayObject | null = null
  let stopFrames: (() => void) | null = null
  let disposed = false, started = false, handedOff = false, elapsed = 0
  let revealElapsed: number | null = null
  let revealDuration = 0, revealStartedAt = 0
  let resolveReveal: (() => void) | null = null
  let restoreImage: (() => void) | null = null, resultOpacity = 1
  let revealEffect: CanvasParticleReveal | null = null
  let departureRect: number[] | null = null, departureOpacity = 1
  let resultImage: HTMLImageElement | null = null
  const finish = () => {
    if (disposed) return
    disposed = true
    stopFrames?.(); stopFrames = null
    options.generation?.orbit()?.setOpacity(1)
    restoreImage?.(); restoreImage = null
    resolveReveal?.(); resolveReveal = null
    canvas.removeEventListener('webglcontextlost', contextLost)
    gl.deleteTexture(texture); gl.deleteTexture(resultTexture); gl.deleteVertexArray(vao); gl.deleteProgram(program)
    shaders.forEach(shader => gl.deleteShader(shader))
    canvas.remove(); canvas.width = canvas.height = 0
    if (!gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext()
    if (started) options.onComplete?.()
  }
  function contextLost(event: Event) { event.preventDefault(); finish() }
  try {
    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type)
      if (!shader) throw new Error('Shader unavailable')
      shaders.push(shader); gl.shaderSource(shader, source); gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('Shader compilation failed')
      return shader
    }
    program = gl.createProgram()
    if (!program) throw new Error('Program unavailable')
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vertexSource(columns, rows, generation ? 1.005 : 1.003)))
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT))
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Program linking failed')
    gl.useProgram(program)
    vao = gl.createVertexArray(); gl.bindVertexArray(vao)
    texture = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    const uniform = (name: string) => gl.getUniformLocation(program!, name)
    const imageUniform = uniform('imageRect'), revealUniform = uniform('revealProgress'), dustUniform = uniform('dustTime'), lightUniform = uniform('light')
    const orbitShapeUniform = uniform('orbitShape'), orbitRotationUniform = uniform('orbitRotation'), orbitOpacityUniform = uniform('orbitOpacity')
    const pigmentUniforms = [0, 1, 2].map(band => uniform(`pigments[${band}]`))
    const resultPigmentUniforms = [0, 1, 2].map(band => uniform(`resultPigments[${band}]`))
    let imageRect = [0, 0, bounds.width, bounds.height]
    function updateImageRect(next: HTMLImageElement) {
      const rect = next.getBoundingClientRect()
      if (!(rect.width > 0 && rect.height > 0)) throw new Error('Image bounds unavailable')
      const fit = Math.min(rect.width / next.naturalWidth, rect.height / next.naturalHeight)
      const width = next.naturalWidth * fit, height = next.naturalHeight * fit
      imageRect = [rect.left - bounds.left - host.clientLeft + (rect.width - width) / 2,
        rect.top - bounds.top - host.clientTop + (rect.height - height) / 2, width, height]
      gl!.uniform4fv(imageUniform, imageRect)
      // Match the final image's rounded frame before the DOM takes over.
      gl!.uniform1f(uniform('imageRadius'), Math.min(Number.parseFloat(getComputedStyle(next).borderTopLeftRadius) || 0, width / 2, height / 2))
    }
    function capture(next: HTMLImageElement) {
      const snapshot = document.createElement('canvas')
      const ratio = Math.min(1, 1280 / Math.max(next.naturalWidth, next.naturalHeight), Math.sqrt(800_000 / (next.naturalWidth * next.naturalHeight)))
      snapshot.width = Math.max(1, Math.floor(next.naturalWidth * ratio)); snapshot.height = Math.max(1, Math.floor(next.naturalHeight * ratio))
      try {
        const paint = snapshot.getContext('2d')
        if (!paint) throw new Error('Snapshot unavailable')
        paint.drawImage(next, 0, 0, snapshot.width, snapshot.height)
        gl!.texImage2D(gl!.TEXTURE_2D, 0, gl!.RGBA, gl!.RGBA, gl!.UNSIGNED_BYTE, snapshot)
      } finally { snapshot.width = snapshot.height = 0 }
      updateImageRect(next)
    }
    if (image) capture(image)
    else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]))
      gl.uniform4f(imageUniform, 0, 0, bounds.width, bounds.height)
    }
    const palette = options.generation?.palette.length === 3 ? [...options.generation.palette] : image ? sampleGenerationPalette(image) : []
    let resultPalette = [...palette]
    const themeRoot = host.closest<HTMLElement>('[data-theme]') ?? document.documentElement
    let lastTheme: boolean | undefined
    const appearance = () => {
      const light = themeRoot.dataset.theme === 'light'
      if (lastTheme === light) return
      lastTheme = light
      for (let band = 0; band < 3; band++) {
        const color = visibleGenerationPigment(palette[band] ?? '170 125 150', light).split(' ').map(Number)
        gl.uniform3f(pigmentUniforms[band], color[0] / 255, color[1] / 255, color[2] / 255)
        const resultColor = visibleGenerationPigment(resultPalette[band] ?? '170 125 150', light).split(' ').map(Number)
        gl.uniform3f(resultPigmentUniforms[band], resultColor[0] / 255, resultColor[1] / 255, resultColor[2] / 255)
      }
      gl.uniform1f(lightUniform, light ? 1 : 0)
    }
    gl.uniform2f(uniform('viewport'), bounds.width, bounds.height)
    gl.uniform2f(uniform('orbitCenter'), bounds.width / 2, bounds.height * .43)
    gl.uniform1f(uniform('clearing'), options.generation ? 0 : 1)
    gl.uniform1i(uniform('artwork'), 0); gl.uniform1i(uniform('resultArtwork'), 0)
    gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.viewport(0, 0, canvas.width, canvas.height)
    canvas.className = 'canvas-texture-particles'; canvas.dataset.mode = options.generation ? 'generation' : 'clear'; canvas.setAttribute('aria-hidden', 'true')
    Object.assign(canvas.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', pointerEvents: 'none', zIndex: '4' })
    const dustTime = () => !options.generation || (image && elapsed < 2) ? elapsed : -1
    const poseBuffer = { radius: 0, formed: 0, finishing: 0, time: 0, rotation: 0 }
    const orbitPose = () => {
      const pose = options.generation?.orbit()?.snapshot(poseBuffer)
      if (pose?.radius) return pose
      const width = Math.min(bounds.width, 480), height = Math.min(width / 1.38, bounds.height * .86)
      return generationOrbitPose(width, height, options.generation?.progress() ?? 0, 1.5, .27, poseBuffer)
    }
    const waitingOpacity = () => image ? smoothGenerationPhase(1.5, 2, elapsed) : 1
    let redraw = true
    let previousTime = NaN, previousRadius = NaN, previousFormed = NaN, previousFinish = NaN
    let previousReveal = NaN, previousDust = NaN, previousRotation = NaN, previousOpacity = NaN
    const draw = () => {
      const reveal = revealElapsed === null ? -1 : revealElapsed / revealDuration
      // Keep the orbit-to-image formation, then crossfade to the decoded original
      // before the sampled particles become a complete low-resolution surface.
      if (reveal >= 0 && resultImage) {
        const handoff = smoothGenerationPhase(.72, .97, reveal)
        const imageOpacity = String(resultOpacity * handoff)
        const canvasOpacity = String(1 - handoff)
        if (resultImage.style.opacity !== imageOpacity) resultImage.style.opacity = imageOpacity
        if (canvas.style.opacity !== canvasOpacity) canvas.style.opacity = canvasOpacity
      }
      const orbitOpacity = reveal < 0 ? waitingOpacity() : departureOpacity * (1 - smoothGenerationPhase(0, .4, reveal))
      options.generation?.orbit()?.setOpacity(orbitOpacity)
      // A fresh reveal surface starts empty until the decoded result is supplied.
      if (options.generation && reveal < 0 && !image) return
      const changedTheme = lastTheme !== (themeRoot.dataset.theme === 'light')
      // Both surfaces follow the live pose through departure and arrival;
      // freezing only the texture field makes their overlapping curves diverge.
      const pose = orbitPose(), dust = dustTime()
      if (!redraw && !changedTheme && pose.time === previousTime && pose.radius === previousRadius
        && pose.formed === previousFormed && pose.finishing === previousFinish && pose.rotation === previousRotation
        && reveal === previousReveal && dust === previousDust && orbitOpacity === previousOpacity) return
      redraw = false
      previousTime = pose.time; previousRadius = pose.radius; previousFormed = pose.formed; previousFinish = pose.finishing
      previousReveal = reveal; previousDust = dust; previousRotation = pose.rotation; previousOpacity = orbitOpacity
      appearance(); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT)
      gl.uniform4f(orbitShapeUniform, pose.radius, pose.formed, pose.finishing, pose.time)
      gl.uniform1f(orbitRotationUniform, pose.rotation)
      gl.uniform1f(orbitOpacityUniform, 1 - orbitOpacity)
      gl.uniform1f(revealUniform, reveal)
      gl.uniform1f(dustUniform, dust)
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, columns * rows)
    }
    function resize() {
      if (disposed) return
      redraw = true
      try {
        const next = host.getBoundingClientRect(), previous = bounds
        if (!(next.width > 0 && next.height > 0)) return
        const changed = Math.abs(next.width - previous.width) >= .5 || Math.abs(next.height - previous.height) >= .5
        bounds = next
        if (changed) {
          const scale = Math.min(next.width / previous.width, next.height / previous.height)
          const fitRect = (rect: number[]) => [next.width / 2 + (rect[0] - previous.width / 2) * scale,
            next.height / 2 + (rect[1] - previous.height / 2) * scale, rect[2] * scale, rect[3] * scale]
          sizeBacking()
          gl!.uniform2f(uniform('viewport'), next.width, next.height)
          gl!.uniform2f(uniform('orbitCenter'), next.width / 2, next.height * .43)
          if (!resultImage) { imageRect = fitRect(imageRect); gl!.uniform4fv(imageUniform, imageRect) }
          if (departureRect) { departureRect = fitRect(departureRect); gl!.uniform4fv(uniform('departureRect'), departureRect) }
          gl!.viewport(0, 0, canvas.width, canvas.height)
        }
        // The artwork frame can resize inside an unchanged viewport too.
        if (resultImage) updateImageRect(resultImage)
        draw()
      } catch { finish() }
    }
    canvas.addEventListener('webglcontextlost', contextLost)
    draw(); host.append(canvas); started = true
    /* compositor-exempt: bounded instanced particles share the display RAF; no FPS cap, per-frame texture upload or CPU particle loop. */
    function advance(now: number, deltaMs: number) {
      elapsed += deltaMs / 1000
      try {
        if (revealElapsed !== null) {
          revealElapsed = Math.max(0, now - revealStartedAt) / 1000
          if (revealElapsed >= revealDuration) { finish(); return }
        }
        if (!options.generation) {
          if (elapsed >= 2.4) { finish(); return }
          if (!handedOff && elapsed >= 1.65) { handedOff = true; options.onHandoff?.() }
        }
        if (options.generation && revealElapsed === null && dustTime() < 0) {
          finish()
          return
        }
        draw()
      } catch { finish() }
    }
    if (image) stopFrames = registerParticleFrame(advance)
    return {
      stop: finish,
      resize,
      reveal(next, duration, nextPalette) {
        if (disposed || !options.generation || !next.complete || !next.naturalWidth || !next.naturalHeight) return null
        if (revealEffect) return revealEffect
        revealEffect = { stop: finish, resize, finished: new Promise<void>(resolve => { resolveReveal = resolve }) }
        try {
          // Preserve the current dust/orbit pose, including a result arriving before 2s.
          departureRect = [...imageRect]; departureOpacity = waitingOpacity()
          gl.uniform4fv(uniform('departureRect'), departureRect)
          gl.uniform1f(uniform('departureDust'), dustTime())
          resultTexture = gl.createTexture()
          if (!resultTexture) throw new Error('Result texture unavailable')
          gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, resultTexture)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
          resultImage = next; capture(next); gl.uniform1i(uniform('resultArtwork'), 1)
          resultPalette = nextPalette.length === 3 ? [...nextPalette] : [...palette]; lastTheme = undefined
          revealDuration = duration / 1000; revealElapsed = 0; canvas.dataset.mode = 'reveal'
          const opacity = next.style.opacity
          const computedOpacity = Number.parseFloat(getComputedStyle(next).opacity)
          resultOpacity = Number.isFinite(computedOpacity) ? computedOpacity : 1
          restoreImage = () => { next.style.opacity = opacity }
          draw()
          revealStartedAt = performance.now()
          stopFrames ??= registerParticleFrame(advance)
        }
        catch { finish(); return null }
        return revealEffect
      },
    }
  } catch { finish(); return null }
}
