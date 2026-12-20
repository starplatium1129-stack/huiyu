import { createLocaleBook } from './runtime'

const messages = {
  panelOpening: "正在打开{name}…",
  panelLoadFailed: "{name}暂未加载，请重新读取。",
  panelReload: "{name}仍未加载，请检查连接后重新载入应用。",
  reloadApp: "重新载入应用",
  retry: "重新读取",
} as const

export type AsyncPanelMessageKey = keyof typeof messages
export const asyncPanelText = createLocaleBook('asyncPanel', messages, {
  en: () => import('./en/asyncPanel'),
  ja: () => import('./ja/asyncPanel'),
})
