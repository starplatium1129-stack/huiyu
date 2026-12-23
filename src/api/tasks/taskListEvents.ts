import { desktopRuntimeFetch, desktopRuntimeIdentity, getDesktopRuntime, hasRuntimeTaskSession } from '../../platform/desktop/runtime.ts'
import { tApiTasks } from '../../i18n/apiTasks'
import type { TaskLiveProgress } from '../../../types/tasks'
import { createSseLineBlocks } from '../../utils/sseFrames'
import { base } from './transport'

export interface TaskProgressHint { taskId: string; revision: number; liveProgress: TaskLiveProgress | null }
interface Frame {
  kind: 'ready' | 'change' | 'heartbeat'; revision: number; reset: boolean; progress: TaskProgressHint[]
  workspaceId: string; principalId: string; runtimeEpoch: string
}
export class ListEventsUnsupported extends Error {}

/** Uses the authenticated desktop fetch, never EventSource tokens in URLs. */
export async function consumeTaskListEvents(signal: AbortSignal, receive: (frame: Frame) => void): Promise<void> {
  const owner = desktopRuntimeIdentity(), session = getDesktopRuntime().bootstrap?.runtime?.workspace
  if (!session || !hasRuntimeTaskSession()) return
  const deadline = new AbortController(), combined = AbortSignal.any([signal, deadline.signal])
  let timer: ReturnType<typeof setTimeout> | undefined, response: Response | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const expectFrame = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => deadline.abort(), ms) }
  try {
    expectFrame(5000)
    response = await desktopRuntimeFetch(base + '/events', {
      headers: { Accept: 'text/event-stream' }, method: 'GET', cache: 'no-store', signal: combined,
    })
    if ([404, 405, 501].includes(response.status) || response.ok && !response.headers.get('content-type')?.includes('text/event-stream')) {
      throw new ListEventsUnsupported()
    }
    if (!response.ok || !response.body) throw new Error(tApiTasks('eventStreamDisconnected'))
    reader = response.body.getReader()
    const decoder = new TextDecoder(), readBlocks = createSseLineBlocks()
    let first = true
    for (;;) {
      const { value, done } = await reader.read()
      combined.throwIfAborted()
      if (done) break
      for (const lines of readBlocks(decoder.decode(value, { stream: true }))) {
        if (!lines.some(line => /^event:\s*task-list$/.test(line))) continue
        const frame = JSON.parse(lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')) as Frame
        if (!hasRuntimeTaskSession() || owner !== desktopRuntimeIdentity() || frame.runtimeEpoch !== session.runtimeEpoch
          || frame.principalId !== session.principalId || frame.workspaceId !== session.workspaceId
          || (first ? frame.kind !== 'ready' : !['change', 'heartbeat'].includes(frame.kind))
          || !Number.isSafeInteger(frame.revision) || frame.revision < 0 || typeof frame.reset !== 'boolean'
          || !Array.isArray(frame.progress) || frame.progress.length > 32 || frame.progress.some(p => !p || typeof p.taskId !== 'string'
            || !Number.isSafeInteger(p.revision) || p.revision <= 0 || p.liveProgress !== null && (!p.liveProgress || typeof p.liveProgress.message !== 'string'
              || !(p.liveProgress.value === null || Number.isFinite(p.liveProgress.value)) || p.liveProgress.previewDataUrl != null))) {
          throw new Error(tApiTasks('eventStreamInvalid'))
        }
        first = false
        expectFrame(35_000)
        receive(frame)
      }
    }
  } finally {
    clearTimeout(timer)
    await reader?.cancel().catch(() => {})
    if (response && !response.bodyUsed) await response.body?.cancel().catch(() => {})
  }
}
