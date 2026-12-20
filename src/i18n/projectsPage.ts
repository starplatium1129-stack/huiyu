import { createLocaleBook } from './runtime'

const messages = {
  title: "创作项目",
  shotCount: "{title} · {length} 个镜头",
  films: "故事短片",
  importHelp: "选好项目后，点击分镜时间线的「导入旧分镜草稿」。",
  current: "当前项目",
  newProject: "新建创作项目",
  name: "新项目名称",
  nameHint: "例如，雨后的车站",
  create: "新建项目",
  created: "已创建「{created}」。处理完当前镜头后，可在「当前项目」中切换。",
  reload: "重新读取项目",
  loading: "正在读取创作项目…",
  emptyTitle: "在画桌上开启你的第一个分镜项目",
  emptyHint: "创建项目后，就可以统一管理角色设定、参考素材、首尾关键帧与短片镜头。",
  workbench: "镜头工作台",
  keyframes: "关键帧工坊",
  storyboard: "分镜视频",
  retry: "读取失败，请重试",
  notFound: "选中的创作项目不在当前资料库中",
  assetsNotReady: "素材库尚未就绪",
} as const

export type ProjectsPageMessageKey = keyof typeof messages
export const projectsPageText = createLocaleBook('projectsPage', messages, {
  en: () => import('./en/projectsPage'),
  ja: () => import('./ja/projectsPage'),
})
