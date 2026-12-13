/**
 * Zero-copy sampler preview renderer backed by WebGPU (preferred when a hardware
 * adapter is available) with automatic Canvas 2D fallback.
 *
 * Accepts a `Uint8Array` view directly over the WebView2 SharedBuffer `ArrayBuffer`:
 * - `SHM_FORMAT_RGBA8`: direct `GPUQueue.writeTexture` / `ImageData` + `putImageData`
 * - `SHM_FORMAT_JPEG`: WebCodecs `ImageDecoder` (`Uint8Array` -> `VideoFrame`, no Blob)
 *   -> `GPUQueue.copyExternalImageToTexture` / `ctx.drawImage`, with `createImageBitmap` fallback
 */

import {
  SHM_FORMAT_JPEG,
  SHM_FORMAT_RGBA8,
  type ShmDecodedHeader,
} from './webviewShmProtocol.ts'

interface GpuTextureLike {
  createView(): unknown
  destroy(): void
}

interface GpuRenderPassEncoderLike {
  setPipeline(pipeline: unknown): void
  setBindGroup(index: number, bindGroup: unknown): void
  draw(vertexCount: number): void
  end(): void
}

interface GpuCommandEncoderLike {
  beginRenderPass(descriptor: unknown): GpuRenderPassEncoderLike
  finish(): unknown
}

interface GpuQueueLike {
  writeTexture(
    destination: { texture: GpuTextureLike },
    data: Uint8Array<ArrayBuffer>,
    dataLayout: { bytesPerRow: number; rowsPerImage: number },
    size: { width: number; height: number },
  ): void
  copyExternalImageToTexture(
    source: { source: VideoFrame | ImageBitmap },
    destination: { texture: GpuTextureLike },
    copySize: [number, number],
  ): void
  submit(commandBuffers: unknown[]): void
}

interface GpuDeviceLike {
  queue: GpuQueueLike
  lost: Promise<unknown>
  createShaderModule(descriptor: { code: string }): unknown
  createRenderPipeline(descriptor: unknown): unknown
  createSampler(descriptor: unknown): unknown
  createTexture(descriptor: unknown): GpuTextureLike
  createBindGroup(descriptor: unknown): unknown
  createCommandEncoder(): GpuCommandEncoderLike
  destroy(): void
}

interface GpuAdapterLike {
  isFallbackAdapter?: boolean
  info?: { isFallbackAdapter?: boolean }
  requestDevice(): Promise<GpuDeviceLike | null>
}

interface GpuCanvasContextLike {
  configure(config: { device: GpuDeviceLike; format: string; alphaMode?: 'opaque' | 'premultiplied' }): void
  getCurrentTexture(): GpuTextureLike
  unconfigure?(): void
}

interface GpuApiLike {
  requestAdapter(options?: { powerPreference?: 'high-performance' | 'low-power' }): Promise<GpuAdapterLike | null>
  getPreferredCanvasFormat(): string
}

interface ImageDecoderLike {
  decode(): Promise<{ image: VideoFrame }>
  close(): void
}

type ImageDecoderCtor = new (init: { type: string; data: Uint8Array }) => ImageDecoderLike

const FULLSCREEN_SHADER = /* wgsl */ `
struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f( 3.0, -1.0),
    vec2f(-1.0,  3.0)
  );
  var uvs = array<vec2f, 3>(
    vec2f(0.0, 1.0),
    vec2f(2.0, 1.0),
    vec2f(0.0, -1.0)
  );
  var out: VsOut;
  out.pos = vec4f(positions[idx], 0.0, 1.0);
  out.uv = uvs[idx];
  return out;
}

@group(0) @binding(0) var previewSampler: sampler;
@group(0) @binding(1) var previewTex: texture_2d<f32>;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4f {
  return textureSample(previewTex, previewSampler, in.uv);
}
`

const GPU_TEXTURE_USAGE_TEXTURE_BINDING = 0x04
const GPU_TEXTURE_USAGE_COPY_DST = 0x02
const GPU_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10

interface DecodedImageSource {
  source: VideoFrame | ImageBitmap
  width: number
  height: number
  close(): void
}

