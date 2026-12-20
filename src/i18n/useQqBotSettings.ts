import { createLocaleBook } from './runtime'

const messages = {
  invalidAppId: "请输入 QQ 开放平台里的数字 AppID。",
  invalidSecret: "请检查 AppSecret 是否复制完整。",
  unconfigured: "未配置",
  botSummary: "已配置 {length} 个 · {online} 个在线",
  readFailed: "无法读取 QQ 机器人设置。",
  saveFailed: "连接设置暂时无法保存。",
} as const

export type UseQqBotSettingsMessageKey = keyof typeof messages
export const useQqBotSettingsText = createLocaleBook('useQqBotSettings', messages, {
  en: () => import('./en/useQqBotSettings'),
  ja: () => import('./ja/useQqBotSettings'),
})
