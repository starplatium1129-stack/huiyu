import { createLocaleBook } from './runtime'

const messages = {
  close: "收起播放器",
  listen: "试听配音",
  play: "播放成片",
  reading: "正在读取原件…",
  save: "保存视频文件",
  cancel: "取消保存",
  playError: "播放失败：",
  retry: "重新读取原件",
  loading: "正在读取素材原件…",
  saveError: "保存失败：{saveError}",
  missing: "这个素材版本的原件无法读取。",
  openFailed: "无法打开播放器。",
  interrupted: "读取已中断。",
  loadError: "无法读取素材原件。",
  cancelling: "正在取消…",
  destination: "请选择保存位置…",
  progress: "正在保存 {value}%…",
  verifying: "正在校验成片…",
  saved: "成片已保存。",
  cancelled: "已取消保存。",
  download: "文件已交给本机下载。",
  cannotSave: "无法保存原件。",
} as const

export type VersionPlayerMessageKey = keyof typeof messages
export const versionPlayerText = createLocaleBook('versionPlayer', messages, {
  en: () => import('./en/versionPlayer'),
  ja: () => import('./ja/versionPlayer'),
})
