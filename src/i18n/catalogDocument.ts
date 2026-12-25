import { createLocaleBook } from './runtime'

const messages = {
  search: "搜索标签",
  searchHint: "搜索标签…",
  updateHint: "修改名称或删除用词时，相关故事也会一起更新。保存前可以预览这些变化。",
  retired: "{retiredCount} 条旧词已归档，保留原有故事引用；当前列表仅展示正在使用的词条。",
  weight: "权重",
  delete: "删除标签",
  add: "新增标签",
  pages: "标签分页",
  idHint: "每行填写一份故事的编号，顺序就是展示次序",
  conflicts: "重复词与别名的归属在高级字段中维护，可与用词修改一起预览和保存。新冲突需要明确选择归属。",
  readonly: "这份资料由专门流程维护，可以在这里查看。",
  keywords: "绘制关键词",
  name: "显示名称",
  category: "分类",
  core: "人物核心场景",
  signature: "招牌场景",
  featured: "精选场景",
  review: "待审核场景",
} as const

export type CatalogDocumentMessageKey = keyof typeof messages
export const catalogDocumentText = createLocaleBook('catalogDocument', messages, {
  en: () => import('./en/catalogDocument'),
  ja: () => import('./ja/catalogDocument'),
})
