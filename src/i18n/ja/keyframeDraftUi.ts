import type { KeyframeDraftUiMessageKey } from '../keyframeDraftUi'

export default {
  landscape: "横長・768 × 512",
  portrait: "縦長・512 × 768",
  square: "正方形・768 × 768",
  landscapeHd: "横長・1024 × 768",
  portraitHd: "縦長・768 × 1024",
  squareHd: "正方形・1024 × 1024",
  guideInvalid: "選択式下書きの形式を読み込めません",
  assetInvalid: "選択素材の形式が無効です",
  tagInvalid: "選択タグの形式が無効です",
  draftInvalid: "キーフレーム工房の下書きを読み込めません",
  variationInvalid: "候補の変更指示の形式が無効です",
  sourceInvalid: "キャラクターまたはシーンの出典の形式が無効です",
  nameInvalid: "候補名の形式が無効です",
  stepsInvalid: "候補のステップ数が無効です",
  jobInvalid: "候補タスクの記録を読み込めません",
  needsUpdate: "この下書きを開くには新しいバージョンのHUIYUが必要です",
  batchInvalid: "バッチタスクの記録を読み込めません",
  portraitInvalid: "立ち絵準備の記録を読み込めません",
  mismatch: "準備した立ち絵と候補画像が一致しません",
  seedRange: "シードは0〜2147483647の整数で、各候補で1ずつ増やせる値を指定してください",
} satisfies Readonly<Record<KeyframeDraftUiMessageKey, string>>
