import { onDeactivated, onScopeDispose, ref, watch } from 'vue'
import { apiClient } from '@/api/client'
import { acceptDirectImageRequest, cancelDirectImageRequest, fetchResultImage, waitForDirectImageJob } from '@/api/directImageApi'
import { useSdCppPrewarm } from '@/composables/prompt/useSdCppPrewarm'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { assertWorkspaceMediaAuthority, workspaceMediaSource } from '@/platform/desktop/workspaceMediaSource'
import { PreviewQueue } from './previewQueue'

export const LIVE_ANIMA_MODEL = 'anima-miaomiao-8step-v1.0-sdcpp'

interface Draft {
  width: number
  height: number
  prompt: string
  negative: string
  strength: number
  grow: number
  seed?: number | null
  loraId?: string
  loraStrength?: number | null
}

interface PreviewDeps {
  available(): boolean
  revision(): number
  stroke(): number
  painting(): boolean
  draft(): Draft | null
  original(signal: AbortSignal): Promise<Blob | null>
  mask(): Promise<Blob | null>
  apply(file: File): void
  promote?(blob: Blob): void
}

async function upload(blob: Blob, signal: AbortSignal): Promise<string> {
  const source = workspaceMediaSource(blob)
  const result = await apiClient.request<{ ok: boolean; name: string }>(source ? '/api/workspace/anima-images' : '/api/anima/images/raw', {
    method: 'POST', signal, timeoutMs: 30_000,
    ...(source ? { body: { source: 'workspace', alias: source.alias, sha256: source.sha256, bytes: source.bytes } }
      : { headers: { 'Content-Type': 'application/octet-stream' }, body: blob }),
  })
  if (source) assertWorkspaceMediaAuthority(source.authority)
  signal.throwIfAborted()
  if (!result.ok || !result.name) throw new Error('预览图片准备失败')
  return result.name
}

// Turn the stroke alpha into ink for image-to-image guidance. The original
// and its editable mask remain untouched until the user accepts the preview.
async function sketch(base: Blob, mask: Blob, size: Draft): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = size.width
  canvas.height = size.height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建草图画布')
  const strokes = await createImageBitmap(mask)
  try { ctx.drawImage(strokes, 0, 0, size.width, size.height) } finally { strokes.close() }
  ctx.globalCompositeOperation = 'source-in'
  ctx.fillStyle = '#242329'
  ctx.fillRect(0, 0, size.width, size.height)
  ctx.globalCompositeOperation = 'destination-over'
  const source = await createImageBitmap(base)
  try { ctx.drawImage(source, 0, 0, size.width, size.height) } finally { source.close() }
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('导出草图失败')), 'image/png'))
}

