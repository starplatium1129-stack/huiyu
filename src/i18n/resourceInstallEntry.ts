import { createLocaleBook } from './runtime'

const messages = {
  assets: "离线素材",
  import: "导入离线素材",
  hint: "支持 ZIP 压缩包或已解压目录，按需加载。",
  opening: "打开中…",
  assistant: "资源安装助手",
  failed: "安装助手未能打开，请重新启动绘遇后再试。",
} as const

export type ResourceInstallEntryMessageKey = keyof typeof messages
export const resourceInstallEntryText = createLocaleBook('resourceInstallEntry', messages, {
  en: () => import('./en/resourceInstallEntry'),
  ja: () => import('./ja/resourceInstallEntry'),
})
