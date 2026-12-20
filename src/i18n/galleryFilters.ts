import { createLocaleBook } from './runtime'

const messages = {
  region: "生成条件与常用组合",
  generationFilters: "按生成条件细选",
  selected: "已选 {filterCount} 项",
  summary: "引擎、服装、尺寸与 Seed",
  clear: "清除生成条件",
  byField: "按{label}筛选",
  all: "全部",
  seed: "Seed（精确匹配）",
  enterSeed: "输入 Seed",
  clearUnrecorded: "取消未记录",
  unrecorded: "未记录",
  presets: "常用筛选组合",
  presetsCount: "{count} 组",
  applyPreset: "沿用常用筛选组合",
  removePreset: "移除此组合",
  presetName: "组合名称",
  presetExample: "例如：Anima 收藏竖图",
  saving: "正在保存…",
  save: "保存当前组合",
  unreadable: "有 {skipped} 条组合暂时无法读取，原始记录已保留。",
  engine: "引擎",
  allEngines: "全部引擎",
  model: "模型 / Checkpoint",
  allModels: "全部模型",
  outfit: "角色 · 服装",
  allOutfits: "全部服装",
  imageSize: "生成尺寸",
  allSizes: "全部尺寸",
  review: "候选状态",
  allStates: "全部状态",
  applied: "已沿用组合：{name}",
  saved: "筛选组合已保存，同名组合会更新为当前条件。",
  removed: "筛选组合已移除。",
  choose: "选择常用组合",
} as const

export type GalleryFiltersMessageKey = keyof typeof messages
export const galleryFiltersText = createLocaleBook('galleryFilters', messages, {
  en: () => import('./en/galleryFilters'),
  ja: () => import('./ja/galleryFilters'),
})
