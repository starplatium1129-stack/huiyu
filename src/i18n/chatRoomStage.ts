import { createLocaleBook } from './runtime'

const messages = {
  stage: "{name}的角色舞台",
  loadingPortrait: "正在加载立绘…",
  noPortrait: "暂无静态立绘，可加载动态立绘",
  unavailable: "立绘暂未加载，对话仍可继续",
  reload: "重新加载立绘",
  recovering: "正在恢复 2.5D 图形连接…",
  recoverLabel: "正在恢复 2.5D 图形连接",
  retry: "重试 2.5D。{error}",
  load: "加载{name}动态立绘",
  onDemand: "按需下载模型",
  studio: "外置 Live2D 工作室",
  about: "关于{name}",
  singleOutfit: "{name}当前只有{activeOutfitLabel}",
  outfits: "{name}服装",
  chooseOutfit: "选择服装",
  switchStatic: "切换为静态立绘",
  framing: "角色取景",
  size: "大小",
  characterSize: "角色大小",
  horizontal: "左右",
  horizontalPos: "角色左右位置",
  vertical: "高低",
  verticalPos: "角色高低位置",
  reset: "恢复默认取景",
  closeStudio: "关闭模型工作室",
  modelStudio: "模型工作室",
  recoveringBadge: "2.5D 恢复中…",
  reloadBadge: "2.5D · 重新加载",
  retryBadge: "2.5D 暂不可用 · 重试",
} as const

export type ChatRoomStageMessageKey = keyof typeof messages
export const chatRoomStageText = createLocaleBook('chatRoomStage', messages, {
  en: () => import('./en/chatRoomStage'),
  ja: () => import('./ja/chatRoomStage'),
})
