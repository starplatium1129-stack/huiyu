import type { TaskReceiptMessageKey } from '../taskReceipt'

export default {
  label: "チャット画像生成の受付状況",
  receipt: "チャット画像生成 · {status}",
  received: "受付済み",
  pending: "送信未確認",
  checking: "確認中…",
  check: "受付状況を確認",
  cancelling: "キャンセル中…",
  cancel: "送信をキャンセル",
  checkNote: "元のリクエストを確認するだけで、画像は再生成されません。",
  mismatch: "画像の受付記録が元のタスクと一致しません。元の接続に戻して確認してください。",
  changed: "元の画像リクエストまたはワークスペースが変わりました。再確認してください。",
  ended: "元の画像リクエストは終了しました。新しいイラストを生成できます。",
  notFound: "受付記録はまだ見つかりません。後で再確認するか、送信をキャンセルしてください。再生成はされません。",
  originalImage: "元の画像が見つかりました。元のキャラクターとのチャットに戻って受け取ってください。",
  stopUnconfirmed: "停止はまだ確認できていません。元のリクエストは保持されています。",
  originalTask: "元のタスクが見つかりました。元のキャラクターとのチャットで確認してください。",
  checkFailed: "確認はまだ完了していません。しばらくしてからもう一度お試しください。",
} satisfies Readonly<Record<TaskReceiptMessageKey, string>>
