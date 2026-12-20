import type { TtsEngine } from '../types/api'
import { createLocaleBook } from './runtime'

const messages = {
  uptimeSeconds: "网站已运行 {seconds} 秒",
  uptimeMinutes: "网站已运行 {minutes} 分钟",
  uptimeHours: "网站已运行 {value} 小时 {value2} 分钟",
  reading: "读取中…",
  readFailed: "读取失败",
  logCount: "{length} 条",
  unread: "未读取",
  disconnected: "当前未连接",
  cancelled: "已取消",
  running: "进行中",
  completed: "完成",
  failed: "失败",
  offline: "未连接",
  noModels: "在线 · 无加载模型",
  vramUsage: "占用 {v}",
  modelCount: "已加载 {length} 个模型",
  serviceUnavailable: "服务状态暂时不可用",
  preferenceMismatch: "已核对，当前设置与刚才的选择不一致。如需更改，请重试。",
  preferenceVerified: "已核对，语音自动启动偏好与刚才的选择一致",
  probeFailed: "服务探测失败：{error}",
  unreachable: "无法连接本机控制服务",
  logsUnavailable: "运行日志暂时无法读取，请检查连接后重试。",
  off: "已关闭",
  system: "系统朗读",
  cloud: "云端语音接口",
  gsv: "GPT-SoVITS 本机",
  irodori: "Irodori-TTS 本机",
} as const

export type ControlStatusMessageKey = keyof typeof messages
export const controlStatusText = createLocaleBook('controlStatus', messages, {
  en: () => import('./en/controlStatus'),
  ja: () => import('./ja/controlStatus'),
})

const engineLabels = {
  off: 'off', system: 'system', 'openai-tts': 'cloud', 'gpt-sovits-native': 'gsv', 'irodori-tts': 'irodori',
} as const
export function controlVoiceEngineName(id: TtsEngine): string {
  if (id === 'gpt-sovits') return 'GPT-SoVITS'
  if (id === 'voxcpm2') return 'VoxCPM2'
  return controlStatusText(engineLabels[id])
}
