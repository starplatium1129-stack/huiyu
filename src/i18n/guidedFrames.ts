import { createLocaleBook } from './runtime'

const messages = {
  title: "点选创作",
  mode: "创作方式",
  character: "角色",
  selectPortrait: "选一张角色立绘",
  importPortrait: "导入角色立绘",
  wardrobe: "角色衣柜",
  reloadWardrobe: "重读角色衣柜",
  generalWardrobe: "通用衣柜",
  combine: "搭配服装部件",
  pieces: "服装部件",
  look: "当前造型",
  variation: "差分类型",
  expression: "表情",
  action: "动作",
  scene: "场景",
  selectScene: "选场景预设或项目空镜",
  importScene: "导入空镜",
  composition: "构图与氛围",
  start: "开始换装",
  change: "换装",
  expressionAction: "表情 / 动作",
  shoot: "拍场景套图",
  clean: "整理立绘",
} as const

export type GuidedFramesMessageKey = keyof typeof messages
export const guidedFramesText = createLocaleBook('guidedFrames', messages, {
  en: () => import('./en/guidedFrames'),
  ja: () => import('./ja/guidedFrames'),
})
