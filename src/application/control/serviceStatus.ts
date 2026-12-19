import type { ControlOperationView, ControlStatus } from '../../types/api'

export function sameOperation(op: ControlOperationView, other: ControlOperationView | null) {
  return !!op.id && other?.id === op.id && other.kind === op.kind
    && other.startedAt === op.startedAt && other.workspacePath === op.workspacePath
}

export function formatControlUptime(seconds: number) {
  const v = Math.max(0, Number(seconds) || 0)
  if (v < 60) return v + ' 秒'
  const m = Math.floor(v / 60)
  return m < 60 ? m + ' 分钟' : Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分钟'
}
export function formatControlVram(bytes: number) {
  const n = Number(bytes) || 0
  if (n <= 0) return ''
  if (n < 1024 ** 3) return (n / 1024 ** 2).toFixed(0) + ' MB'
  return (n / 1024 ** 3).toFixed(1) + ' GB'
}
export function logSeverityClass(line: string) {
  const low = line.toLowerCase()
  if (low.includes('error') || low.includes('failed') || low.includes('失败')) return 'err'
  if (low.includes('started') || low.includes('ready') || low.includes('已启') || low.includes('就绪')) return 'info'
  return ''
}

export function serviceOverview(data: ControlStatus) {
  const imageOnline = data.comfyOnline
  const provider = data.imageProvider === undefined ? 'comfy' : data.imageProvider
  if (data.restartRequired) return { provider, title: 'savedRestart', note: 'savedRestartNote' } as const
  if (provider === 'remote' && data.nativeRuntimeFilesReady) return { provider, title: 'remoteReady', note: 'remoteModels' } as const
  if (provider === 'remote') return { provider, title: 'remoteUnready', note: 'checkRemote' } as const
  if (provider === 'native' && data.nativeRuntimeFilesReady) return { provider, title: 'nativeReady', note: 'nativeReadyNote' } as const
  if (provider === 'native') return { provider, title: 'nativeUnready', note: 'nativeUnreadyNote' } as const
  if (provider === null) return { provider, title: 'engineUnconfirmed', note: 'engineCheck' } as const
  if (imageOnline && data.ttsOnline && (data.llama?.online || data.ollamaOnline)) return { provider, title: 'studioReady', note: 'studioReadyNote' } as const
  if (imageOnline && data.ttsOnline) return { provider, title: 'drawVoiceReady', note: 'drawVoiceNote' } as const
  if (imageOnline) return { provider, title: 'drawReady', note: 'drawReadyNote' } as const
  if (data.ttsOnline) return { provider, title: 'voiceReady', note: 'voiceReadyNote' } as const
  return { provider, title: 'browseReady', note: 'browseReadyNote' } as const
}

export function operationProgress(op: ControlOperationView | null) {
  const count = op?.stages?.length || 0
  if (!op || !count) return { completed: 0, percent: 0 }
  // stageIndex names the current/last attempted stage, not a finished one.
  const completed = op.status === 'completed' ? count : Math.max(0, Math.min(count, op.stageIndex))
  const fraction = op.status === 'running' && (op.workTotal ?? 0) > 0
    ? Math.min(1, (op.workDone ?? 0) / op.workTotal!) : 0
  return { completed, percent: (completed + fraction) / count * 100 }
}
