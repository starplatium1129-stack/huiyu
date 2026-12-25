import { createLocaleBook } from './runtime'

const messages = {
  title: "下载源模式",
  hint: "立即生效，自动校验文件完整性。",
  autoLabel: "自动优选（推荐）",
  autoDesc: "自动测速并记住最快线路。",
  chinaLabel: "国内镜像",
  chinaDesc: "优先使用国内加速镜像。",
  directLabel: "全球直连",
  directDesc: "直连海外官方源。",
  saving: "切换下载源中…",
  savedAuto: "已切换为「自动优选」",
  savedChina: "已切换为「国内镜像」",
  savedDirect: "已切换为「全球直连」",
  saveFailed: "切换失败：{error}",
  systemDriveTitle: "建议改存到非系统盘",
  systemDriveBody: "模型与素材约需 15 GB 以上，建议改存到 D 盘或其他大容量磁盘。",
  currentPathLabel: "当前目录",
  switchDriveAction: "更换盘符（推荐）",
  continueOnCDrive: "仍存当前目录",
  cancelAction: "取消",
  driveSwitchedTitle: "存放目录已更改",
  driveSwitchedBody: "已切换至 {path}，重启绘遇后即可在目录生效并开始下载。",
  restartNowAction: "立即重启",
  laterAction: "稍后手动重启",
} as const

export type DownloadSourceMessageKey = keyof typeof messages
export const downloadSourceText = createLocaleBook('downloadSource', messages, {
  en: () => import('./en/downloadSource'),
  ja: () => import('./ja/downloadSource'),
})
