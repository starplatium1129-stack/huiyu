import { createLocaleBook } from './runtime'

const messages = {
  fileChecks: "环境文件检查进度",
  checkingSize: "正在确认文件大小",
  environmentFiles: "环境文件",
  converted: "已转换",
  currentFile: "当前文件",
  processed: "文件处理量",
  totalUnknown: "总量待确认",
  checkExisting: "检查已有文件",
  connect: "连接下载源",
  download: "正在下载",
  retry: "正在重试",
  verify: "校验文件",
  copy: "正在复制",
  extract: "正在解压",
  install: "正在安装",
  activate: "正在启用",
  validate: "核验环境与模型",
  convert: "正在转换模型",
  prepare: "正在准备",
  prepared: "文件已就绪，继续下一步",
  runtime: "安装运行环境",
  models: "准备模型文件",
  service: "启动服务",
  settings: "检查配置",
  processing: "正在处理",
  conversionProgress: "模型转换进度",
  currentProgress: "当前文件进度",
  fileProgress: "文件处理进度",
} as const

export type SetupTransferProgressMessageKey = keyof typeof messages
export const setupTransferProgressText = createLocaleBook('setupTransferProgress', messages, {
  en: () => import('./en/setupTransferProgress'),
  ja: () => import('./ja/setupTransferProgress'),
})
