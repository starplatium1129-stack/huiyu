import { createLocaleBook } from './runtime'

const messages = {
  home: "回到首页",
  title: "创作你的第一张 CG",
  lead: "选场景、定角色、生成入册。",
  checkEngine: "确认绘图服务",
  checkHint: "生成前请在控制面板确认绘图环境就绪。",
  configure: "配置绘图",
  steps: "从灵感到作品的四步",
  chooseScene: "挑选灵感场景",
  lighting: "构图与樱色柔光设定",
  chooseHint: "挑选剧情设定、构图与光影风格。",
  inspiration: "灵感场景",
  lookbook: "参考画册",
  loadScene: "载入场景与角色",
  sync: "角色、服装与场景描述同步",
  loadHint: "一键载入工作台，角色、服装与描述自动同步。",
  characterScenes: "角色场景",
  generate: "生成画面",
  preview: "画室取景台实时成片",
  generateHint: "点击「生成图片」，画布实时呈现成片过程。",
  openStudio: "进入工作台",
  archive: "作品入册",
  organize: "按角色归档与本地珍藏",
  archiveHint: "成片一键存入作品册，支持按角色整理与本地导出。",
  works: "我的作品",
} as const

export type UserGuideMessageKey = keyof typeof messages
export const userGuideText = createLocaleBook('userGuide', messages, {
  en: () => import('./en/userGuide'),
  ja: () => import('./ja/userGuide'),
})
