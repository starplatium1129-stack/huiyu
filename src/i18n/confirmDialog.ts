import { createLocaleBook } from './runtime'

const messages = {
  confirm: "确认",
  cancel: "取消",
  closeConfirm: "关闭确认框",
} as const

export type ConfirmDialogMessageKey = keyof typeof messages
export const confirmDialogText = createLocaleBook('confirmDialog', messages, {
  en: () => import('./en/confirmDialog'),
  ja: () => import('./ja/confirmDialog'),
})
