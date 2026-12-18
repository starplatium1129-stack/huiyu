import type { LocalSetupResponse } from '../../../types/local-setup'
import type { SetupDraft } from '../../types/setupDraft'

export function localChatRecommendation(hardware: LocalSetupResponse['hardware']) {
  if (hardware.devices.some(device => /Radeon.*(?:880M|890M)/i.test(device.name)) && (hardware.ramBytes ?? 0) >= 24 * 1024 ** 3) {
    return { modelId: 'chat-qwen-4b', label: '核显轻量 · Qwen3.5 4B', note: 'Vulkan 候选；核显共享系统内存，先使用较短上下文，绘图时释放聊天模型。' }
  }
  const device = hardware.devices.filter(device => device.type === 'cuda').sort((a, b) => (b.vramBytes ?? 0) - (a.vramBytes ?? 0))[0]
  const gib = (device?.vramBytes ?? 0) / 1024 ** 3
  if (gib < 6) return { modelId: '', label: '优先使用 API', note: '显存较少或设备尚未确认，填写服务商密钥即可聊天。' }
  if (gib < 10) return { modelId: 'chat-qwen-4b', label: '轻量 · Qwen3.5 4B', note: '6–8 GB 档候选，优先保留运行余量。' }
  if (gib < 16) return { modelId: 'chat-qwen-9b', label: '平衡 · Qwen3.5 9B', note: '10–12 GB 档候选；绘图时释放聊天模型。' }
  if (gib < 24) return { modelId: 'chat-qwen-27b-iq3', label: '性能 · Qwen3.8 27B IQ3', note: '16 GB 档候选；较紧张时可改选 9B。' }
  return { modelId: 'chat-qwen-27b-q4', label: '高精度 · Qwen3.8 27B Q4', note: '24 GB 及以上候选；实际余量、上下文和速度仍以本机为准。' }
}
export function parseDriverMajor(version?: string): number | null {
  if (!version) return null
  const match = version.trim().match(/^(\d+)/)
  return match ? Number(match[1]) : null
}

function nvidiaNeedsCu126(devices: LocalSetupResponse['hardware']['devices']): boolean {
  const nvidia = devices.filter(device => /nvidia/i.test(device.name))
  if (!nvidia.length) return false
  const legacyCard = nvidia.every(device => /\b(?:GTX|GT)\s+(?:\d{3}|10\d{2})\b/i.test(device.name))
  const oldDriver = nvidia.some(device => {
    const major = parseDriverMajor(device.driverVersion)
    return major !== null && major < 580
  })
  return legacyCard || oldDriver
}

function suggestedComfy(snapshot: LocalSetupResponse): SetupDraft['environment'] {
  if (snapshot.comfy.installation !== 'missing') return ''
  const nvidia = snapshot.hardware.devices.filter(device => /nvidia/i.test(device.name))
  if (nvidia.length) {
    return nvidiaNeedsCu126(snapshot.hardware.devices) ? 'comfy-cu126' : 'comfy-nvidia'
  }
  if (snapshot.hardware.devices.some(device => /Radeon.*(?:880M|890M)/i.test(device.name))) return 'comfy-amd'
  return ''
}
const suggestedChat = (snapshot: LocalSetupResponse): SetupDraft['llamaEnvironment'] =>
  snapshot.hardware.devices.some(device => /Radeon/i.test(device.name)) ? 'llama-vulkan' : 'llama-cuda'

// Derive only initial selections. A new status probe must not overwrite a live form.
export function localSetupSelection(snapshot: LocalSetupResponse, draft: SetupDraft | null) {
  const models = snapshot.models
  const installed = snapshot.comfy.managedEnvironment
  const saved = draft && models.some(model => model.id === draft.modelId && model.id.startsWith('anima-') && model.preparation)
  return {
    modelId: saved ? draft.modelId : snapshot.recommendedModel ?? models.find(model => model.required && model.id.startsWith('anima-'))?.id ?? 'anima-miaomiao-v1.6',
    chatId: draft && models.some(model => model.id === draft.chatId && model.kind === 'chat') ? draft.chatId : '',
    drawing: draft?.drawing ?? true,
    loras: draft?.loras ?? false,
    environment: installed?.state === 'verified' ? installed.environment : draft?.environment ?? suggestedComfy(snapshot),
    llamaEnvironment: draft?.llamaEnvironment ?? suggestedChat(snapshot),
  }
}
