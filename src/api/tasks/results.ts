import { parseRuntimeResultPath } from '../../application/artwork/taskResultIdentity'
import { tApiTasks } from '../../i18n/apiTasks'
import { desktopRuntimeFetch, assertRuntimeTaskSession } from '../../platform/desktop/runtime.ts'
import type { TaskRecord } from '../../../types/tasks'
import { downloadBlob } from '../../utils/artworkDownload'
import { rememberWorkspaceMedia, workspaceMediaAuthority, assertWorkspaceMediaAuthority } from '../../platform/desktop/workspaceMediaSource'
import { IMAGE_RESULT_RETRY_BYTES, readImageResultBody } from '../imageResultBody'
import { ensureAuthority, base } from './transport'
import { getRuntimeTaskSummary } from './commands'

export const runtimeResultPath = (task: Pick<TaskRecord, 'taskId'>, index = 0) => `${base}/${encodeURIComponent(task.taskId)}/results/${index}`
/** Known records avoid another GET, never the output and session checks. */
export async function resolveRuntimeResult(url: string, signal?: AbortSignal, knownTask?: TaskRecord) {
  ensureAuthority(); signal?.throwIfAborted()
  const result = parseRuntimeResultPath(url)
  if (!result) throw new Error(tApiTasks('resultUrlInvalid'))
  const authority = workspaceMediaAuthority()
  // Result references and session identity are in the summary; media readers
  // do not need to reload private input recipes or checkpoint trees.
  const task = knownTask ?? await getRuntimeTaskSummary(result.taskId, signal)
  signal?.throwIfAborted(); assertWorkspaceMediaAuthority(authority); assertRuntimeTaskSession(task)
  if (task.taskId !== result.taskId) throw new Error(tApiTasks('resultSourceMismatch'))
  const media = task.resultRefs.find(value => value.index === result.index)
  if (!media || typeof media.alias !== 'string' || !media.alias || typeof media.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(media.sha256)
    || !Number.isSafeInteger(media.bytes) || media.bytes <= 0 || typeof media.mime !== 'string' || !/^(image|video)\//.test(media.mime))
    throw new Error(tApiTasks('resultSourceIncomplete'))
  return Object.freeze({ path: url, authority, media: Object.freeze({ ...media }) })
}
async function readRuntimeResult(source: Awaited<ReturnType<typeof resolveRuntimeResult>>, signal?: AbortSignal): Promise<Blob> {
  const media = source.media
  const videoTransfer = media.mime.startsWith('video/') ? new AbortController() : undefined
  const deadline = videoTransfer?.signal ?? AbortSignal.timeout(120_000)
  const requestSignal = AbortSignal.any([deadline, ...(signal ? [signal] : [])])
  let stalled: ReturnType<typeof setTimeout> | undefined
  const refreshVideoDeadline = () => {
    if (!videoTransfer) return
    clearTimeout(stalled)
    stalled = setTimeout(() => videoTransfer.abort(new DOMException(tApiTasks('videoStalled'), 'TimeoutError')), 120_000)
  }
  refreshVideoDeadline()
  let response: Response | undefined
  const read = async () => {
    requestSignal.throwIfAborted()
    assertWorkspaceMediaAuthority(source.authority)
    const result = await desktopRuntimeFetch(source.path, { cache: 'no-store', signal: requestSignal })
    response = result
    if (!result.ok) throw new Error(tApiTasks('resultUnavailable'))
    if (result.headers.get('X-Workspace-Media-Sha256') !== media.sha256
      || Number(result.headers.get('X-Workspace-Media-Total-Bytes')) !== media.bytes
      || result.headers.get('X-Workspace-Media-Mime') !== media.mime
      || result.headers.get('X-Workspace-Media-Offset') !== '0') throw new Error(tApiTasks('resultSourceInconsistent'))
    return result
  }
  try {
    const initial = await read()
    // Do not bring videos or oversized results into the in-memory retry path.
    let blob: Blob
    if (videoTransfer) {
      if (!initial.body) throw new Error(tApiTasks('videoNoBody'))
      let received = 0
      const stream = initial.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, output) {
          if (!chunk.byteLength) return
          received += chunk.byteLength
          if (received > media.bytes) throw new Error(tApiTasks('videoSizeMismatch'))
          refreshVideoDeadline()
          output.enqueue(chunk)
        },
        flush() {
          if (received !== media.bytes) throw new Error(tApiTasks('videoIncomplete'))
        },
      }), { signal: requestSignal })
      blob = await new Response(stream, { headers: { 'Content-Type': initial.headers.get('Content-Type') ?? media.mime } }).blob()
    } else {
      blob = media.mime.startsWith('image/') && media.bytes <= IMAGE_RESULT_RETRY_BYTES
        ? await readImageResultBody(initial, requestSignal, read)
        : await initial.blob()
    }
    requestSignal.throwIfAborted(); assertWorkspaceMediaAuthority(source.authority)
    rememberWorkspaceMedia(blob, media, source.authority)
    return blob
  } finally {
    clearTimeout(stalled)
    if (response && !response.bodyUsed) await response.body?.cancel().catch(() => {})
  }
}
export async function fetchRuntimeResult(url: string, signal?: AbortSignal, knownTask?: TaskRecord): Promise<Blob> {
  return readRuntimeResult(await resolveRuntimeResult(url, signal, knownTask), signal)
}
/** Name the proven result format without converting its original bytes. */
export function runtimeResultFilename(filename: string, mime: string): string {
  const extensions: Record<string, string> = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
    'image/gif': 'gif', 'image/bmp': 'bmp', 'image/avif': 'avif',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  }
  const extension = extensions[mime]
  if (!extension) throw new Error(tApiTasks('unsupportedResultFormat', { mime: mime || tApiTasks('unknownMime') }))
  return `${filename.replace(/\.(?:png|jpe?g|webp|gif|bmp|avif|mp4|webm|mov)$/i, '')}.${extension}`
}
export async function downloadTaskMedia(url: string, filename = tApiTasks('defaultResultFilename'), signal?: AbortSignal) {
  const source = await resolveRuntimeResult(url, signal)
  const name = runtimeResultFilename(filename, source.media.mime)
  const blob = await readRuntimeResult(source, signal)
  signal?.throwIfAborted(); assertWorkspaceMediaAuthority(source.authority)
  downloadBlob(blob, name)
}
