import {
  interrogateRecord, parseAssistLayout, referenceCharacterCount,
} from '../application/artwork/interrogateLayout.ts'
import type { InterrogateMode, InterrogateResult, InterrogateSubjectMode } from '../types/generation.ts'
import { runtimeFetch } from '@/platform/runtimeUrl'
import { tApiRuntime } from '@/i18n/apiRuntime'
import { readInterrogateReadiness } from './generationApi'
import type { MediaSource } from '@/platform/desktop/workspaceMediaSource'
import type { CastMember, PromptPlan, DraftReferenceInput } from '@/types/prompt'
import { compileMossLayout, type MossCanvasSize } from '@/utils/mossLayout'

export type { InterrogateAssistLayout, InterrogateAssistLayoutCanvas, InterrogateAssistLayoutItem } from '../types/generation'

/** Keep the model's categories separate; never turn character/style/meta rows into general tags. */
function decodeInterrogateResult(value: unknown, mode: InterrogateMode): InterrogateResult {
  const data = interrogateRecord(value)
  if (data?.engine === 'heuristic') {
    throw new Error(tApiRuntime('interrogateRetryLater'))
  }
  const scores = interrogateRecord(data?.scores)
  const rating = interrogateRecord(data?.rating)
  if (!data || data.engine !== 'pixai' || !Array.isArray(data.tags) || typeof data.caption !== 'string' || !scores || !rating) {
    throw new Error(tApiRuntime('interrogateBadResult'))
  }
  const assistLayout = data.assistLayout === undefined ? undefined : parseAssistLayout(data.assistLayout)
  return {
    engine: 'pixai',
    model: 'pixai-tagger-v1.0',
    mode,
    threshold: typeof data.threshold === 'number' ? data.threshold : 0.17,
    tags: data.tags as string[],
    scores: { ...scores } as Record<string, number>,
    characterTags: Array.isArray(data.characterTags) ? [...(data.characterTags as string[])] : [],
    caption: data.caption,
    copyrightTags: Array.isArray(data.copyrightTags) ? [...(data.copyrightTags as string[])] : [],
    styleTags: Array.isArray(data.styleTags) ? [...(data.styleTags as string[])] : [],
    rating: {
      general: Number(rating.general ?? 0),
      sensitive: Number(rating.sensitive ?? 0),
      questionable: Number(rating.questionable ?? 0),
      explicit: Number(rating.explicit ?? 0),
    },
    ...(data.captionDerived === 'pixai-tags' ? { captionDerived: 'pixai-tags' as const } : {}),
    ...(typeof data.warning === 'string' ? { warning: data.warning } : {}),
    ...(typeof data.assistUsed === 'boolean' ? { assistUsed: data.assistUsed } : {}),
    ...(data.assistProvider === 'chatgpt' || data.assistProvider === 'api' ? { assistProvider: data.assistProvider } : {}),
    ...(typeof data.assistModel === 'string' ? { assistModel: data.assistModel } : {}),
    ...(typeof data.assistFallbackReason === 'string' ? { assistFallbackReason: data.assistFallbackReason } : {}),
    ...(data.assistSubjectMode === 'free' || data.assistSubjectMode === 'bound' ? { assistSubjectMode: data.assistSubjectMode } : {}),
    ...(assistLayout ? { assistLayout } : {}),
    ...(typeof data.cacheHit === 'boolean' ? { cacheHit: data.cacheHit } : {}),
    ...(typeof data.cachedAt === 'number' && Number.isFinite(data.cachedAt) ? { cachedAt: data.cachedAt } : {}),
  }
}

interface InterrogateRequestOptions {
  subjectMode?: InterrogateSubjectMode
  layout?: boolean
  noCache?: boolean
}

function interrogateFailure(status: number): string {
  return status === 413 ? tApiRuntime('imageTooLarge')
    : status === 429 ? tApiRuntime('rateLimited')
    : status === 400 ? tApiRuntime('imageUnreadable')
    : status === 403 ? tApiRuntime('interrogateLocalOnly')
    : status === 404 || status >= 500 ? tApiRuntime('interrogateServiceDown')
    : tApiRuntime('interrogateFailed')
}

