import { createLocaleBook } from './runtime'

const messages = {
  entry: "配置入口",
  quick: "本地绘图（推荐）",
  chat: "离线对话",
  advanced: "进阶工作流（ComfyUI）",
  checking: "正在检测引擎状态…",
  local: "绘图与离线对话",
  chatLocal: "离线对话模型",
} as const

export type ControlSetupPanelMessageKey = keyof typeof messages
export const controlSetupPanelText = createLocaleBook('controlSetupPanel', messages, {
  en: () => import('./en/controlSetupPanel'),
  ja: () => import('./ja/controlSetupPanel'),
})
