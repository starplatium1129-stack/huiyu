import { createLocaleBook } from './runtime'

const messages = {
  landscape: "横幅 · 768 × 512",
  portrait: "竖幅 · 512 × 768",
  square: "方形 · 768 × 768",
  landscapeHd: "横幅 · 1024 × 768",
  portraitHd: "竖幅 · 768 × 1024",
  squareHd: "方形 · 1024 × 1024",
  guideInvalid: "点选草稿格式无法读取",
  assetInvalid: "点选素材格式无效",
  tagInvalid: "点选标签格式无效",
  draftInvalid: "工坊草稿格式无法读取",
  variationInvalid: "候选变化指令格式无效",
  sourceInvalid: "角色或场景来源格式无效",
  nameInvalid: "候选名称格式无效",
  stepsInvalid: "候选步数格式无效",
  jobInvalid: "候选任务记录无法读取",
  needsUpdate: "这份工坊草稿需要更新版本的绘遇才能打开",
  batchInvalid: "批量任务记录无法读取",
  portraitInvalid: "立绘准备记录无法读取",
  mismatch: "立绘准备与候选图不匹配",
  seedRange: "种子须为 0 到 2147483647 之间的整数，并给每张候选留一个递增值",
} as const

export type KeyframeDraftUiMessageKey = keyof typeof messages
export const keyframeDraftUiText = createLocaleBook('keyframeDraftUi', messages, {
  en: () => import('./en/keyframeDraftUi'),
  ja: () => import('./ja/keyframeDraftUi'),
})
