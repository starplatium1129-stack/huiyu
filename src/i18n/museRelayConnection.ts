import { createLocaleBook } from './runtime'

const messages = {
  title: "Muse 远程出图",
  relay: "中转地址",
  copy: "复制地址",
  hidden: "密钥已隐藏",
  hideToken: "隐藏密钥 X-Token",
  showToken: "显示密钥 X-Token",
  loading: "读取中…",
  hide: "隐藏密钥",
  show: "显示密钥",
  copyToken: "复制 X-Token",
  copyMcpConfig: "复制 MCP 配置",
  copyCliConnect: "复制 CLI 连接命令",
  checking: "检查中…",
  check: "检查中转状态",
  capacity: "暂存容量",
  used: "已用 {value} MiB / {value2} MiB",
  unreported: "当前中转未提供",
  originals: "暂存原图",
  files: "已完成 {readyFiles} 张，传输中 {transferringFiles} 张",
  capabilities: "连接器能力",
  supported: "支持",
  notReported: "未上报",
  capabilityStatus: "语音{value}，模型查询{value2}",
  online: "中转可达，出图机在线",
  offline: "中转可达，出图机离线",
  urlChanged: "中转地址已更换，请刷新设置",
  checkFailed: "检查中转状态失败",
  keyFailed: "读取密钥失败",
} as const

export type MuseRelayConnectionMessageKey = keyof typeof messages
export const museRelayConnectionText = createLocaleBook('museRelayConnection', messages, {
  en: () => import('./en/museRelayConnection'),
  ja: () => import('./ja/museRelayConnection'),
})
