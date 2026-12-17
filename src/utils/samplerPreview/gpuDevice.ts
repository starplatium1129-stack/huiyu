import { DESPECKLE_SHADER, FULLSCREEN_SHADER } from './shaders.ts'

export interface GpuTextureLike {
  createView(): unknown
  destroy(): void
}

interface GpuBufferLike {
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
  writeBuffer(buffer: GpuBufferLike, bufferOffset: number, data: ArrayBufferView): void
  writeTexture(
    destination: { texture: GpuTextureLike },
    data: Uint8Array<ArrayBuffer>,
    dataLayout: { bytesPerRow: number; rowsPerImage: number },
    size: { width: number; height: number },
  ): void
  copyExternalImageToTexture(
    source: { source: VideoFrame | ImageBitmap | HTMLImageElement },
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
  createBuffer(descriptor: { size: number; usage: number }): GpuBufferLike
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

const GPU_TEXTURE_USAGE_TEXTURE_BINDING = 0x04
const GPU_TEXTURE_USAGE_COPY_DST = 0x02
const GPU_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10
const GPU_BUFFER_USAGE_COPY_DST = 0x08
const GPU_BUFFER_USAGE_UNIFORM = 0x40
const UNIFORM_BYTE_LENGTH = 144

export interface WebGpuState {
  device: GpuDeviceLike
  context: GpuCanvasContextLike
  pipeline: unknown
  despecklePipeline: unknown
  despeckleBindGroupLayout: unknown
  sampler: unknown
  bindGroupLayout: unknown
  uniforms: Float32Array<ArrayBuffer>
  uniformBuffer: GpuBufferLike
  rawTex: GpuTextureLike | null
  rawTexWidth: number
  rawTexHeight: number
  rawBindGroup: unknown
  texA: GpuTextureLike | null
  texB: GpuTextureLike | null
  texAWidth: number
  texAHeight: number
  texBWidth: number
  texBHeight: number
  bindGroupAB: unknown
  bindGroupBA: unknown
  activeSlot: 0 | 1
  hasTexture: boolean
  texWidth: number
  texHeight: number
}

function rebuildBindGroups(state: WebGpuState): void {
  if (!state.texA || !state.texB) return
  state.bindGroupAB = state.device.createBindGroup({
    layout: state.bindGroupLayout,
    entries: [
      { binding: 0, resource: state.sampler },
      { binding: 1, resource: state.texA.createView() },
      { binding: 2, resource: state.texB.createView() },
      { binding: 3, resource: { buffer: state.uniformBuffer } },
    ],
  })
  state.bindGroupBA = state.device.createBindGroup({
    layout: state.bindGroupLayout,
    entries: [
      { binding: 0, resource: state.sampler },
      { binding: 1, resource: state.texB.createView() },
      { binding: 2, resource: state.texA.createView() },
      { binding: 3, resource: { buffer: state.uniformBuffer } },
    ],
  })
}

function createGpuTexture(state: WebGpuState, width: number, height: number): GpuTextureLike {
  return state.device.createTexture({
    size: [width, height, 1],
    format: 'rgba8unorm',
    usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST | GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  })
}

function ensureGpuTextures(state: WebGpuState, width: number, height: number): boolean {
  if (
    state.texA && state.texB
    && state.texAWidth === width && state.texAHeight === height
    && state.texBWidth === width && state.texBHeight === height
  ) {
    return false
  }
  state.texA?.destroy()
  state.texB?.destroy()
  state.texA = createGpuTexture(state, width, height)
  state.texB = createGpuTexture(state, width, height)
  state.texAWidth = width
  state.texAHeight = height
  state.texBWidth = width
  state.texBHeight = height
  rebuildBindGroups(state)
  state.texWidth = width
  state.texHeight = height
  state.activeSlot = 0
  state.hasTexture = false
  return true
}

/**
 * Allocates or reuses ONLY the next ping-pong texture slot at `(width, height)`,
 * keeping the previous slot intact even across resolution jumps (e.g. 104x152
 * latent preview -> 554x810 or 832x1216 final VAE artwork).
 */
function prepareTargetSlot(
  state: WebGpuState,
  width: number,
  height: number,
  hasImageFrame: boolean,
): { target: GpuTextureLike; nextSlot: 0 | 1; hadPrev: boolean } {
  const canKeepPrev = hasImageFrame && state.hasTexture && Boolean(state.texA && state.texB)
  if (!canKeepPrev) {
    ensureGpuTextures(state, width, height)
    return { target: state.texA!, nextSlot: 0, hadPrev: false }
  }
  const nextSlot: 0 | 1 = state.activeSlot === 0 ? 1 : 0
  if (nextSlot === 1) {
    if (!state.texB || state.texBWidth !== width || state.texBHeight !== height) {
      state.texB?.destroy()
      state.texB = createGpuTexture(state, width, height)
      state.texBWidth = width
      state.texBHeight = height
      rebuildBindGroups(state)
    }
    state.texWidth = width
    state.texHeight = height
    return { target: state.texB!, nextSlot: 1, hadPrev: true }
  }
  if (!state.texA || state.texAWidth !== width || state.texAHeight !== height) {
    state.texA?.destroy()
    state.texA = createGpuTexture(state, width, height)
    state.texAWidth = width
    state.texAHeight = height
    rebuildBindGroups(state)
  }
  state.texWidth = width
  state.texHeight = height
  return { target: state.texA!, nextSlot: 0, hadPrev: true }
}

function ensureRawUploadTexture(state: WebGpuState, width: number, height: number): GpuTextureLike {
  if (state.rawTex && state.rawTexWidth === width && state.rawTexHeight === height && state.rawBindGroup) {
    return state.rawTex
  }
  state.rawTex?.destroy()
  state.rawTex = createGpuTexture(state, width, height)
  state.rawTexWidth = width
  state.rawTexHeight = height
  state.rawBindGroup = state.device.createBindGroup({
    layout: state.despeckleBindGroupLayout,
    entries: [
      { binding: 0, resource: state.sampler },
      { binding: 1, resource: state.rawTex.createView() },
    ],
  })
  return state.rawTex
}

function runDespecklePass(state: WebGpuState, targets: GpuTextureLike[]): void {
  if (!state.rawBindGroup || targets.length === 0) return
  const encoder = state.device.createCommandEncoder()
  for (const dst of targets) {
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: dst.createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    })
    pass.setPipeline(state.despecklePipeline)
    pass.setBindGroup(0, state.rawBindGroup)
    pass.draw(3)
    pass.end()
  }
  state.device.queue.submit([encoder.finish()])
}

