import { createLocaleBook } from './runtime'

const messages = {
  replay: "回放 / 成册",
  moreRoomActions: "更多房间操作",
  moreChatActions: "更多聊天操作",
  roomAndMemory: "房间与记忆",
  importCardMenu: "导入角色卡（PNG / JSON）",
  manageCards: "角色卡工作台（新建/编辑/导出）",
  manageLorebooks: "世界书管理",
  roleplayDirection: "RP 预设与导演指令",
  chatArchive: "对话归档",
  chatMemory: "记忆与前情摘要",
  myProfile: "我的马甲与档案",
  clearProfile: "清空聊天内容与个人档案",
} as const

export type ChatRoomMenuMessageKey = keyof typeof messages
export const chatRoomMenuText = createLocaleBook('chatRoomMenu', messages, {
  en: () => import('./en/chatRoomMenu'),
  ja: () => import('./ja/chatRoomMenu'),
})
