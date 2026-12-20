import type { DrawingDraftStatusMessageKey } from '../drawingDraftStatus'

export default {
  savingDraft: "下書きを保存中…",
  savedDraft: "下書きを保存しました。開き直して続けられます。",
  failedDraft: "下書きは未保存です：{reason}",
  pendingDraft: "下書きの保存待ち…",
  restoredDraft: "前回の下書きを復元しました。",
  savedRecovery: "現在の編集内容を保存し、以前の下書きを復元用に保持しました。",
  pendingRecovery: "以前の下書きは保持されています。現在の編集内容はまだ自動保存されていません。",
  reopenWorkspace: "このページを開き直して、現在のワークスペースに接続してください。",
  prepareSelected: "先に選択中の {model} モデルを準備してください。",
  inputNotRestored: "元のタスクの入力を復元できませんでした。入力を読み込み直すか、削除してテキストから生成してください。",
  enterPrompt: "画面の説明または編集指示を入力してください。",
  enableResize: "入力画像のコピーを縮小する設定をオンにしてください。",
  pendingReceipt: "受け付けを確認できていません。元の操作の状態を確認するか、キャンセルをリクエストしてください。",
} satisfies Readonly<Record<DrawingDraftStatusMessageKey, string>>
