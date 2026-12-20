import type { VoiceProfileFieldsMessageKey } from '../voiceProfileFields'

export default {
  nene: "Nene",
  natsume: "Natsume",
  reference: "Reference audio path for {name}",
  referenceHint: "Reference audio path",
  prompt: "Reference transcript for {name} (Japanese)",
  promptHint: "Reference transcript (Japanese)",
  weights: "Model weight paths (.ckpt / .pth / .safetensors)",
  lora: "LoRA weight path for {name}",
  loraHint: "Path to lora_weights.safetensors",
  gpt: "GPT weight path for {name}",
  gptHint: "Path to .ckpt file",
  sovits: "SoVITS weight path for {name}",
  sovitsHint: "Path to .pth file",
} satisfies Readonly<Record<VoiceProfileFieldsMessageKey, string>>
