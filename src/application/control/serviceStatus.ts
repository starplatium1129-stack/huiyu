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
  if (data.restartRequired) return { provider, title: '配置已保存，重新启动应用后生效', note: '当前连接仍使用原设置；重新启动后会使用下方已保存的配置。' }
  let title: string, note: string
  if (provider === 'remote') {
    title = data.nativeRuntimeFilesReady ? '远程原生绘图已连接' : '远程原生绘图待连接'
    note = data.nativeRuntimeFilesReady ? '模型与 LoRA 使用远程资源' : '请检查远程地址、密钥和远端模型'
  } else if (provider === 'native') {
    title = data.nativeRuntimeFilesReady ? '原生运行库已就绪' : '原生运行库待准备'
    note = data.nativeRuntimeFilesReady
      ? '生成时按需加载模型'
      : '前往绘图与模型完成配置'
  } else if (provider === null) {
    title = '绘图引擎配置待确认'
    note = '请在原生首次配置中检查引擎设置。'
  } else if (imageOnline && data.ttsOnline && (data.llama?.online || data.ollamaOnline)) {
    title = '画面、语音与聊天均已就绪'
    note = '可以完整使用绘制台、角色房间与配音。'
  } else if (imageOnline && data.ttsOnline) {
    title = '画面与语音就绪'
    note = '出图与 AI 声线可用；本地聊天可在首次配置中准备 llama.cpp，也可使用 API。'
  } else if (imageOnline) {
    title = '画面创作就绪'
    note = '可正常出图。需要角色声线时启动语音服务。'
  } else if (data.ttsOnline) {
    title = '语音已连接 · 等待绘图引擎'
    note = '按需启动 ComfyUI，即可开始绘图。'
  } else {
    title = '浏览可用 · 等待生成服务'
    note = '网站本身正常。按需启动绘图或语音服务，也可以先浏览角色与场景。'
  }
  return { provider, title, note }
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
