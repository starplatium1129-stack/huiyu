export interface StorySummaryMessage {
  mid: string
  role: 'user' | 'assistant'
  content: string
}

/** Keep one contiguous window; never acknowledge messages that missed the request. */
export function storySummaryBatch(
  messages: readonly StorySummaryMessage[], cursor: string, end = messages.length,
) {
  const previous = cursor ? messages.findIndex(message => message.mid === cursor) : -1
  const batch: Pick<StorySummaryMessage, 'role' | 'content'>[] = []
  let chars = 0
  let throughMid = ''
  for (let i = previous + 1; i < Math.min(end, messages.length) && batch.length < 60; i++) {
    const message = messages[i]!
    if (typeof message.content !== 'string') continue
    const content = message.content.trim().slice(0, 1000).replace(/[\uD800-\uDBFF]$/u, '')
    if (!content) continue
    const size = content.length + 62 // longest speaker name, separator, newline
    if (chars + size > 24_000) break
    chars += size
    batch.push({ role: message.role, content })
    throughMid = message.mid
  }
  return { messages: batch, throughMid }
}
