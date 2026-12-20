import { createLocaleBook } from './runtime'

const messages = {
  notReady: "预览未就绪",
} as const

export type AssetThumbMessageKey = keyof typeof messages
export const assetThumbText = createLocaleBook('assetThumb', messages, {
  en: () => import('./en/assetThumb'),
  ja: () => import('./ja/assetThumb'),
})
