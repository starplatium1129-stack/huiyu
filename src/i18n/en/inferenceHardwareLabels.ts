import type { InferenceHardwareLabelsMessageKey } from '../inferenceHardwareLabels'

export default {
  auto: "Automatic selection",
  fast: "Fast · Fused LoRA",
  compiled: "Compiled · Fused LoRA",
  compiledSage: "Compiled + Sage",
  standard: "Standard compatibility",
  noGpu: "No available GPU detected",
  unknown: "Unknown device",
} satisfies Readonly<Record<InferenceHardwareLabelsMessageKey, string>>
