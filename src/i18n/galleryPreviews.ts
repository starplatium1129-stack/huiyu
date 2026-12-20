import { createLocaleBook } from './runtime'

const messages = {
  batchPreview: "批量作品预览",
  artworkInfo: "作品信息",
  batchWorks: "批量作品",
  closeInfo: "关闭信息",
  candidate: "候选",
  random: "随机",
  recentPreview: "最近作品预览",
  untitled: "未命名作品",
  gestureView: "手势观画",
  zoomArtwork: "缩放作品",
  zoom: "缩放",
  zoomHint: "双指或滚轮缩放 · 滑动切图",
  works: "作品",
  viewerError: "图片暂时无法读取，可返回原查看器重试",
  originalReadTimeout: "原图读取超时，请重试。",
  originalReadFailed: "原图暂时无法读取，请重试。",
  originalSourceChanged: "图片连接已变化，请重新读取原图。",
} as const

export type GalleryPreviewsMessageKey = keyof typeof messages
export const galleryPreviewsText = createLocaleBook('galleryPreviews', messages, {
  en: () => import('./en/galleryPreviews'),
  ja: () => import('./ja/galleryPreviews'),
})
