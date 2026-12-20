import { createLocaleBook } from './runtime'

const messages = {
  title: "素材库",
  count: "{length} 项素材",
  as: "导入为",
  import: "导入本地文件",
  fromProfile: "从角色档案带来的立绘",
  fromWorks: "从作品册带来的原图",
  collect: "收入素材库",
  pickPortrait: "选角色立绘",
  pickWork: "选已有作品",
  type: "素材类型",
  search: "查找素材",
  searchName: "按名称查找",
  noMatches: "没有符合条件的素材。",
  empty: "先加入一张角色立绘或场景原图。",
  versions: "{title} 的版本",
  reuse: "用这套拍场景",
  reference: "用作参考",
  addVersion: "追加版本",
  more: "显示更多素材",
  source: "{value} · 来源",
  profile: "角色档案 · {catalogId}",
  album: "作品册 · {artworkId}",
  saved: "已保存",
  original: "本地原件 · {value}",
  task: "{modelId} · 任务 {taskId}",
  seed: "种子 {seed}",
  all: "全部素材",
  wait: "等待当前素材导入完成",
  versionSaved: "已保存新版本。镜头仍可引用各自选用的版本。",
  imported: "已导入 {length} 项素材。",
  failed: "导入失败",
  collected: "已收入「{title}」。",
} as const

export type AssetLibraryMessageKey = keyof typeof messages
export const assetLibraryText = createLocaleBook('assetLibrary', messages, {
  en: () => import('./en/assetLibrary'),
  ja: () => import('./ja/assetLibrary'),
})
