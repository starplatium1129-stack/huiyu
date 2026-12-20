import { createLocaleBook } from './runtime'

const messages = {
  preparation: "搜索准备",
  title: "画室搜索",
  retryFailed: "搜索仍未加载，请检查连接后重新载入应用。",
  loadFailed: "搜索暂时无法加载，请重新读取。",
  loading: "正在准备搜索…",
  reloadApp: "重新载入应用",
  retry: "重新读取",
  cancel: "取消打开搜索",
} as const

export type SearchEntryMessageKey = keyof typeof messages
export const searchEntryText = createLocaleBook('searchEntry', messages, {
  en: () => import('./en/searchEntry'),
  ja: () => import('./ja/searchEntry'),
})
