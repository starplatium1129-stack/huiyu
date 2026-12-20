import { createLocaleBook } from './runtime'

const messages = {
  permissions: "本机工具权限 · 全窗口共享",
  allow: "允许",
  off: "关闭",
  disclosure: "允许读取的文件内容会发送给本次聊天 API；截图需每次确认截取并发送。写入仅限 creations/ 创作目录。",
  readFiles: "读取文件与图片",
  writeFiles: "写入创作文件",
  screen: "屏幕截图（逐次确认）",
  commands: "执行命令（还需主机授权）",
} as const

export type ChatRoomToolsMessageKey = keyof typeof messages
export const chatRoomToolsText = createLocaleBook('chatRoomTools', messages, {
  en: () => import('./en/chatRoomTools'),
  ja: () => import('./ja/chatRoomTools'),
})
