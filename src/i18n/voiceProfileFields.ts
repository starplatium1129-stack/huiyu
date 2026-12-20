import { createLocaleBook } from './runtime'

const messages = {
  nene: "宁宁",
  natsume: "夏目",
  reference: "{name}参考音频路径",
  referenceHint: "参考音频路径",
  prompt: "{name}提示文本（日文）",
  promptHint: "提示文本（日文）",
  weights: "模型权重路径（.ckpt / .pth / .safetensors）",
  lora: "{name} LoRA 权重路径",
  loraHint: "lora_weights.safetensors 路径",
  gpt: "{name} GPT 权重路径",
  gptHint: ".ckpt 路径",
  sovits: "{name} SoVITS 权重路径",
  sovitsHint: ".pth 路径",
} as const

export type VoiceProfileFieldsMessageKey = keyof typeof messages
export const voiceProfileFieldsText = createLocaleBook('voiceProfileFields', messages, {
  en: () => import('./en/voiceProfileFields'),
  ja: () => import('./ja/voiceProfileFields'),
})
