import { createLocaleBook } from './runtime'

const messages = {
  title: "引擎与远程连接",
  drawingEngine: "绘图引擎",
  filmEngine: "故事短片视频引擎",
  videoEngine: "视频引擎",
  remoteAddress: "远程绘遇地址",
  acceptRemote: "允许其他绘遇连接本机出图",
  port: "监听端口",
  key: "连接密钥（64 位十六进制）",
  hide: "隐藏",
  show: "显示",
  generate: "生成",
  modelPaths: "配置模型路径",
  backToVideo: "返回故事短片",
  prepareLocal: "准备本机模型",
  native: "本机原生",
  remote: "远程绘遇",
} as const

export type InferenceEngineFieldsMessageKey = keyof typeof messages
export const inferenceEngineFieldsText = createLocaleBook('inferenceEngineFields', messages, {
  en: () => import('./en/inferenceEngineFields'),
  ja: () => import('./ja/inferenceEngineFields'),
})
