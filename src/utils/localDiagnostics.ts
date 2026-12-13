/** Session-only metadata. Never pass headers, bodies, prompts, output or error text here. */
type Outcome = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timeout'
type TaskKind = 'image' | 'batch' | 'video' | 'interrogate'
type TaskState = 'idle' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
interface RequestEntry {
  type: 'request'
  id: string
  endpoint: string
  method: string
  startedAt: number
  durationMs?: number
  outcome: Outcome
  status?: number
  /** Concurrent tasks are context, not proof that a request belongs to a particular task. */
  activeTaskIds: string[]
}
interface TaskEntry { type: 'task'; id: string; kind: TaskKind; status: TaskState; at: number }
interface VoiceLatencyEntry {
  at: number
  turnToFirstPlayMs: number | null
  firstSentenceToPlayMs: number | null
  speculativeHit: 'hit' | 'inflight-hit' | 'miss' | 'unknown'
}
interface ImagePrepareLatencyEntry {
  at: number
  engine: 'anima' | 'moss'
  prepareToSamplingMs: number
  recipeWarmHit: boolean
}
const LIMIT = 200
const METRIC_LIMIT = 40
const entries: Array<RequestEntry | TaskEntry> = []
const voiceLatency: VoiceLatencyEntry[] = []
const imagePrepareLatency: ImagePrepareLatencyEntry[] = []
const taskAliases = new Map<string, string>()
const activeTasks = new Set<string>()
let sequence = 0

const groups = new Set(['anima', 'moss', 'video', 'video-ai', 'chat', 'voice', 'tts', 'speculative', 'desktop-tools', 'status', 'diagnostics', 'logs', 'maintenance', 'sd', 'generate', 'interrogate', 'health'])
const operations = new Set(['jobs', 'batches', 'status', 'images', 'cancel', 'retry', 'stop', 'start', 'config', 'models', 'generate', 'interrupt', 'progress', 'synthesize', 'rewrite', 'polish', 'review', 'script', 'dialogue', 'prewarm'])
function endpointLabel(url: string): string {
  try {
    const parts = new URL(url, 'http://local.invalid').pathname.split('/').filter(Boolean)
    if (parts[0] !== 'api' || !groups.has(parts[1])) return 'other'
    const operation = operations.has(parts[2]) ? `/${parts[2]}` : ''
    return `/api/${parts[1]}${operation}${parts.length > (operation ? 3 : 2) ? '/:resource' : ''}`
  } catch { return 'other' }
}
function append(entry: RequestEntry | TaskEntry) {
  entries.push(entry)
  if (entries.length > LIMIT) entries.shift()
}

export function startDiagnosticRequest(url: string, method = 'GET') {
  const normalized = method.toUpperCase()
  const entry: RequestEntry = {
    type: 'request', id: `request-${++sequence}`, endpoint: endpointLabel(url),
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(normalized) ? normalized : 'OTHER',
    startedAt: Date.now(), outcome: 'running', activeTaskIds: [...activeTasks].slice(-30),
  }
  append(entry)
  return (outcome: Exclude<Outcome, 'running'>, status?: number) => {
    if (entry.outcome !== 'running') return
    entry.outcome = outcome
    entry.durationMs = Math.max(0, Date.now() - entry.startedAt)
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) entry.status = status
  }
}