async function decodeJpegZeroCopy(payload: Uint8Array): Promise<DecodedImageSource | null> {
  const Decoder = (globalThis as typeof globalThis & { ImageDecoder?: ImageDecoderCtor }).ImageDecoder
  if (typeof Decoder === 'function') {
    let decoder: ImageDecoderLike | null = null
    try {
      decoder = new Decoder({ type: 'image/jpeg', data: payload })
      const result = await decoder.decode()
      const frame = result.image
      const width = frame.displayWidth || frame.codedWidth
      const height = frame.displayHeight || frame.codedHeight
      decoder.close()
      decoder = null
      if (width > 0 && height > 0) {
        return {
          source: frame,
          width,
          height,
          close() { frame.close() },
        }
      }
      frame.close()
    } catch {
      decoder?.close()
    }
  }
  if (typeof createImageBitmap === 'function') {
    // Copy slice into a Blob only if WebCodecs ImageDecoder is absent.
    const view = new Uint8Array(payload.byteLength)
    view.set(payload)
    const bitmap = await createImageBitmap(new Blob([view], { type: 'image/jpeg' }))
    if (bitmap.width > 0 && bitmap.height > 0) {
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close() { bitmap.close() },
      }
    }
    bitmap.close()
  }
  return null
}

interface WebGpuState {
  device: GpuDeviceLike
  context: GpuCanvasContextLike
  pipeline: unknown
  sampler: unknown
  bindGroupLayout: unknown
  texture: GpuTextureLike | null
  bindGroup: unknown
  texWidth: number
  texHeight: number
}

export interface SamplerPreviewRenderer {
  readonly backend: 'webgpu' | 'canvas2d' | 'uninitialized'
  renderShmFrame(payload: Uint8Array, header: ShmDecodedHeader): Promise<boolean>
  clear(): void
  dispose(): void
}

