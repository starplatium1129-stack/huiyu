import { createLocaleBook } from './runtime.ts'

const messages = {
  noMultiWindowArchive: "当前浏览器不支持安全的多窗口归档保存，请使用桌面版或新版浏览器。",
  archiveAbnormal: "聊天归档格式异常，原件已保留。",
  archiveIncomplete: "聊天归档结构不完整，原件已保留。",
  archiveCorrupt: "聊天归档格式损坏，原件已保留。",
  chatHistoryInvalid: "聊天记录格式无效，原件已保留。",
  chatPrefsUnsaved: "聊天偏好尚未保存，请保留窗口并恢复资料连接后重试。",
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
