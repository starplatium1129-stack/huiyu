import { createLocaleBook } from './runtime'

const messages = {
  title: "手机聊天 · 微信",
  disabled: "已停用",
  paired: "已绑定",
  unpaired: "待绑定",
  noKey: "待生成密钥",
  refresh: "刷新",
  workspace: "连接微信前，请在绘遇桌面版启用本机工作区。",
  character: "陪伴角色",
  wechatCharacter: "微信陪伴角色",
  enable: "启用微信桥接",
  allowDrawing: "允许在微信请求本机绘图",
  drawing: "允许微信绘图",
  save: "保存连接",
  reset: "重置桥接密钥与绑定",
  generate: "生成桥接密钥",
  instructions: "填入 OpenClaw 插件并替换账号 ID，再在微信发绑定命令（15 分钟有效）。",
  copyConfig: "复制桥接配置",
  copyCommand: "复制微信绑定命令",
  setup: "接入步骤",
  bridge: "OpenClaw 桥接",
  guide: "先在同一台电脑上的 OpenClaw 安装腾讯微信插件并扫码，再用绘遇微信桥接插件接管该私聊。",
  nene: "绫地宁宁",
  natsume: "四季夏目",
  accountHint: "替换为微信通道账号 ID",
  readFailed: "暂时无法读取微信连接。",
} as const

export type CompanionWeChatPanelMessageKey = keyof typeof messages
export const companionWeChatPanelText = createLocaleBook('companionWeChatPanel', messages, {
  en: () => import('./en/companionWeChatPanel'),
  ja: () => import('./ja/companionWeChatPanel'),
})
