import { createLocaleBook } from './runtime'

const messages = {
  settings: "设置",
  openStudio: "打开绘图画室",
  character: "角色",
  switchCompanion: "切换陪伴角色",
  screenWatch: "看屏",
  characterAppearance: "角色外观",
  cancelWatch: "取消看屏",
  recentChat: "最近对话",
  you: "你",
  thinking: "思考中…",
  replying: "正在回复…",
  quietHours: "安静时段",
  endContinuous: "结束连续对话",
  inspectScreen: "看屏幕",
  chatInput: "桌宠聊天输入",
  messageCharacter: "对{name}说…",
} as const

export type CompanionCommonMessageKey = keyof typeof messages
export const companionCommonText = createLocaleBook('companionCommon', messages, {
  en: () => import('./en/companionCommon'),
  ja: () => import('./ja/companionCommon'),
})
