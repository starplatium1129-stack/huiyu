import type { ProjectAssetsUiMessageKey } from '../projectAssetsUi'

export default {
  character: "キャラクターの立ち絵",
  outfit: "衣装差分",
  scene: "シーン背景",
  expression: "表情差分",
  pose: "ポーズ差分",
  keyframe: "ショットのキーフレーム",
  audio: "吹き替え音声",
  clip: "動画クリップ",
  imageRequired: "素材ライブラリから画像のバージョンを選択してください。",
  format: "この原画は絵コンテに割り当てられます。生成に使う場合はPNG、JPEG、WebPで保存して読み込んでください。",
  limit: "参照画像を16 MiB以下に縮小してから読み込んでください。",
  versionFailed: "素材のバージョンを読み込めませんでした",
  urlFailed: "原画のURLを読み込めません",
  imageFailed: "原画を読み込めませんでした（{status}）",
  portraitPending: "このキャラクターの立ち絵は準備できていません",
  portraitMissing: "キャラクター資料に元の立ち絵がありません",
  workMissing: "この作品は移動されたか、別のライブラリに属しています",
  legacyMissing: "旧作品の記録に原画がありません。素材ライブラリからローカルの原画を選択してください",
} satisfies Readonly<Record<ProjectAssetsUiMessageKey, string>>