/** Convert non-PNG browser images (JPEG/WebP) to PNG so the native PNG decoder never rejects them. */
async function normalizeInterrogateBlob(file: Blob, signal: AbortSignal): Promise<Blob> {
  if (file.type === 'image/png' || typeof createImageBitmap !== 'function' || typeof document === 'undefined') return file
  let bitmap: ImageBitmap | null = null
  try {
    bitmap = await createImageBitmap(file)
    signal.throwIfAborted()
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return file
    ctx.drawImage(bitmap, 0, 0)
    const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
    return png && png.size ? png : file
  } catch (error) {
    if (signal.aborted) throw error
    return file
  } finally {
    bitmap?.close()
  }
}

/** Both callers have checked readiness and own cancellation before reaching image I/O. */
export async function interrogateImageFile(file: Blob, signal: AbortSignal,
  mode: InterrogateMode = 'tag', threshold = 0.17, assist = false,
  options: InterrogateRequestOptions = {}): Promise<InterrogateResult> {
  signal.throwIfAborted()
  if (!file.size) throw new Error(tApiRuntime('selectImage'))
  if (file.size > 20 * 1024 * 1024) throw new Error(tApiRuntime('imageOver20Mb'))
  if (!file.type.startsWith('image/')) throw new Error(tApiRuntime('imagesOnly'))
  const query = new URLSearchParams({ mode, threshold: String(threshold) })
  const [payload, personal] = await Promise.all([
    normalizeInterrogateBlob(file, signal),
    assist ? (await import('./interrogateChatSettings')).interrogateRoomHeaders(signal, true) : Promise.resolve({}),
  ])
  signal.throwIfAborted()
  // Older runtimes only enable external assistance for assist=1. They
  // safely keep the local result instead of picking a provider on our behalf.
  if (assist) query.set('assist', 'room')
  if (options.subjectMode === 'free' || options.subjectMode === 'bound') {
    query.set('subjectMode', options.subjectMode)
  }
  if (assist && options.layout) query.set('layout', '1')
  if (options.noCache) query.set('noCache', '1')
  const response = await runtimeFetch(`/api/interrogate/raw?${query}`, { method: 'POST', signal,
    ...(assist ? { redirect: 'error' } : {}),
    headers: { 'Content-Type': 'application/octet-stream', ...personal }, body: payload })
  const result = await readResult(response, signal, mode)
  if (assist && !result.assistUsed && !result.warning) {
    return { ...result, warning: tApiRuntime('assistFallbackWarning') }
  }
  return result
}

async function readResult(response: Response, signal: AbortSignal, mode: InterrogateMode): Promise<InterrogateResult> {
  const json: unknown = await response.json().catch(() => null)
  signal.throwIfAborted()
  const envelope = json && typeof json === 'object' && !Array.isArray(json) ? json as Record<string, unknown> : null
  if (!response.ok || !envelope || envelope.ok !== true) {
    const message = typeof envelope?.error === 'string' ? envelope.error
      : typeof envelope?.message === 'string' ? envelope.message : ''
    console.warn('[interrogate] Request failed', { status: response.status, message })
    throw new Error(interrogateFailure(response.status))
  }
  return decodeInterrogateResult(envelope, mode)
}

/** Companion uses the same local PixAI readiness and response contracts as the workbench. */
export async function interrogateImage(source: string | Readonly<MediaSource>, signal: AbortSignal): Promise<InterrogateResult> {
  const ready = await readInterrogateReadiness(signal)
  if (ready.state !== 'ready') throw new Error(ready.message)
  const active = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
  try {
    if (typeof source !== 'string') {
      const { alias, sha256, bytes, mime } = source
      const response = await runtimeFetch('/api/workspace/interrogate', { method: 'POST', signal: active,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: 'workspace', alias, sha256, bytes, mime }) })
      return await readResult(response, active, 'tag')
    }
    const response = await runtimeFetch(source, { signal: active })
    if (!response.ok) throw new Error(tApiRuntime('refImageUnreadable'))
    const blob = await response.blob()
    return await interrogateImageFile(blob, active)
  } catch (error) {
    if (active.aborted && !signal.aborted) throw new Error(tApiRuntime('interrogateTimeout'))
    throw error
  }
}

