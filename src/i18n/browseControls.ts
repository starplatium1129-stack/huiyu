import { createLocaleBook } from './runtime'

const messages = {
  clearSearch: '清除搜索',
  pages: '分页',
  previous: '上一页',
  next: '下一页',
  position: '第 {page} / {pages} 页',
  pageNumbers: '{label}页码',
  goToPage: '第 {page} 页',
  choose: '请选择',
  searchOptions: '搜索选项…',
  noOptions: '没有匹配的选项',
} as const

export type BrowseControlsMessageKey = keyof typeof messages
export const browseControlsText = createLocaleBook('browseControls', messages, {
  en: () => import('./en/browseControls'),
  ja: () => import('./ja/browseControls'),
})
