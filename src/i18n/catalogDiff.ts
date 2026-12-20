import { createLocaleBook } from './runtime'

const messages = {
  title: "修改预览",
  result: "已检查 {checkedFields} 个提示词源字段；编译效果与真实画面仍需核对。",
  pending: "待整理的内容",
  added: "新加入",
  archived: "将归档",
  edited: "已编辑",
  review: "需复核 · {field}：{message}",
  before: "原来",
  empty: "尚未填写",
  after: "现在",
  reordered: "展示位置已调整。",
  full: "查看完整变化",
  identity: "登记归档身份",
  keep: "保留归档身份，后续新增内容将继续避开该编号。",
  yes: "是",
  no: "否",
} as const

export type CatalogDiffMessageKey = keyof typeof messages
export const catalogDiffText = createLocaleBook('catalogDiff', messages, {
  en: () => import('./en/catalogDiff'),
  ja: () => import('./ja/catalogDiff'),
})