export function recordDiagnosticTask(id: string, kind: TaskKind, status: TaskState) {
  if (!['image', 'batch', 'video', 'interrogate'].includes(kind)
    || !['idle', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted'].includes(status)) return
  let alias = taskAliases.get(id)
  if (!alias) {
    alias = `task-${++sequence}`
    taskAliases.set(id, alias)
    if (taskAliases.size > 100) {
      const oldest = taskAliases.keys().next().value!
      activeTasks.delete(taskAliases.get(oldest)!)
      taskAliases.delete(oldest)
    }
  }
  if (status === 'running') activeTasks.add(alias)
  else activeTasks.delete(alias)
  append({ type: 'task', id: alias, kind, status, at: Date.now() })
}

export function recordVoiceFirstAudioMetric(metric: {
  turnToFirstPlayMs: number | null
  firstSentenceToPlayMs: number | null
  speculativeHit: 'hit' | 'inflight-hit' | 'miss' | null
}) {
  voiceLatency.push({
    at: Date.now(),
    turnToFirstPlayMs: typeof metric.turnToFirstPlayMs === 'number' && Number.isFinite(metric.turnToFirstPlayMs)
      ? Math.max(0, Math.round(metric.turnToFirstPlayMs))
      : null,
    firstSentenceToPlayMs: typeof metric.firstSentenceToPlayMs === 'number' && Number.isFinite(metric.firstSentenceToPlayMs)
      ? Math.max(0, Math.round(metric.firstSentenceToPlayMs))
      : null,
    speculativeHit: metric.speculativeHit ?? 'unknown',
  })
  if (voiceLatency.length > METRIC_LIMIT) voiceLatency.shift()
}

export function recordImagePrepareMetric(metric: {
  engine: 'anima' | 'moss'
  prepareToSamplingMs: number
  recipeWarmHit: boolean
}) {
  if (!Number.isFinite(metric.prepareToSamplingMs)) return
  imagePrepareLatency.push({
    at: Date.now(),
    engine: metric.engine,
    prepareToSamplingMs: Math.max(0, Math.round(metric.prepareToSamplingMs)),
    recipeWarmHit: Boolean(metric.recipeWarmHit),
  })
  if (imagePrepareLatency.length > METRIC_LIMIT) imagePrepareLatency.shift()
}

function average(values: number[]): number | null {
  if (!values.length) return null
  return Math.round(values.reduce((sum, v) => sum + v, 0) / values.length)
}

export function speculativeMetricsSnapshot() {
  const voiceHit = voiceLatency
    .filter(e => (e.speculativeHit === 'hit' || e.speculativeHit === 'inflight-hit') && e.firstSentenceToPlayMs !== null)
    .map(e => e.firstSentenceToPlayMs!)
  const voiceMiss = voiceLatency
    .filter(e => e.speculativeHit === 'miss' && e.firstSentenceToPlayMs !== null)
    .map(e => e.firstSentenceToPlayMs!)
  const imageHit = imagePrepareLatency.filter(e => e.recipeWarmHit).map(e => e.prepareToSamplingMs)
  const imageMiss = imagePrepareLatency.filter(e => !e.recipeWarmHit).map(e => e.prepareToSamplingMs)
  return {
    voiceFirstAudio: {
      samples: voiceLatency.length,
      avgHitFirstSentenceToPlayMs: average(voiceHit),
      avgMissFirstSentenceToPlayMs: average(voiceMiss),
      recent: voiceLatency.slice(-10),
    },
    imagePrepare: {
      samples: imagePrepareLatency.length,
      avgWarmHitPrepareMs: average(imageHit),
      avgColdMissPrepareMs: average(imageMiss),
      recent: imagePrepareLatency.slice(-10),
    },
  }
}

function diagnosticSnapshot() {
  return {
    scope: 'current-page-session', limit: LIMIT,
    taskIdFormat: 'local-alias', requestTaskRelationship: 'concurrent-not-causal',
    speculativeMetrics: speculativeMetricsSnapshot(),
    entries: entries.map(entry => entry.type === 'request' ? { ...entry, activeTaskIds: [...entry.activeTaskIds] } : { ...entry }),
  }
}

/** Allow-list fields instead of trying to find every possible secret in arbitrary logs. */
export function buildDiagnosticExport(data: import('../types/api.ts').ControlDiagnostics, appVersion: string, dataVersion: number) {
  const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0
  return {
    type: 'huiyu-diagnostics', schemaVersion: 2, exportedAt: new Date().toISOString(),
    appVersion, dataVersion,
    environment: {
      uptime: number(data.uptime), port: number(data.port),
      nodeVersion: /^v\d+\.\d+\.\d+$/.test(data.nodeVersion) ? data.nodeVersion : 'unknown',
      platform: ['win32', 'darwin', 'linux'].includes(data.platform) ? data.platform : 'unknown',
      tunnelDisabled: data.disableTunnel === true,
      scripts: {
        voiceStart: data.scripts?.voiceStartExists === true,
        voiceStop: data.scripts?.voiceStopExists === true,
        webui: data.scripts?.webuiExists === true,
      },
      operation: data.operation ? {
        status: ['running', 'completed', 'failed'].includes(data.operation.status) ? data.operation.status : 'unknown',
        startedAt: number(data.operation.startedAt), finishedAt: number(data.operation.finishedAt),
      } : null,
    },
    diagnostics: diagnosticSnapshot(),
  }
}
