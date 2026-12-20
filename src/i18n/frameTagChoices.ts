import { createLocaleBook } from './runtime'

const messages = {
  collapse: "收起选项",
  expand: "展开全部",
} as const

export type FrameTagChoicesMessageKey = keyof typeof messages
export const frameTagChoicesText = createLocaleBook('frameTagChoices', messages, {
  en: () => import('./en/frameTagChoices'),
  ja: () => import('./ja/frameTagChoices'),
})
