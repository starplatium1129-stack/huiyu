import { ApiClientError } from '@/api/client'
import { generationApi, type GenerationJobEnvelope, mediaStatusApi } from '@/api/generationApi'
import { AcceptedTaskTerminalError } from '@/application/artwork/taskResultIdentity'
import { tPlatformRuntime } from '@/i18n/platformRuntime'
interface SDStatus { online: boolean; checkpoint: string; samplers: string[]; models: string[]; schedulers: string[]; upscalers: string[] }
const isSdRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
function sdOptionName(value: unknown, fields: string[]): string {
  if (typeof value === 'string') return value.trim()
  if (!isSdRecord(value)) return ''
  for (const field of fields) if (typeof value[field] === 'string' && value[field].trim()) return value[field].trim()
  return ''
}
function parseSDOptionList(value: unknown, fields: string[] = ['name']): string[] {
  return Array.isArray(value) ? value.map(item => sdOptionName(item, fields)).filter(Boolean) : []
}
function parseSDStatus(value: unknown): SDStatus {
  const status = isSdRecord(value) ? value : {}
  return {
    online: status.online === true, checkpoint: typeof status.checkpoint === 'string' ? status.checkpoint : '',
    models: parseSDOptionList(status.models, ['title', 'model_name', 'name']),
    samplers: parseSDOptionList(status.samplers),
    schedulers: parseSDOptionList(status.schedulers, ['name', 'label']),
    upscalers: parseSDOptionList(status.upscalers),
  }
}
import { runtimeFetch } from '../runtimeUrl'
interface WebGenerationStatus {
  online: boolean; checkpoint?: string; models?: string[]; samplers?: string[]; schedulers?: string[]; upscalers?: string[]
}
/** The existing Web gateway capability fallback is loaded when status is requested. */
export async function readWebGenerationStatus(): Promise<WebGenerationStatus> {
  const generation = await generationApi.getStatus().catch(() => null)
  if (generation) return { online: generation.online === true, checkpoint: generation.checkpoint || '',
    models: generation.checkpoint ? [generation.checkpoint] : [], samplers: generation.samplers || [], schedulers: generation.schedulers || [], upscalers: generation.capabilities?.hiresUpscalers || [] }
  let previous: WebGenerationStatus = { online: false }
  try { const value = parseSDStatus(await mediaStatusApi.getSDStatus()); previous = value; if (value.online) return value } catch {}
  try {
    const [models, samplers, schedulers] = await Promise.all([
      runtimeFetch('/sdapi/v1/sd-models', { cache: 'no-store' }),
      runtimeFetch('/sdapi/v1/samplers', { cache: 'no-store' }).catch(() => null),
      runtimeFetch('/sdapi/v1/schedulers', { cache: 'no-store' }).catch(() => null),
    ])
    if (!models.ok) return { ...previous, online: false }
    return { ...previous, online: true, models: parseSDOptionList(await models.json(), ['title', 'model_name', 'name']),
      ...(samplers?.ok ? { samplers: parseSDOptionList(await samplers.json()) } : {}),
      ...(schedulers?.ok ? { schedulers: parseSDOptionList(await schedulers.json(), ['name', 'label']) } : {}) }
  } catch { return { ...previous, online: false } }
}
export function cancelWebGeneration(id: string) { return generationApi.deleteJob(id) }
/** Owns the Web request lifecycle; desktop durable jobs use a different execution owner. */
export async function observeWebGeneration(id: string, options: {
  signal: AbortSignal; steps?: number; hires?: boolean; hiresSteps?: number;

  accepted(id: string, provider: 'comfy' | 'webui'): void | Promise<void>;
  progress(state: { status: string; progress?: number | null; text?: string }): void;
}) {
  const { signal } = options
  signal.throwIfAborted()
  if (!id) throw new Error(tPlatformRuntime('gsMissingId'))
  const accepted = await generationApi.getJob(id, { signal })
  if (accepted.job.id !== id) throw new Error(tPlatformRuntime('gsIdMismatch'))
  signal.throwIfAborted()
  const provider = accepted.job.provider === 'comfy' ? 'comfy' : 'webui'
  await options.accepted(accepted.job.id, provider)
  let job = accepted.job
  const started = Date.now(), deadline = started + 20 * 60 * 1000
  // This threshold changes explanatory copy only. It never invents progress or cancels work.
  const estimated = ((Number(options.steps) || 30) + (options.hires ? (Number(options.hiresSteps) || 0) * 2.25 : 0)) * 2000 + 30000
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    options.progress({ status: job.status === 'succeeded' ? 'running' : job.status })
    if (job.status === 'failed') throw new AcceptedTaskTerminalError(job.id, 'failed', job.error || tPlatformRuntime('gsFailed'))
    if (job.status === 'cancelled') throw new AcceptedTaskTerminalError(job.id, 'cancelled', tPlatformRuntime('gsCancelled'))
    if (job.status === 'succeeded' && job.resultUrl) break
    await new Promise(resolve => setTimeout(resolve, 700)); signal.throwIfAborted()
    let state: GenerationJobEnvelope
    try { state = await generationApi.getJob(job.id, { signal }) }
    catch (error) {
      signal.throwIfAborted()
      // Acceptance already owns a job. Retry its read, never its submission;
      // a transient disconnect must not expose a new-generation retry as failure.
      if (error instanceof ApiClientError && (error.kind === 'network' || error.kind === 'timeout'
        || error.kind === 'http' && error.status >= 500)) {
        options.progress({ status: job.status, progress: null, text: tPlatformRuntime('gsReconnecting') })
        continue
      }
      throw error
    }
    signal.throwIfAborted()
    if (!state.job) throw new Error(tPlatformRuntime('gsStatusInvalid'))
    if (state.job.id !== accepted.job.id) throw new Error(tPlatformRuntime('gsIdMismatch'))
    job = state.job
    const elapsed = Date.now() - started
    options.progress({ status: job.status === 'succeeded' ? 'running' : job.status,
      progress: job.status === 'succeeded' ? 100 : typeof job.progress === 'number' ? Math.round(job.progress * 100) : null,
      text: (job.progressText || (provider === 'comfy' ? tPlatformRuntime('gsComfyRunning') : tPlatformRuntime('gsWebuiRunning')))
        + tPlatformRuntime('gsWaited', { seconds: Math.max(0, Math.round(elapsed / 1000)) })
        + (elapsed > Math.max(120000, estimated * 2.5) ? tPlatformRuntime('gsSlowWarn') : '') })
  }
  if (job.status !== 'succeeded' || !job.resultUrl) throw new Error(tPlatformRuntime('gsObserveTimeout'))
  const response = await runtimeFetch(job.resultUrl, { cache: 'no-store', signal }); signal.throwIfAborted()
  if (!response.ok || !String(response.headers.get('content-type') || '').startsWith('image/')) throw new Error(tPlatformRuntime('gsNotImage'))
  const blob = await response.blob(); signal.throwIfAborted()
  if (!blob.size) throw new Error(tPlatformRuntime('gsEmpty'))
  return { blob, seed: job.metadata?.seed ?? job.seed ?? null }
}
