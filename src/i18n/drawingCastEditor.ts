import { createLocaleBook } from './runtime'

const messages = {
  character: "角色",
  source: "角色来源",
  studio: "工作室角色",
  studioTab: "工作室角色",
  popular: "热门角色",
  popularTab: "热门角色",
  unbound: "无角色",
  unboundTab: "无角色",
  neneShort: "宁宁",
  natsumeShort: "夏目",
  neneFull: "绫地宁宁",
  natsumeFull: "四季夏目",
  bothStudioNames: "宁宁与夏目",
  loading: "正在读取热门角色…",
  loadFailed: "读取失败。再次选择「热门角色」可重试。",
  noneAvailable: "暂无可选的热门角色，已保留当前创作。",
  freeCreation: "自由创作，不绑定角色。",
  traits: "角色特征",
  editOriginal: "编辑原创角色",
  addOriginal: "添加原创角色",
  closeOriginal: "关闭原创角色编辑",
  atLeastOne: "称呼和外貌特征至少填写一项。",
  name: "角色称呼",
  nameExample: "例如小树",
  appearance: "外貌特征",
  appearanceExample: "例如黑色短发、绿色眼睛、雀斑",
  gender: "性别",
  nameRequired: "请填写角色称呼或外貌特征。",
  cancel: "取消",
  saveChanges: "保存修改",
  add: "添加角色",
  female: "女",
  male: "男",
  other: "其他",
} as const

export type DrawingCastEditorMessageKey = keyof typeof messages
export const drawingCastEditorText = createLocaleBook('drawingCastEditor', messages, {
  en: () => import('./en/drawingCastEditor'),
  ja: () => import('./ja/drawingCastEditor'),
})
