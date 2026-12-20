import { createLocaleBook } from './runtime'

const messages = {
  model: "补帧模型",
  canvas: "关键帧画幅",
  images: "图片参考",
  version: "选择素材版本",
  add: "加入参考",
  reuse: "沿用关键帧工坊参考",
  order: "补帧参考图顺序",
  raise: "上移参考图 {value}",
  up: "上移",
  lower: "下移参考图 {value}",
  down: "下移",
  removeRef: "移除参考图 {value}",
  remove: "移除",
  first: "首帧画面变化",
  firstHint: "例如，角色刚走到窗前。留空时使用各镜头的描述。",
  last: "尾帧画面变化",
  lastHint: "例如，角色转身望向镜头。留空时使用各镜头的描述。",
  asset: "素材",
  select: "请在关键帧工坊选择 1 至 4 张可用的 PNG、JPEG 或 WebP 参考图。",
  reused: "已沿用工坊中的参考顺序。",
  moved: "参考图已移至第 {value} 位。",
} as const

export type FramePlanMessageKey = keyof typeof messages
export const framePlanText = createLocaleBook('framePlan', messages, {
  en: () => import('./en/framePlan'),
  ja: () => import('./ja/framePlan'),
})
