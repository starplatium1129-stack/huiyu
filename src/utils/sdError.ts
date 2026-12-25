import type { SDErrorKind, SDRecoveryAction, SDErrorReport, SDBackend } from '../types/anima'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'
export type { SDErrorKind, SDRecoveryId, SDRecoveryAction, SDErrorReport, SDBackend } from '../types/anima'
function backendLabel(backend: SDBackend): string {
  if (backend === 'comfy') return 'ComfyUI'
  if (backend === 'native') return tUtilsDrawing('sdBackendNative')
  return 'SD WebUI'
}

function backendOfflineHint(backend: SDBackend): string {
  if (backend === 'comfy') return tUtilsDrawing('sdOfflineComfy')
  if (backend === 'native') return tUtilsDrawing('sdOfflineNative')
  return tUtilsDrawing('sdOfflineWebui')
}

function clean(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function errorRecord(error: unknown): Record<string, unknown> {
  return typeof error === 'object' && error !== null
    ? error as Record<string, unknown>
    : {}
}

function errorText(error: unknown): string {
  const source = errorRecord(error)
  let message = clean(source.message || (typeof error === 'string' ? error : ''))
  const detail = clean(source.detail)
  if (detail && !message.includes(detail)) message += (message ? ' · ' : '') + detail
  return message.slice(0, 1200)
}

function report(
  kind: SDErrorKind, title: string, message: string,
  action: SDRecoveryAction | null, details: string, backend: SDBackend,
): SDErrorReport {
  return { kind, title, message, action, details, backend }
}

export function classifySDError(error: unknown, backend: SDBackend = 'webui'): SDErrorReport {
  const source = errorRecord(error)
  const text = errorText(error)
  const lower = text.toLowerCase()
  const status = Number(source.status) || 0
  const name = clean(source.name)
  const be = backendLabel(backend)

  if (name === 'AbortError') {
    return report('cancelled', tUtilsDrawing('sdCancelledTitle'), tUtilsDrawing('sdCancelledMsg'), null, text, backend)
  }
  if (source.code === 'COMFY_OPTIONAL_NODES_UNAVAILABLE' || /(?:文字自动蒙版|Krea 2).*ComfyUI 节点/.test(text) && /缺少|未就绪|不可用/.test(text)) {
    return report('parameters', tUtilsDrawing('sdOptionalNodesTitle'), text, { id: 'open_settings', label: tUtilsDrawing('sdActionCheckScope') }, text, backend)
  }
  if (/cuda out of memory|out of memory|outofmemory|显存不足|显存溢出|vram/.test(lower)) {
    return report('oom', tUtilsDrawing('sdOomTitle'),
      tUtilsDrawing('sdOomMsg'),
      { id: 'retry_light', label: tUtilsDrawing('sdActionRetryLight') }, text, backend)
  }
  if (/lora.*(not found|missing|could not|cannot find)|could not find.*lora|unknown lora|找不到.*lora/.test(lower)) {
    return report('lora', tUtilsDrawing('sdLoraTitle'),
      tUtilsDrawing('sdLoraMsg', { be }),
      { id: 'retry_without_lora', label: tUtilsDrawing('sdActionRetryNoLora') }, text, backend)
  }
  if (/checkpoint.*(not found|missing|could not|cannot find)|model.*(not found|missing|could not find)|找不到.*模型|找不到.*checkpoint/.test(lower)) {
    return report('model', tUtilsDrawing('sdModelTitle'),
      backend === 'webui' ? tUtilsDrawing('sdModelWebuiMsg', { be }) : tUtilsDrawing('sdModelOtherMsg', { be }),
      { id: 'retry_current_model', label: tUtilsDrawing('sdActionRetryCurrentModel') }, text, backend)
  }
  if (/sampler.*(not found|invalid|unknown)|scheduler.*(not found|invalid|unknown)|采样器.*(不存在|无效)|调度器.*(不存在|无效)/.test(lower)) {
    return report('sampler', tUtilsDrawing('sdSamplerTitle'),
      tUtilsDrawing('sdSamplerMsg', { be }),
      { id: 'retry_safe_sampler', label: tUtilsDrawing('sdActionRetrySafeSampler') }, text, backend)
  }
  if (name === 'TimeoutError' || /请求超时|timed out|timeout/.test(lower)) {
    return report('timeout', tUtilsDrawing('sdTimeoutTitle'),
      tUtilsDrawing('sdTimeoutMsg', { be }),
      { id: 'retry_light', label: tUtilsDrawing('sdActionRetryLight') }, text, backend)
  }
  if (status === 404) {
    return report('gateway', tUtilsDrawing('sdGatewayTitle'),
      tUtilsDrawing('sdGatewayMsg'),
      { id: 'open_settings', label: tUtilsDrawing('sdActionOpenSettings') }, text, backend)
  }
  if (name === 'NetworkError' || status === 502 || status === 503
      || /未响应|无法连接|connection refused|econnrefused|network/.test(lower)) {
    return report('offline', tUtilsDrawing('sdOfflineTitle', { be }),
      backendOfflineHint(backend),
      { id: 'recheck_connection', label: tUtilsDrawing('sdActionRecheck') }, text, backend)
  }
  if (status === 400 || /validationerror|invalid request|bad request|参数.*无效/.test(lower)) {
    return report('parameters', tUtilsDrawing('sdParamsTitle'),
      tUtilsDrawing('sdParamsMsg'),
      { id: 'open_settings', label: tUtilsDrawing('sdActionOpenSettings') }, text, backend)
  }
  return report('unknown', tUtilsDrawing('sdUnknownTitle'),
    tUtilsDrawing('sdUnknownMsg'),
    { id: 'open_settings', label: tUtilsDrawing('sdActionOpenSettings') }, text, backend)
}
