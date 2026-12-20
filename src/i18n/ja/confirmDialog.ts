import type { ConfirmDialogMessageKey } from '../confirmDialog'

export default {
  confirm: "確認",
  cancel: "キャンセル",
  closeConfirm: "確認ダイアログを閉じる",
} satisfies Readonly<Record<ConfirmDialogMessageKey, string>>
