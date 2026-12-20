import { createLocaleBook } from './runtime'

const messages = {
  companionship: "陪伴",
  more: "更多",
  companionSettings: "桌宠设置",
  closeCompanionSettings: "关闭桌宠设置",
  settingsCategories: "设置分类",
  directoryFailed: "目录选择失败，请重试或手动输入路径",
  aiWorkspace: "AI 工作区",
  workspaceHint: "存放运行库、模型、训练与配音资源。重启后生效，已有文件保留。",
  directoryPath: "目录路径",
  choosingFolder: "选择中…",
  chooseFolder: "选择文件夹",
  saving: "保存中…",
  saveDirectory: "保存目录",
  close: "关闭",
} as const

export type CompanionPreferencesMessageKey = keyof typeof messages
export const companionPreferencesText = createLocaleBook('companionPreferences', messages, {
  en: () => import('./en/companionPreferences'),
  ja: () => import('./ja/companionPreferences'),
})
