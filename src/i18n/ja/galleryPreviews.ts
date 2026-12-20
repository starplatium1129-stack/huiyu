import type { GalleryPreviewsMessageKey } from '../galleryPreviews'

export default {
  batchPreview: "複数作品のプレビュー",
  artworkInfo: "作品情報",
  batchWorks: "一括生成の作品",
  closeInfo: "作品情報を閉じる",
  candidate: "候補",
  random: "ランダム",
  recentPreview: "最近の作品のプレビュー",
  untitled: "無題の作品",
  gestureView: "ジェスチャービューア",
  zoomArtwork: "作品をズーム",
  zoom: "ズーム",
  zoomHint: "ピンチまたはホイールでズーム · スワイプで画像を切り替え",
  works: "作品",
  viewerError: "画像を読み込めません。元のビューアに戻り再試行してください。",
  originalReadTimeout: "元画像の読み込みがタイムアウトしました。もう一度お試しください。",
  originalReadFailed: "元画像を読み込めませんでした。もう一度お試しください。",
  originalSourceChanged: "画像の接続先が変わりました。元画像を読み込み直してください。",
} satisfies Readonly<Record<GalleryPreviewsMessageKey, string>>
