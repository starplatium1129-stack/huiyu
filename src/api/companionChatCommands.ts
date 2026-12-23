// Commands accepted by the QQ / WeChat bridges. These are protocol tokens,
// not UI labels: the displayed example and copied text must agree.
export const companionChatCommands = {
  // i18n-ignore: QQ/WeChat bot protocol slash command tokens
  pairOwner: '/绑定', pairGroup: '/绑定群', pairFriend: '/绑定好友',
  // i18n-ignore: QQ/WeChat bot protocol slash command tokens
  requestVoice: '/语音', requestImage: '/取图',
} as const
