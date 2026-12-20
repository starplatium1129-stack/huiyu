import { createLocaleBook } from './runtime'

const messages = {
  search: "搜索当前分类",
  searchHint: "搜索名称、编号或关键词",
  sort: "排列方式",
  filterContent: "筛选内容",
  activeCount: "筛选，已用 {length} 项",
  filters: "筛选",
  all: "全部{label}",
  clear: "清除筛选",
  active: "已用筛选",
  remove: "移除{label}筛选 {value}",
  order: "整理顺序",
  byName: "按名称",
  newest: "最近加入",
  updated: "最近编辑",
  character: "角色",
  category: "分类",
  rating: "分级",
} as const

export type ListFiltersMessageKey = keyof typeof messages
export const listFiltersText = createLocaleBook('listFilters', messages, {
  en: () => import('./en/listFilters'),
  ja: () => import('./ja/listFilters'),
})
