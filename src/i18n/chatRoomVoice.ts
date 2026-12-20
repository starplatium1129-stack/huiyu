import { createLocaleBook } from './runtime'

const messages = {
  title: "角色语音输出配置 · {characterName}",
  advanced: "控制室高级设置",
  close: "关闭语音配置",
} as const

export type ChatRoomVoiceMessageKey = keyof typeof messages
export const chatRoomVoiceText = createLocaleBook('chatRoomVoice', messages, {
  en: () => import('./en/chatRoomVoice'),
  ja: () => import('./ja/chatRoomVoice'),
})
