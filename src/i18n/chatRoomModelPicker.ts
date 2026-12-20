import { createLocaleBook } from './runtime'

const messages = {
  expand: "展开{label}",
  customHint: "可直接输入模型名",
  noMatches: "没有匹配的模型",
  use: "使用「{customValue}」",
  placeholder: "搜索并选择模型",
} as const

export type ChatRoomModelPickerMessageKey = keyof typeof messages
export const chatRoomModelPickerText = createLocaleBook('chatRoomModelPicker', messages, {
  en: () => import('./en/chatRoomModelPicker'),
  ja: () => import('./ja/chatRoomModelPicker'),
})
