import type { LocalSetupResponse } from '../../../types/local-setup'
import type { SetupDraft } from '../../types/setupDraft'
import { tAppEngines } from '../../i18n/appEngines.ts'

export function localChatRecommendation(hardware: LocalSetupResponse['hardware']) {
  if (hardware.devices.some(device => /Radeon.*(?:880M|890M)/i.test(device.name)) && (hardware.ramBytes ?? 0) >= 24 * 1024 ** 3) {
    return { modelId: 'chat-qwen-4b', label: tAppEngines('recIgpuLabel'), note: tAppEngines('recIgpuNote') }
  }
  const device = hardware.devices.filter(device => device.type === 'cuda').sort((a, b) => (b.vramBytes ?? 0) - (a.vramBytes ?? 0))[0]
  const gib = (device?.vramBytes ?? 0) / 1024 ** 3
  if (gib < 6) return { modelId: '', label: tAppEngines('recApiLabel'), note: tAppEngines('recApiNote') }
  if (gib < 10) return { modelId: 'chat-qwen-4b', label: tAppEngines('rec4bLabel'), note: tAppEngines('rec4bNote') }
  if (gib < 16) return { modelId: 'chat-qwen-9b', label: tAppEngines('rec9bLabel'), note: tAppEngines('rec9bNote') }
  if (gib < 24) return { modelId: 'chat-qwen-27b-iq3', label: tAppEngines('rec27bIq3Label'), note: tAppEngines('rec27bIq3Note') }
  return { modelId: 'chat-qwen-27b-q4', label: tAppEngines('rec27bQ4Label'), note: tAppEngines('rec27bQ4Note') }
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
