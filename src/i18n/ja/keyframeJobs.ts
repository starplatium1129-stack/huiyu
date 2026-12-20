import type { KeyframeJobsMessageKey } from '../keyframeJobs'

export default {
  failed: "操作を完了できませんでした。もう一度お試しください。",
  finishBatch: "現在のバッチを完了するかキャンセルしてから参照画像を変更してください。",
  refLimit: "このモデルで使用できる参照画像は {limit} 枚までです。",
  preparing: "立ち絵を調整中",
  candidate: "候補 {value}/{count}",
  reconnecting: "元のタスクに再接続中",
  prepareRefs: "参照画像を準備",
  refMissing: "読み込めなくなった参照画像があります",
  portraitMissing: "準備済みの立ち絵がありません。残りの候補をキャンセルしてから再試行してください",
  portraitReady: "立ち絵の準備ができました。",
  portraitSaved: "立ち絵を保存し、残りの候補をキャンセルしました。",
  partial: "生成できた候補をライブラリに追加しました。未完了：{incomplete} 枚。",
  collected: "候補を素材ライブラリに追加しました。",
  selectInputs: "準備済みのモデルと参照画像を選び、編集指示を入力してください。",
  duplicate: "参照画像に同じ元画像が含まれています。重複を削除してください。",
  unsupported: "このモデルは現在のサイズまたは参照画像数に対応していません。調整してから生成してください",
  steps: "このモデルは指定されたサンプリングステップ数に対応していません",
  variationLimit: "1バッチにつき変更指示は4件まで、結合後の指示は1枚あたり4000字までです",
  cancelled: "未完了の候補をキャンセルしました。ライブラリに追加済みの結果は保持されます。",
} satisfies Readonly<Record<KeyframeJobsMessageKey, string>>