interface FuseCastMemberPayload {
  slot: string
  name: string
  identity: string
  outfitMode: 'reference' | 'explicit' | 'none'
  outfit: string
  action: string
}

interface FuseCastResult {
  fused: boolean
  prompt: string
  provider?: string | null
  model?: string | null
  cacheHit?: boolean
  warning?: string
}

function buildCastSummaryPayload(
  plan: PromptPlan | null,
  cast: readonly CastMember[],
  reference: DraftReferenceInput | null,
): FuseCastMemberPayload[] {
  const subjects = plan?.mossLayout?.subjects ?? []
  const refBoxes = referenceCharacterCount(reference?.layout)
  const useReference = refBoxes >= cast.length && refBoxes > 0
  return subjects.map((subject, index) => {
    const member = cast[index]
    const outfitMode: FuseCastMemberPayload['outfitMode'] = member?.outfitId === 'none'
      ? 'none'
      : subject.outfitExplicit || !useReference
        ? 'explicit'
        : 'reference'
    return {
      slot: `#${index + 1}`,
      name: subject.name || member?.name || member?.characterId || `Character ${index + 1}`,
      identity: subject.identityCaption || subject.caption || '',
      outfitMode,
      outfit: outfitMode === 'explicit' ? (subject.outfitCaption || '') : '',
      action: subject.action || '',
    }
  })
}

/**
 * Best-effort Chat-API semantic fusion for multi-character MOSS layouts.
 * Always falls back cleanly to `draftPrompt` when offline, unconfigured, or timed out.
 */
export async function warmupInterrogate(): Promise<void> {
  try {
    await runtimeFetch('/api/interrogate/warmup', {
      method: 'POST',
      signal: AbortSignal.timeout(4_000),
      redirect: 'error',
    })
  } catch { /* best-effort background warmup */ }
}

export async function fuseMossCastPrompt(params: {
  draftPrompt: string
  size: MossCanvasSize
  plan: PromptPlan | null
  cast: readonly CastMember[]
  interaction: string
  userDescription: string
  reference: DraftReferenceInput | null
  signal?: AbortSignal
}): Promise<FuseCastResult> {
  const { draftPrompt, plan, cast, interaction, userDescription, reference } = params
  const timeout = AbortSignal.timeout(18_000)
  const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout
  const fallback: FuseCastResult = { fused: false, prompt: draftPrompt, warning: tApiRuntime('fuseFallback') }
  try {
    const { interrogateChatHeaders } = await import('./interrogateChatSettings')
    const personal = await interrogateChatHeaders(signal, true).catch(() => ({}))
    const response = await runtimeFetch('/api/interrogate/fuse-cast', {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...personal },
      body: JSON.stringify({
        draftPrompt,
        cast: buildCastSummaryPayload(plan, cast, reference),
        interaction: interaction.trim() || undefined,
        userDescription: userDescription.trim() || undefined,
        referenceScene: reference?.layout?.scene || undefined,
      }),
    })
    if (!response.ok) return fallback
    const data = await response.json().catch(() => null) as Record<string, unknown> | null
    if (data && data.ok === true && data.fused === true && typeof data.prompt === 'string' && data.prompt.trim()) {
      return {
        fused: true,
        prompt: compileMossLayout(data.prompt, params.size, true).prompt,
        provider: typeof data.provider === 'string' ? data.provider : null,
        model: typeof data.model === 'string' ? data.model : null,
        cacheHit: data.cacheHit === true,
      }
    }
  } catch {
    if (params.signal?.aborted) return { fused: false, prompt: draftPrompt }
    if (timeout.aborted) return { ...fallback, warning: tApiRuntime('fuseTimeout') }
  }
  return fallback
}
