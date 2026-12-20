import { createLocaleBook } from './runtime'

const messages = {
  chatImages: "对话图片",
  openOriginalNamed: "查看原图：{name}",
  loadingPreview: "正在读取预览…",
  noThumbnail: "暂无缩略图 · 查看原图",
  openOriginal: "查看原图",
  retryThumbnail: "重读缩略图",
  chatImagePreview: "对话图片预览",
  movePreviewKeys: "拖动标题栏或使用方向键移动预览窗口，按 Home 键居中",
  movePreviewMouse: "拖动标题栏或使用方向键移动，双击居中",
  loadingOriginal: "读取原图中…",
  resetRoomBackground: "取消设为当前角色聊天室背景（恢复默认）",
  setRoomBackground: "设为当前角色聊天室背景",
  backgroundSelected: "已设为当前角色背景 · 点击恢复默认",
  centerPreviewWindow: "窗口归位居中",
  centerWindow: "归位居中",
  closeImagePreview: "关闭图片预览",
  closeWithEsc: "关闭 (Esc)",
  imageRegion: "图片阅读区",
  retryOriginal: "重新读取原图",
} as const

export type CompanionImagesMessageKey = keyof typeof messages
export const companionImagesText = createLocaleBook('companionImages', messages, {
  en: () => import('./en/companionImages'),
  ja: () => import('./ja/companionImages'),
})
