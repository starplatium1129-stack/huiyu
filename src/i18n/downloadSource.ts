import { createLocaleBook } from './runtime'

const messages = {
  title: "下载源模式",
  hint: "立即生效，无需重启；所有模型与资源包均会校验 SHA-256。",
  autoLabel: "自动优选（推荐）",
  autoDesc: "开下前 1–2 秒并行测速，国内环境优先试用魔搭 / HF-Mirror / GitHub 镜像并记住最快源。",
  chinaLabel: "国内镜像",
  chinaDesc: "优先使用魔搭（ModelScope）、HF-Mirror 与国内 GitHub 镜像加速。",
  directLabel: "全球直连",
  directDesc: "直接连接 Hugging Face / GitHub 官方源，不经第三方镜像。",
  saving: "正在切换下载源…",
  savedAuto: "已切换为「自动优选（推荐）」",
  savedChina: "已切换为「国内镜像」",
  savedDirect: "已切换为「全球直连」",
  saveFailed: "切换下载源失败：{error}",
  systemDriveTitle: "建议先切换 AI 工作区到非系统盘",
  systemDriveBody: "当前下载目录仍为系统盘默认路径。模型、素材包、生成结果与缓存体积较大（通常需 15 GB 以上），建议先切换到 D 盘或其他大容量磁盘，避免占满 C 盘空间。",
  currentPathLabel: "当前默认目录",
  switchDriveAction: "切换目录（推荐）",
  continueOnCDrive: "仍下载到当前目录",
  cancelAction: "先不下载",
} as const

export type DownloadSourceMessageKey = keyof typeof messages
export const downloadSourceText = createLocaleBook('downloadSource', messages, {
  en: () => import('./en/downloadSource'),
  ja: () => import('./ja/downloadSource'),
})
