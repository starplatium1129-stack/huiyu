import { FRAGMENT, vertexSource } from './textureParticleShaders'
import type { ParticleClearCommand, ParticleClearEvent } from './particleClearProtocol'

const endpoint = self as unknown as {
  onmessage: (event: MessageEvent<ParticleClearCommand>) => void
  postMessage(event: ParticleClearEvent): void
  requestAnimationFrame?: (fn: FrameRequestCallback) => number
  cancelAnimationFrame?: (id: number) => void
}
let setPaused: ((paused: boolean) => void) | undefined
let setLight: ((light: boolean) => void) | undefined

function clearParticles({ canvas, bitmap, viewport, rect, light: initialLight, paused: initialPaused }: Extract<ParticleClearCommand, { kind: 'start' }>) {
  const gl = canvas.getContext('webgl2', { alpha:true, antialias:false, depth:false, stencil:false, premultipliedAlpha:false, powerPreference:'low-power' })
  if (!gl) { bitmap.close(); endpoint.postMessage('unsupported'); return }
  let elapsed = 0, lastFrame: number | undefined, handedOff = false, paused = initialPaused, light = initialLight, frame = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let texture: WebGLTexture | null = null, program: WebGLProgram | null = null, vao: WebGLVertexArrayObject | null = null
  const shaders: WebGLShader[] = []
  function release(event: 'done' | 'unsupported') {
    if (frame) endpoint.cancelAnimationFrame?.(frame)
    frame = 0; clearTimeout(timer); timer = undefined; setPaused = setLight = undefined
    gl!.deleteTexture(texture); gl!.deleteProgram(program); gl!.deleteVertexArray(vao)
    for (const shader of shaders) gl!.deleteShader(shader)
    endpoint.postMessage(event)
  }
  try {
    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type)
      if (!shader) throw new Error('Texture shader unavailable')
      shaders.push(shader); gl.shaderSource(shader, source); gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('Texture shader failed')
      return shader
    }
    const columns = 132, rows = 192
    program = gl.createProgram()
    if (!program) throw new Error('Texture program unavailable')
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vertexSource(columns, rows, 1.003)))
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT))
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Texture program failed')
    gl.useProgram(program)
    vao = gl.createVertexArray(); gl.bindVertexArray(vao)
    texture = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap)
    const uniform = (name: string) => gl.getUniformLocation(program!, name)
    const dust = uniform('dustTime'), theme = uniform('light')
    gl.uniform2f(uniform('viewport'), ...viewport)
    gl.uniform4f(uniform('imageRect'), ...rect)
    // Clear never joins the generation orbit: waitingPose sets join=0, so
    // the sampled texture color/alpha are identical without palette sampling.
    gl.uniform1f(uniform('clearing'), 1); gl.uniform1f(uniform('revealProgress'), -1)
    gl.uniform1i(uniform('artwork'), 0); gl.uniform1i(uniform('resultArtwork'), 0)
    gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.viewport(0, 0, canvas.width, canvas.height)
    function draw() {
      gl!.clearColor(0, 0, 0, 0); gl!.clear(gl!.COLOR_BUFFER_BIT)
      gl!.uniform1f(theme, light ? 1 : 0); gl!.uniform1f(dust, elapsed / 1000)
      gl!.drawArraysInstanced(gl!.TRIANGLES, 0, 6, columns * rows)
    }
    function schedule() {
      if (paused || frame || timer !== undefined) return
      if (endpoint.requestAnimationFrame && endpoint.cancelAnimationFrame) frame = endpoint.requestAnimationFrame(tick)
      else timer = setTimeout(() => tick(performance.now()), 16)
    }
    function tick(now: number) {
      frame = 0; timer = undefined
      if (paused) return
      if (gl!.isContextLost()) { release('unsupported'); return }
      elapsed += lastFrame === undefined ? 0 : Math.max(0, now - lastFrame)
      lastFrame = now
      if (elapsed >= 2400) { release('done'); return }
      if (!handedOff && elapsed >= 1650) { handedOff = true; endpoint.postMessage('handoff') }
      draw(); schedule()
    }
    setPaused = value => {
      if (paused === value) return
      paused = value; lastFrame = undefined
      if (paused) {
        if (frame) endpoint.cancelAnimationFrame?.(frame)
        frame = 0; clearTimeout(timer); timer = undefined
      } else schedule()
    }
    setLight = value => { light = value }
    draw(); endpoint.postMessage('ready'); schedule()
  } catch { release('unsupported') }
  finally { bitmap.close() }
}

endpoint.onmessage = ({ data }) => {
  if (data.kind === 'start') clearParticles(data)
  else if (data.kind === 'visibility') setPaused?.(data.paused)
  else setLight?.(data.light)
}
