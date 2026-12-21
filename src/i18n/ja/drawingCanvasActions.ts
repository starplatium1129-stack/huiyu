import type { DrawingCanvasActionsMessageKey } from '../drawingCanvasActions'

export default {
  sourceChanged: "キャンバスの参照元が切り替わりました。現在のワークスペースから画像を選び直してください。",
  saving: "生成結果を保存中です。しばらくしてから再試行してください。",
  notSaved: "この結果はまだ保存されていません。作品に保存してから再試行してください。",
  checkRecord: "生成結果の保存記録を読み込めません。作品で確認してください。",
  backgroundFailed: "ルームの背景を保存できませんでした。もう一度お試しください。",
  backgroundSet: "{value1}のルーム背景に設定しました。キャラクタールームで確認できます。",
  roomFailed: "キャラクタールームに生成結果を持ち込めませんでした。もう一度お試しください。",
  resizeAssets: "素材パネルの幅を調整",
  resizeInspector: "設定パネルの幅を調整",
  pixels: "{value1}ピクセル",
  cancelNamed: "{title}をキャンセル",
  cancel: "キャンセル",
  outfit: "「{outfitOverrideLabel}」に着替えました",
  restoreOutfit: "元の衣装に戻す",
  studioArtworkName: "{character} · 工房の作品",
  neneShort: "寧々",
  natsumeShort: "ナツメ",
} satisfies Readonly<Record<DrawingCanvasActionsMessageKey, string>>
