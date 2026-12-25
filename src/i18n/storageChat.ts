import { createLocaleBook } from './runtime.ts'

const messages = {
  noMultiWindowArchive: "当前浏览器不支持多窗口归档保存，请使用桌面版或新版浏览器。",
  archiveAbnormal: "聊天归档格式异常，无法读取。",
  archiveIncomplete: "聊天归档结构不完整，无法读取。",
  archiveCorrupt: "聊天归档已损坏，无法读取。",
  chatHistoryInvalid: "聊天记录格式无效。",
  chatPrefsUnsaved: "聊天偏好未保存，请恢复连接后重试。",
  relOwner: "工坊主人",
  relFriend: "朋友",
  relConfidant: "知己",
  relLover: "恋人",
  unknownChatProfile: "未知的聊天偏好",
  affectionInvalid: "好感度存储格式无效",
} as const

export type StorageChatMessageKey = keyof typeof messages

export const tStorageChat = createLocaleBook('storageChat', messages, {
  en: () => import('./en/storageChat.ts'),
  ja: () => import('./ja/storageChat.ts'),
})
