import { createLocaleBook } from './runtime'

const messages = {
  wardrobeFailed: "角色衣柜暂时没有读到。",
  originalLook: "角色原造型",
  background: "项目空镜",
  scenePresets: "场景预设",
  autoFace: "自动找同角色特写",
  noFace: "不附带特写",
  tagsOnly: "只用点选标签",
  needPortrait: "请先选一张角色立绘。",
  needOutfit: "选一至四套衣装，或搭配服装部件。",
  needVariation: "选一至四个变化。",
  needScene: "请选择一个场景。",
  needComposition: "请至少选一种构图。",
  alreadyClean: "这张角色立绘已经整理好了。",
  unsupported: "本地模型暂不支持这组参考图或画幅。",
  defaultCharacterName: "角色",
  cleanPortraitTitle: "{name} · 干净立绘",
  customPartsLabel: "自选搭配",
} as const

export type GuideFeedbackMessageKey = keyof typeof messages
export const guideFeedbackText = createLocaleBook('guideFeedback', messages, {
  en: () => import('./en/guideFeedback'),
  ja: () => import('./ja/guideFeedback'),
})
