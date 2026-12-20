import { createLocaleBook } from './runtime'

const messages = {
  hostOnly: "ChatGPT 订阅额度仅支持在运行绘遇的本机使用。",
  timeout: "连接 OpenAI 超时，请检查网络或代理后重试。",
  network: "无法连接绘遇后端或 OpenAI，请检查网络和代理设置。",
  localOnly: "ChatGPT 订阅额度仅支持在本机使用。",
  checking: "正在检查 ChatGPT 登录状态…",
  disconnected: "尚未连接 ChatGPT 订阅。",
  waiting: "正在等待浏览器完成 ChatGPT 登录与授权…",
  signIn: "请在聊天设置中登录 ChatGPT。",
  needsConsent: "已登录 ChatGPT 账号，但尚未开启订阅额度授权。",
  paused: "ChatGPT 订阅额度已达上限，发送已暂停。",
  active: "ChatGPT 订阅 · {selectedModelName}",
  fetching: "正在获取 ChatGPT 可用模型…",
  fetchFirst: "请在聊天设置中获取 ChatGPT 可用模型。",
  noModels: "当前 ChatGPT 账号没有可用模型。",
  connected: "已连接 ChatGPT 订阅额度。",
  pending: "已登录 ChatGPT 账号，订阅额度权限待开启。",
  emptyList: "当前 ChatGPT 账号没有返回可选模型列表，请稍后重试。",
  fetchError: "无法获取 ChatGPT 可用模型列表。",
  startError: "无法启动 ChatGPT 登录流程。",
  canceled: "已取消本次 ChatGPT 登录。",
  cancelError: "取消登录失败。",
  switchError: "切换 ChatGPT 账号失败。",
  modelError: "保存 ChatGPT 模型失败。",
  resumed: "已恢复发送 ChatGPT 对话。",
  resumeError: "无法恢复发送，请稍后重试。",
  signedOut: "已退出当前 ChatGPT 会话，账号映射已保留便于下次快捷登录。",
  revokeUnconfirmed: "本地凭据已清除，但未能确认远程撤销；建议前往 ChatGPT 设置断开本应用。",
  signOutError: "退出 ChatGPT 登录失败。",
  removed: "已移除该 ChatGPT 账号记录。",
  removeUnconfirmed: "已移除本地账号记录，但未能确认远程撤销；可在 ChatGPT 设置中断开连接。",
  removeError: "移除 ChatGPT 账号失败。",
} as const

export type ChatRoomAuthMessageKey = keyof typeof messages
export const chatRoomAuthText = createLocaleBook('chatRoomAuth', messages, {
  en: () => import('./en/chatRoomAuth'),
  ja: () => import('./ja/chatRoomAuth'),
})
