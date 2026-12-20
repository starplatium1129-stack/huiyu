import type { CompanionImagesMessageKey } from '../companionImages'

export default {
  chatImages: "チャットの画像",
  openOriginalNamed: "元の画像を表示：{name}",
  loadingPreview: "プレビューを読み込み中…",
  noThumbnail: "サムネイルなし · 元の画像を表示",
  openOriginal: "元の画像を表示",
  retryThumbnail: "サムネイルを再読み込み",
  chatImagePreview: "チャット画像のプレビュー",
  movePreviewKeys: "タイトルバーのドラッグか矢印キーでプレビューを移動できます。Home キーで中央に戻ります。",
  movePreviewMouse: "タイトルバーのドラッグか矢印キーで移動、ダブルクリックで中央に戻ります。",
  loadingOriginal: "元の画像を読み込み中…",
  resetRoomBackground: "このキャラクターのチャット背景を既定に戻す",
  setRoomBackground: "このキャラクターのチャット背景に設定",
  backgroundSelected: "現在のチャット背景です · クリックで既定に戻す",
  centerPreviewWindow: "プレビューを中央に戻す",
  centerWindow: "中央に戻す",
  closeImagePreview: "画像プレビューを閉じる",
  closeWithEsc: "閉じる（Esc）",
  imageRegion: "画像ビューア",
  retryOriginal: "元の画像を再読み込み",
} satisfies Readonly<Record<CompanionImagesMessageKey, string>>
