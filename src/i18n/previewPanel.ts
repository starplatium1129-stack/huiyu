import { createLocaleBook } from './runtime'

const messages = {
  title: "绘制提示词预览",
} as const

export type PreviewPanelMessageKey = keyof typeof messages
export const previewPanelText = createLocaleBook('previewPanel', messages, {
  en: () => import('./en/previewPanel'),
  ja: () => import('./ja/previewPanel'),
})
