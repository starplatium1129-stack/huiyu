/** Text protocol copied to the external Muse client. It must not depend on the UI locale. */
export function museInboxInstructions(tailscale: boolean): string {
  const inbox = tailscale ? '/desktop/pending' : '/api/muse/desktop/inbox'
  const reply = tailscale ? '/desktop/replies' : '/api/muse/desktop/reply'
  const connection = tailscale ? '使用绘遇的 Tailscale 地址和端口' : '沿用绘遇远程出图的地址和 X-Token'
  return [
    `${connection}，建立独立的绘遇桌面收信循环。`,
    `1. 持续 GET ${inbox}?wait=25（HTTP 超时 ≥40s），空收件箱立即续接（若缺少 inboxWaitSeconds 则等 2s），失败按 Retry-After 退避。`,
    `2. 按 conversationId、角色设定与 messages 回答，在 expiresAt 前用 POST ${reply} 提交 {"requestKey":"来信编号","text":"角色回复"}。`,
    `3. 用户要出图且来信 drawingAllowed 为 true 时，在上述回复里附带 drawing。它沿用远程批次的 ids 或 items 参数，省略 requestKey。文字先回复，绘遇会提交这批图并在原对话展示。每个 requestKey 只回复一次，重试沿用原编号和完整回复。`,
  ].join('\n')
}
