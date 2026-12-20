import type { VoiceProfileFieldsMessageKey } from '../voiceProfileFields'

export default {
  nene: "寧々",
  natsume: "ナツメ",
  reference: "{name}の参照音声のパス",
  referenceHint: "参照音声のパス",
  prompt: "{name}の参照テキスト（日本語）",
  promptHint: "参照テキスト（日本語）",
  weights: "モデルの重みのパス（.ckpt / .pth / .safetensors）",
  lora: "{name}の LoRA 重みのパス",
  loraHint: "lora_weights.safetensors のパス",
  gpt: "{name}の GPT 重みのパス",
  gptHint: ".ckpt のパス",
  sovits: "{name}の SoVITS 重みのパス",
  sovitsHint: ".pth のパス",
} satisfies Readonly<Record<VoiceProfileFieldsMessageKey, string>>