export function useLiveInpaintPreview(deps: PreviewDeps) {
  const enabled = ref(false), sketchMode = ref(false), compare = ref(false)
  const previewUrl = ref(''), status = ref(''), busy = ref(false)
  let result: Blob | null = null
  let lastUsedLora = false
  let source: { revision: number; session: string; name: string } | null = null
  let seed = 1

  useSdCppPrewarm(() => {
    if (!enabled.value || !deps.available()) return null
    const draft = deps.draft()
    return draft && {
      family: 'anima',
      modelId: LIVE_ANIMA_MODEL,
      width: draft.width,
      height: draft.height,
      livePreview: true,
      ...(draft.loraId ? { loraId: draft.loraId, ...(typeof draft.loraStrength === 'number' ? { loraStrength: draft.loraStrength } : {}) } : {}),
    }
  }, () => !busy.value)

  function release() {
    if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
    previewUrl.value = ''
    result = null
    compare.value = false
  }

  const queue = new PreviewQueue<Blob | null>(blob => {
    busy.value = false
    release()
    if (!blob) { status.value = '画一笔，松开后预览'; return }
    result = blob
    previewUrl.value = URL.createObjectURL(blob)
    status.value = lastUsedLora ? '已更新 · 8 步试画（含角色 LoRA）' : '已更新 · 8 步试画'
  }, error => {
    busy.value = false
    release()
    status.value = error instanceof Error ? error.message : '预览失败，请重新落笔'
  })

  function reset() {
    queue.clear()
    release()
    source = null
    busy.value = false
    status.value = ''
  }

  async function render(draft: Draft, draw: boolean, signal: AbortSignal) {
    const session = imageMediaSession(), revision = deps.revision()
    const mask = await deps.mask()
    signal.throwIfAborted()
    if (!mask) return null
    const owner = runtimeResourceIdentity()
    const key = crypto.randomUUID()
    let initImage: string, maskImage: string | undefined
    if (draw) {
      const original = await deps.original(signal)
      if (!original) throw new Error('无法读取草图底图')
      initImage = await upload(await sketch(original, mask, draft), signal)
    } else {
      if (!source || source.revision !== revision || source.session !== session) {
        const original = await deps.original(signal)
        if (!original) throw new Error('无法读取重绘原图')
        const name = await upload(original, signal)
        signal.throwIfAborted()
        source = { revision, session, name }
      }
      initImage = source.name
      maskImage = await upload(mask, signal)
    }
    signal.throwIfAborted()
    if (session !== imageMediaSession() || owner !== runtimeResourceIdentity()) throw new Error('图片连接已更换')
    let submitted = false, settled = false
    lastUsedLora = Boolean(draft.loraId)
    try {
      const job = await acceptDirectImageRequest('anima', {
        modelId: LIVE_ANIMA_MODEL, steps: 8, cfg: 1, sampler: 'euler', scheduler: 'normal',
        width: draft.width, height: draft.height, prompt: draft.prompt, negative: draft.negative,
        seed: draft.seed ?? seed, teaCache: false, initImage, denoisingStrength: draft.strength,
        ...(maskImage ? { maskImage, growMaskBy: draft.grow } : {}),
        ...(draft.loraId ? { loraId: draft.loraId, ...(typeof draft.loraStrength === 'number' ? { loraStrength: draft.loraStrength } : {}) } : {}),
      }, key, { signal, interactive: true, onSubmitting: () => { submitted = true } })
      const complete = await waitForDirectImageJob('anima', job.id, signal, {
        timeoutMs: 180_000, intervalMs: 90, immediate: true,
      })
      settled = true
      return await fetchResultImage(complete.resultUrl, signal)
    } finally {
      // Cancel by the original request key even if the submit reply was lost.
      if (submitted && !settled) await stopPreview(key, owner)
    }
  }

  async function stopPreview(key: string, owner: string) {
    // A cancellation receipt can precede the GPU actually becoming idle.
    // Keep the next stroke pending while the previous job drains.
    const cleanup = AbortSignal.timeout(3000)
    const previous = await cancelDirectImageRequest('anima', key, owner, undefined, cleanup).catch(() => null)
    if (!previous || previous.upstreamSettled || owner !== runtimeResourceIdentity()) return
    await waitForDirectImageJob('anima', previous.id, cleanup, {
      timeoutMs: 3000, intervalMs: 60,
    }).catch(() => {}) // Cancelled jobs are reported as terminal errors.
  }

  watch([deps.available, deps.revision, imageMediaSession], () => {
    enabled.value = false
    reset()
  }, { flush: 'sync' })
  watch(enabled, value => {
    reset()
    if (value) seed = crypto.getRandomValues(new Uint32Array(1))[0]! & 0x7fffffff
    else sketchMode.value = false
  }, { flush: 'sync' })

  watch([enabled, sketchMode, deps.stroke, deps.painting, deps.draft], () => {
    queue.clear()
    release()
    busy.value = false
    if (!enabled.value || !deps.available() || deps.painting()) return
    const draft = deps.draft(), draw = sketchMode.value
    if (!draft?.prompt) { status.value = '先写下希望看到的内容'; return }
    if (!deps.stroke()) { status.value = '画一笔，松开后预览'; return }
    busy.value = true
    status.value = '正在试画…'
    queue.schedule(signal => render(draft, draw, signal))
  }, { flush: 'sync' })

  function apply() {
    if (!result || busy.value) return
    const file = new File([result], 'anima-preview.png', { type: result.type })
    enabled.value = false
    deps.apply(file)
  }
  function promote() {
    if (!result || busy.value || !deps.promote) return
    const blob = result
    enabled.value = false
    deps.promote(blob)
  }
  onDeactivated(() => { enabled.value = false; reset() })
  onScopeDispose(reset)
  return { enabled, sketchMode, previewUrl, status, busy, compare, apply, promote }
}