export function ensurePlaceholderGpuTexture(state: WebGpuState): void {
  if (state.hasTexture && state.texA && state.texB) return
  ensureGpuTextures(state, 1, 1)
  const pixel = new Uint8Array([252, 249, 244, 255])
  state.device.queue.writeTexture({ texture: state.texA! }, pixel, { bytesPerRow: 4, rowsPerImage: 1 }, { width: 1, height: 1 })
  state.device.queue.writeTexture({ texture: state.texB! }, pixel, { bytesPerRow: 4, rowsPerImage: 1 }, { width: 1, height: 1 })
  state.hasTexture = true
}

// Keep the source-specific copy zero-copy; slot selection and despeckle must be identical
// for shared RGBA bytes, decoded JPEG frames and regular image URLs.
export function uploadPreviewTexture(
  state: WebGpuState, width: number, height: number, hasImageFrame: boolean, final: boolean,
  write: (destination: GpuTextureLike) => void,
): boolean {
  const { target, nextSlot, hadPrev } = prepareTargetSlot(state, width, height, hasImageFrame)
  if (final) {
    state.activeSlot = hadPrev ? nextSlot : 0
    if (hadPrev) {
      write(target)
    } else {
      write(state.texA!)
      write(state.texB!)
      state.hasTexture = true
    }
  } else {
    write(ensureRawUploadTexture(state, width, height))
    state.activeSlot = hadPrev ? nextSlot : 0
    runDespecklePass(state, hadPrev ? [target] : [state.texA!, state.texB!])
    if (!hadPrev) state.hasTexture = true
  }
  return hadPrev
}

export function createPreviewGpuSession(
  canvas: HTMLCanvasElement, isDisposed: () => boolean, onReady: () => void, onLost: () => void,
) {
  let gpu: WebGpuState | null = null
  let gpuInitAttempted = false
  let gpuInitPromise: Promise<WebGpuState | null> | null = null

  function destroyGpu(): void {
    if (!gpu) return
    try {
      gpu.rawTex?.destroy()
      gpu.texA?.destroy()
      gpu.texB?.destroy()
      gpu.uniformBuffer.destroy()
      gpu.context.unconfigure?.()
      gpu.device.destroy()
    } catch {
      // Device may already be lost.
    }
    gpu = null
  }

  async function initWebGpu(): Promise<WebGpuState | null> {
    if (gpu) return gpu
    if (gpuInitAttempted || isDisposed()) return null
    if (gpuInitPromise) return gpuInitPromise
    gpuInitPromise = (async (): Promise<WebGpuState | null> => {
      gpuInitAttempted = true
      const gpuApi = (navigator as unknown as { gpu?: GpuApiLike }).gpu
      if (!gpuApi || typeof gpuApi.requestAdapter !== 'function') return null
      try {
        const adapter = await gpuApi.requestAdapter({ powerPreference: 'high-performance' })
        if (!adapter || adapter.isFallbackAdapter || adapter.info?.isFallbackAdapter || isDisposed()) return null
        const device = await adapter.requestDevice()
        if (!device || isDisposed()) {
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
        const despeckleModule = device.createShaderModule({ code: DESPECKLE_SHADER })
        const despecklePipeline = device.createRenderPipeline({
          layout: 'auto',
          vertex: { module: despeckleModule, entryPoint: 'vs_main' },
          fragment: { module: despeckleModule, entryPoint: 'fs_despeckle', targets: [{ format: 'rgba8unorm' }] },
          primitive: { topology: 'triangle-list' },
        }) as { getBindGroupLayout(index: number): unknown }
        const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
        const uniformBuffer = device.createBuffer({
          size: UNIFORM_BYTE_LENGTH,
          usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
        })
        const state: WebGpuState = {
          device,
          context,
          pipeline,
          despecklePipeline,
          despeckleBindGroupLayout: despecklePipeline.getBindGroupLayout(0),
          sampler,
          bindGroupLayout: pipeline.getBindGroupLayout(0),
          uniforms: new Float32Array(UNIFORM_BYTE_LENGTH / Float32Array.BYTES_PER_ELEMENT),
          uniformBuffer,
          rawTex: null,
          rawTexWidth: 0,
          rawTexHeight: 0,
          rawBindGroup: null,
          texA: null,
          texB: null,
          texAWidth: 0,
          texAHeight: 0,
          texBWidth: 0,
          texBHeight: 0,
          bindGroupAB: null,
          bindGroupBA: null,
          activeSlot: 0,
          hasTexture: false,
          texWidth: 0,
          texHeight: 0,
        }
        ensurePlaceholderGpuTexture(state)
        gpu = state
        onReady()
        void device.lost.then(() => {
          if (gpu === state) onLost()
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

  return { get state() { return gpu }, init: initWebGpu, destroy: destroyGpu }
}
