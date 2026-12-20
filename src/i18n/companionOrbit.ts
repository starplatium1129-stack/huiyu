import { createLocaleBook } from './runtime'

const messages = {
  chat: "聊天",
  openChat: "打开聊天",
  studio: "画室",
  expressions: "表情",
  characterExpressions: "角色表情",
  motions: "动作",
  interactiveMotions: "互动动作",
  pin: "置顶",
  pinWindow: "置顶窗口",
  move: "移动",
  moveCompanion: "移动桌宠，可用方向键调整，回车确定或 Esc 取消",
  screenWatchSettings: "看屏与陪看设置",
  hide: "隐藏",
  hideCompanion: "隐藏桌宠",
  restoreDefault: "恢复默认",
  switchedTo: "已切换：{label}",
  expressionFailed: "表情暂时没有切换成功，请重试。",
  expressionUnavailable: "表情暂时不可用，请重试。",
  radialMenu: "桌宠环形菜单",
  quickActions: "常用操作",
  backQuickActions: "返回常用操作",
  optionCount: "{length} 项",
  loadPortraitFirst: "先在设置中加载动态立绘，再试试表情和动作。",
  noCategoryOptions: "这个角色还没有配置{categoryLabel}。",
  emotionDuration: "情绪表情保持约 30 秒；聊天时会跟随对话变化。",
  previousPage: "上一页",
  nextPage: "下一页",
  characterList: "角色列表",
  reloadCharacters: "重读角色列表",
  readingCharacters: "正在读取角色…",
} as const

export type CompanionOrbitMessageKey = keyof typeof messages
export const companionOrbitText = createLocaleBook('companionOrbit', messages, {
  en: () => import('./en/companionOrbit'),
  ja: () => import('./ja/companionOrbit'),
})
