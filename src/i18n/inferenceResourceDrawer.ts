import { createLocaleBook } from './runtime'

const messages = {
  title: "本机资源与路径",
  localScan: "本机扫描",
  modelCount: "{modelCount} 底模",
  scan: "重新扫描",
  saving: "保存中…",
  incomplete: "待补齐",
  usePath: "采用路径",
  inUse: "已采用",
  missingList: "尚缺：{value}",
  absolutePath: "本机绝对路径",
  ready: "就绪",
  missing: "缺失",
  save: "保存设置",
  existingPython: "使用已有 Python 环境",
  trust: "仅采用信任的环境。采用后重启运行时。",
  animaAdapters: "Anima · 图像与视频适配器",
  adapters: "图像与视频适配器",
  depsMissing: "CUDA PyTorch · 缺少扩展依赖",
  usePython: "采用此 Python",
  scanMissing: "{modelCount} 底模 · 尚缺 {length} 项",
  scanComplete: "{modelCount} 底模 · {loraCount} LoRA",
  modelDir: "模型目录",
  modelRoot: "模型根目录",
  loraDir: "LoRA 目录",
  environment: "推理环境",
  adapterPython: "适配器 Python（MOSS / Krea / Qwen / 视频）",
  worker: "推理 Worker",
} as const

export type InferenceResourceDrawerMessageKey = keyof typeof messages
export const inferenceResourceDrawerText = createLocaleBook('inferenceResourceDrawer', messages, {
  en: () => import('./en/inferenceResourceDrawer'),
  ja: () => import('./ja/inferenceResourceDrawer'),
})
