import { createLocaleBook } from './runtime'

const messages = {
  decode: "无法解析这张图片",
  read: "无法读取这张图片",
  formats: "支持 PNG / JPEG / WebP，最大 15MB；仅本机可替换。",
  changed: "连接已变化，请重新选择目标和图片；已发出的保存需回到原来源核对",
  noSample: "该场景还没有样张，可直接上传一张。",
  original: "{message}（原来源）；连接已变化，请回到原来源核对",
  openLocal: "请确认通过本机控制面板打开网站",
  unconfirmed: "原来源的图片保存结果尚未确认，请回到原来源核对；不会自动重试",
  reopen: "请重新打开页面",
  previewFailed: "{message}，但预览未能刷新：{value}",
  restore: "恢复{selectedHeroTitle}的内置首页图？",
  restored: "已恢复内置图",
  restoreFailed: "未能恢复：",
  compress: "图片超过 15MB，请先压缩。",
  savingSample: "正在保存样张…",
  pixels: "图片像素过大，请使用不超过 6000 万像素的版本",
  sampleSaved: "样张已保存",
  saveFailed: "未能保存：",
  savingCover: "正在保存首页主视觉…",
  compressHint: "图片超过 15MB，请先压缩",
  coverSaved: "首页主视觉已保存",
} as const

export type MediaFeedbackMessageKey = keyof typeof messages
export const mediaFeedbackText = createLocaleBook('mediaFeedback', messages, {
  en: () => import('./en/mediaFeedback'),
  ja: () => import('./ja/mediaFeedback'),
})
