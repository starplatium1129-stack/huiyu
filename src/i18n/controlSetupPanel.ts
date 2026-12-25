import { createLocaleBook } from './runtime'

const messages = {
  entry: "配置入口",
  quick: "一键绘图（推荐新手）",
  chat: "本地聊天（可选）",
  advanced: "ComfyUI 兼容（进阶）",
  checking: "正在确认当前绘图引擎，也可直接选择上方入口。",
  local: "绘图与本地聊天",
  chatLocal: "本地聊天模型",
} as const

export type ControlSetupPanelMessageKey = keyof typeof messages
export const controlSetupPanelText = createLocaleBook('controlSetupPanel', messages, {
  en: () => import('./en/controlSetupPanel'),
  ja: () => import('./ja/controlSetupPanel'),
})
