import { createLocaleBook } from './runtime.ts'

const messages = {
  screenNotCapturedRetry: "没有截取到屏幕，请重试。",
  screenImageInvalidRetry: "没有收到有效的屏幕图片，请重试。",
  screenImageUnreadableRetry: "屏幕图片无法读取，请重新截图。",
  browserNoScreenShare: "当前浏览器不支持分享屏幕，请使用桌面客户端或支持分享的浏览器。",
  noScreenFrameAcquired: "没有获取到屏幕画面。",
  screenUnavailableRestore: "画面暂不可用，请恢复共享窗口后重试。",
  screenReadFailedRetry: "无法读取屏幕画面，请重试。",
  sendFrameConfirmTitle: "发送这一帧画面？",
  sendFrameConfirmMessage: "共享已停止。只将刚才选中的一帧发送给 {origin} 识别，画面可能包含私人信息。",
  sendFrameConfirmBtn: "发送这一帧",
  sendFrameCancelBtn: "不发送",
  clipboardImageReadFailed: "无法读取图片，请重新复制后重试。",
  localCompanionsHttpError: "本机角色目录 HTTP {status}",
  localCompanionsInvalidFormat: "本机角色目录格式无效",
  museConnTailscale: "使用绘遇的 Tailscale 地址和端口",
  museConnRemoteToken: "沿用绘遇远程出图的地址和 X-Token",
  museInstHeader: "{connection}，建立独立的绘遇桌面收信循环。",
  museInstStep1: "1. 持续 GET {inbox}?wait=25（HTTP 超时 ≥40s），空收件箱立即续接（若缺少 inboxWaitSeconds 则等 2s），失败按 Retry-After 退避。",
  museInstStep2: "2. 按 conversationId、角色设定与 messages 回答，在 expiresAt 前用 POST {reply} 提交 {\"requestKey\":\"来信编号\",\"text\":\"角色回复\"}。",
  museInstStep3: "3. 用户要出图且来信 drawingAllowed 为 true 时，在上述回复里附带 drawing。它沿用远程批次的 ids 或 items 参数，省略 requestKey。文字先回复，绘遇会提交这批图并在原对话展示。每个 requestKey 只回复一次，重试沿用原编号和完整回复。",
} as const

export type UtilsCompanionLazyMessageKey = keyof typeof messages

export const tUtilsCompanionLazy = createLocaleBook('utilsCompanionLazy', messages, {
  en: () => import('./en/utilsCompanionLazy.ts'),
  ja: () => import('./ja/utilsCompanionLazy.ts'),
})
