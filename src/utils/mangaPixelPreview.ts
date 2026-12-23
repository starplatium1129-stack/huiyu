import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'
/** Display-only pixel passes; saved recipes and native inference are unchanged. */
export function grayPixels(data: Uint8ClampedArray, invert: boolean) {
  for (let i = 0; i < data.length; i += 4) {
    const gray = (data[i]! + data[i + 1]! + data[i + 2]!) / 3
    data[i] = data[i + 1] = data[i + 2] = Math.round(invert ? 255 - gray : gray)
  }
}

const vertex = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`
const fragment = `#version 300 es
precision highp float;
uniform sampler2D pixels;
uniform bool invert;
in vec2 uv;
out vec4 color;
void main() {
  vec3 raw = floor(texture(pixels,uv).rgb * 255.0 + 0.5);
  float gray = (raw.r + raw.g + raw.b) / 3.0;
  gray = floor((invert ? 255.0 - gray : gray) + 0.5) / 255.0;
  color = vec4(vec3(gray),1.0);
}`

function encode(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
}

let softwareRenderer = false

/** WebGL2 path can return null on older/blocked adapters, allocation pressure
 * or context loss; the caller always has the flattened CPU canvas to recover. */
export async function gpuGrayPreview(source: HTMLCanvasElement, invert: boolean, allowSoftware = false): Promise<Blob | null> {
  if (softwareRenderer && !allowSoftware) return null
  const canvas = document.createElement('canvas')
  let gl: WebGL2RenderingContext | null = null
  let program: WebGLProgram | null = null, texture: WebGLTexture | null = null
  let vs: WebGLShader | null = null, fs: WebGLShader | null = null
  try {
    canvas.width = source.width; canvas.height = source.height
    gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false,
      preserveDrawingBuffer: true, powerPreference: 'high-performance', failIfMajorPerformanceCaveat: !allowSoftware })
    if (!gl || gl.drawingBufferWidth !== source.width || gl.drawingBufferHeight !== source.height
      || Math.max(source.width, source.height) > gl.getParameter(gl.MAX_TEXTURE_SIZE)) return null
    if (!allowSoftware) {
      const info = gl.getExtension('WEBGL_debug_renderer_info')
      const renderer = String(gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER))
      if (/SwiftShader|llvmpipe|softpipe|software rasterizer|WARP/i.test(renderer)) {
        softwareRenderer = true
        return null
      }
    }
    program = gl.createProgram(); texture = gl.createTexture()
    vs = gl.createShader(gl.VERTEX_SHADER); fs = gl.createShader(gl.FRAGMENT_SHADER)
    if (!program || !texture || !vs || !fs) return null
    gl.shaderSource(vs, vertex); gl.compileShader(vs)
    gl.shaderSource(fs, fragment); gl.compileShader(fs)
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS) || !gl.getShaderParameter(fs, gl.COMPILE_STATUS)) return null
    gl.attachShader(program, vs); gl.attachShader(program, fs); gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null
    gl.useProgram(program)
    gl.uniform1i(gl.getUniformLocation(program, 'invert'), Number(invert))
    gl.uniform1i(gl.getUniformLocation(program, 'pixels'), 0)
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)
    gl.disable(gl.DITHER)
    gl.viewport(0, 0, source.width, source.height)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) return null
    const blob = await encode(canvas)
    return gl.isContextLost() ? null : blob
  } catch {
    return null
  } finally {
    if (gl) {
      gl.deleteTexture(texture); gl.deleteProgram(program); gl.deleteShader(vs); gl.deleteShader(fs)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }
}

export async function normalizeMangaPreview(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, invert: boolean): Promise<Blob> {
  const accelerated = await gpuGrayPreview(canvas, invert)
  if (accelerated) return accelerated
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height)
  grayPixels(pixels.data, invert)
  ctx.putImageData(pixels, 0, 0)
  const blob = await encode(canvas)
  if (!blob) throw new Error(tUtilsDrawing('mangaLineartEncodeFailed'))
  return blob
}
