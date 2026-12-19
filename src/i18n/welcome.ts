import { createTranslator } from './runtime'

const messages = {
  welcome: ["欢迎来到绘遇", "Welcome to HUIYU", "HUIYU へようこそ"],
  closeGuide: ["关闭使用引导", "Close getting started guide", "はじめてのガイドを閉じる"],
  start: ["开始创作", "Start creating", "制作を始める"],
  guestExecution: ["生成任务在分享者的电脑上执行。", "Generation runs on the host's computer.", "生成は共有者のコンピューターで実行されます。"],
  configureDrawing: ["配置绘图", "Set up drawing", "イラスト生成を設定"],
  browseFirst: ["先浏览", "Browse first", "まず見る"],
  browse: ["开始浏览", "Start browsing", "閲覧を始める"],
  chooseScene: ["挑选场景", "Choose a scene", "シーンを選ぶ"],
  openStudio: ["进入绘制台", "Open drawing studio", "イラスト制作を開く"],
} as const

export const welcomeText = createTranslator(messages)
