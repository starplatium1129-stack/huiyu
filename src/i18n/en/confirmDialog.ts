import type { ConfirmDialogMessageKey } from '../confirmDialog'

export default {
  confirm: "Confirm",
  cancel: "Cancel",
  closeConfirm: "Close confirmation dialog",
} satisfies Readonly<Record<ConfirmDialogMessageKey, string>>
