import { createLocaleBook } from './runtime.ts'

const messages = {
  localToolPermReadFailed: "本机工具权限暂时无法读取，工具保持关闭。",
  localConnChangedToolsOff: "本机连接已变化，工具保持关闭。",
  toolPermUnavailable: "工具权限不可用",
  toolPermNotSaved: "工具权限未保存",
  enableRoomToolsAndScreenCapture: "请到角色房间的「聊天设置 → 更多选项」，开启「房间工具」和「屏幕截图」。仍需逐次确认。",
  roomToolPermThisClosed: "此项房间工具权限已关闭。",
  screenDestinationUnknown: "无法确认截图将发送到哪个 API，已停止截图。",
  allowScreenCaptureTitle: "允许看屏？",
  allowScreenCaptureMessage: "发送给 {destination}\n仅截一次主屏幕，先遮住私人内容。",
  captureAndSend: "截图并发送",
  decline: "拒绝",
  userDeclinedScreenCapture: "用户拒绝本次截图与外发；不要重复请求。",
  screenCapturePermClosed: "屏幕截图权限已关闭。",
  localToolInvalidResponse: "本机工具返回了无效响应。",
  toolPermClosedNotSentApi: "工具权限已关闭，返回内容不会继续发送给 API。",
  localToolNoDetails: "本机工具未返回详情。",
} as const

export type CompanionToolExecMessageKey = keyof typeof messages

export const tCompanionToolExec = createLocaleBook('companionToolExec', messages, {
  en: () => import('./en/companionToolExec.ts'),
  ja: () => import('./ja/companionToolExec.ts'),
})