export function createSamplerPreviewRenderer(canvas: HTMLCanvasElement): SamplerPreviewRenderer {
  let disposed = false
  let gpu: WebGpuState | null = null
  let ctx2d: CanvasRenderingContext2D | null = null
  let gpuInitAttempted = false
  let gpuInitPromise: Promise<WebGpuState | null> | null = null
  let currentBackend: 'webgpu' | 'canvas2d' | 'uninitialized' = 'uninitialized'

  function destroyGpu(): void {
    if (!gpu) return
    try {
      gpu.texture?.destroy()
      gpu.context.unconfigure?.()
      gpu.device.destroy()
    } catch {
      // Device may already be lost.
    }
    gpu = null
    if (currentBackend === 'webgpu') currentBackend = 'uninitialized'
  }

  async function initWebGpu(): Promise<WebGpuState | null> {
    if (gpu) return gpu
    if (gpuInitAttempted || disposed) return null
    if (gpuInitPromise) return gpuInitPromise
    gpuInitPromise = (async (): Promise<WebGpuState | null> => {
      gpuInitAttempted = true
      const gpuApi = (navigator as unknown as { gpu?: GpuApiLike }).gpu
      if (!gpuApi || typeof gpuApi.requestAdapter !== 'function') return null
      try {
        const adapter = await gpuApi.requestAdapter({ powerPreference: 'high-performance' })
        if (!adapter || adapter.isFallbackAdapter || adapter.info?.isFallbackAdapter || disposed) return null
        const device = await adapter.requestDevice()
        if (!device || disposed) {
          device?.destroy()
          return null
        }
        const context = canvas.getContext('webgpu') as GpuCanvasContextLike | null
        if (!context) {
          device.destroy()
          return null
        }
        const format = gpuApi.getPreferredCanvasFormat()
        context.configure({ device, format, alphaMode: 'opaque' })
        const module = device.createShaderModule({ code: FULLSCREEN_SHADER })
        const pipeline = device.createRenderPipeline({
          layout: 'auto',
          vertex: { module, entryPoint: 'vs_main' },
          fragment: { module, entryPoint: 'fs_main', targets: [{ format }] },
          primitive: { topology: 'triangle-list' },
        }) as { getBindGroupLayout(index: number): unknown }
        const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
        const state: WebGpuState = {
          device,
          context,
          pipeline,
          sampler,
          bindGroupLayout: pipeline.getBindGroupLayout(0),
          texture: null,
          bindGroup: null,
          texWidth: 0,
          texHeight: 0,
        }
        gpu = state
        currentBackend = 'webgpu'
        void device.lost.then(() => {
          if (gpu === state) destroyGpu()
        })
        return state
      } catch {
        return null
      } finally {
        gpuInitPromise = null
      }
    })()
    return gpuInitPromise
  }

  function ensureCanvas2d(): CanvasRenderingContext2D | null {
    if (disposed) return null
    if (!ctx2d) {
      ctx2d = canvas.getContext('2d', { alpha: false, desynchronized: true })
      if (ctx2d) currentBackend = 'canvas2d'
    }
    return ctx2d
  }

  function ensureGpuTexture(state: WebGpuState, width: number, height: number): GpuTextureLike {
    if (state.texture && state.texWidth === width && state.texHeight === height) {
      return state.texture
    }
    state.texture?.destroy()
    const texture = state.device.createTexture({
      size: [width, height, 1],
      format: 'rgba8unorm',
      usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST | GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
    })
    const bindGroup = state.device.createBindGroup({
      layout: state.bindGroupLayout,
      entries: [
        { binding: 0, resource: state.sampler },
        { binding: 1, resource: texture.createView() },
      ],
    })
    state.texture = texture
    state.bindGroup = bindGroup
    state.texWidth = width
    state.texHeight = height
    return texture
  }

  function drawGpuPass(state: WebGpuState): void {
    const encoder = state.device.createCommandEncoder()
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: state.context.getCurrentTexture().createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    })
    pass.setPipeline(state.pipeline)
    pass.setBindGroup(0, state.bindGroup)
    pass.draw(3)
    pass.end()
    state.device.queue.submit([encoder.finish()])
  }

  function syncCanvasSize(width: number, height: number): void {
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
  }

  return {
    get backend() {
      return currentBackend
    },

    async renderShmFrame(payload: Uint8Array, header: ShmDecodedHeader): Promise<boolean> {
      if (disposed || payload.byteLength === 0) return false
      const gpuState = await initWebGpu()
      if (disposed) return false

      if (header.payloadFormat === SHM_FORMAT_RGBA8) {
        const width = header.width
        const height = header.height
        const stride = header.stride || width * 4
        if (width === 0 || height === 0 || stride < width * 4 || payload.byteLength < stride * height) {
          return false
        }
        syncCanvasSize(width, height)
        if (gpuState) {
          try {
            const texture = ensureGpuTexture(gpuState, width, height)
            const view = new Uint8Array(payload.buffer as ArrayBuffer, payload.byteOffset, payload.byteLength)
            gpuState.device.queue.writeTexture(
              { texture },
              view,
              { bytesPerRow: stride, rowsPerImage: height },
              { width, height },
            )
            drawGpuPass(gpuState)
            return true
          } catch {
            destroyGpu()
          }
        }
        const ctx = ensureCanvas2d()
        if (!ctx || stride !== width * 4) return false
        const clamped = new Uint8ClampedArray(payload.buffer as ArrayBuffer, payload.byteOffset, width * height * 4)
        ctx.putImageData(new ImageData(clamped, width, height), 0, 0)
        return true
      }

      if (header.payloadFormat === SHM_FORMAT_JPEG) {
        const decoded = await decodeJpegZeroCopy(payload)
        if (!decoded) return false
        try {
          if (disposed) return false
          syncCanvasSize(decoded.width, decoded.height)
          if (gpuState) {
            try {
              const texture = ensureGpuTexture(gpuState, decoded.width, decoded.height)
              gpuState.device.queue.copyExternalImageToTexture(
                { source: decoded.source },
                { texture },
                [decoded.width, decoded.height],
              )
              drawGpuPass(gpuState)
              return true
            } catch {
              destroyGpu()
            }
          }
          const ctx = ensureCanvas2d()
          if (!ctx) return false
          ctx.drawImage(decoded.source, 0, 0, decoded.width, decoded.height)
          return true
        } finally {
          decoded.close()
        }
      }

      return false
    },

    clear(): void {
      if (ctx2d && canvas.width > 0 && canvas.height > 0) {
        ctx2d.clearRect(0, 0, canvas.width, canvas.height)
      }
      canvas.width = 0
      canvas.height = 0
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      destroyGpu()
      ctx2d = null
      canvas.width = 0
      canvas.height = 0
      currentBackend = 'uninitialized'
    },
  }
}
