import type { InferenceHardwareLabelsMessageKey } from '../inferenceHardwareLabels'

export default {
  auto: "自動選択",
  fast: "高速 · LoRA 融合",
  compiled: "コンパイル · LoRA 融合",
  compiledSage: "コンパイル + Sage",
  standard: "標準互換",
  noGpu: "利用可能な GPU が見つかりません",
  unknown: "不明な端末",
} satisfies Readonly<Record<InferenceHardwareLabelsMessageKey, string>>
