import { createLocaleBook } from './runtime'

const messages = {
  auto: "自动优选",
  fast: "极速 · LoRA融合",
  compiled: "编译 · LoRA融合",
  compiledSage: "编译 + Sage",
  standard: "标准兼容",
  noGpu: "未检测到可用显卡",
  unknown: "未知设备",
} as const

export type InferenceHardwareLabelsMessageKey = keyof typeof messages
export const inferenceHardwareLabelsText = createLocaleBook('inferenceHardwareLabels', messages, {
  en: () => import('./en/inferenceHardwareLabels'),
  ja: () => import('./ja/inferenceHardwareLabels'),
})
