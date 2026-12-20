import { createLocaleBook } from './runtime'

const messages = {
  current: "当前剧情",
  back: "返回原剧情",
} as const

export type ChatRoomStoryPickerMessageKey = keyof typeof messages
export const chatRoomStoryPickerText = createLocaleBook('chatRoomStoryPicker', messages, {
  en: () => import('./en/chatRoomStoryPicker'),
  ja: () => import('./ja/chatRoomStoryPicker'),
})
