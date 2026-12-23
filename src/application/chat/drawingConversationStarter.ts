/** Editable in-character message content, not an interface label. Keep the conversation language. */
export function drawingConversationStarter(title?: string | null): string {
  const topic = title ? `「${title}」` : '这张新画' // i18n-ignore: editable in-character message content matching conversation language
  return `我刚在画室画好了${topic}，你觉得这次的氛围和细节怎么样？` // i18n-ignore: editable in-character message content matching conversation language
}
