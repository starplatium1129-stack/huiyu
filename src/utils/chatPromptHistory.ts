import { applyChatDisplayRegex, type ChatRegexRule } from './chatRpSettingsDomain.ts'

export interface PromptHistoryMessage {
  mid: string
  role: 'user' | 'assistant'
  content: string
}
interface HistoryBudget { maxMessages: number; maxChars: number }
interface SummaryBoundary { text?: unknown; summarizedThroughMid?: unknown }
interface PromptHistoryOptions {
  statusBarEnabled?: boolean
  regexRules?: readonly ChatRegexRule[]
}
const CONTEXT_FLOOR = 16

function assistantText(content: string, keepStatus: boolean): string {
  const withoutThought = content.replace(/<(?:think|thought|reasoning)(?=[\s/>])[^>]*\/\s*>/gi, ' ')
    .replace(/<(think|thought|reasoning)(?=[\s/>])[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
  if (keepStatus) return withoutThought
  return withoutThought
    .replace(/<status(?=[\s/>])[^>]*\/\s*>/gi, ' ')
    .replace(/<status(?=[\s/>])[^>]*>[\s\S]*?(?:<\/status\s*>|$)/gi, ' ')
    .replace(/<\/status\s*>/gi, ' ')
    .replace(/\[(?:mood|emotion)\s*[:=][^\]\r\n]*(?:\]|(?=\r?\n|$))/gi, ' ')
}

function applyPromptRegex(content: string, rules?: readonly ChatRegexRule[]): string {
  if (!content || !rules?.length) return content
  const promptRules = rules.filter(rule => rule.enabled && rule.target === 'both')
  return promptRules.length ? applyChatDisplayRegex(content, promptRules) : content
}

function trimTail(content: string, limit: number): string {
  return content.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, '')
}

export function selectPromptHistory(
  messages: readonly PromptHistoryMessage[],
  budget: HistoryBudget,
  summary: SummaryBoundary,
  options?: PromptHistoryOptions,
): { role: PromptHistoryMessage['role']; content: string }[] {
  const marker = typeof summary.text === 'string' && summary.text.trim()
    && typeof summary.summarizedThroughMid === 'string' && summary.summarizedThroughMid
    ? summary.summarizedThroughMid : undefined
  let covered = -1
  if (marker) for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.mid === marker) { covered = i; break }
  }
  const floor = covered >= 0 ? Math.min(budget.maxMessages, CONTEXT_FLOOR) : 0
  const maxStatusExamples = options?.statusBarEnabled ? 1 : 0
  const history: { role: PromptHistoryMessage['role']; content: string }[] = []
  let chars = 0, assistantExamples = 0
  for (let i = messages.length - 1; i >= 0 && history.length < budget.maxMessages; i--) {
    if (covered >= 0 && i <= covered && history.length >= floor) break
    const message = messages[i]!
    if (typeof message.content !== 'string') continue
    const isAssistant = message.role === 'assistant'
    const baseText = isAssistant ? assistantText(message.content, assistantExamples < maxStatusExamples) : message.content
    const cleaned = applyPromptRegex(baseText, options?.regexRules)
    if (!cleaned.trim()) continue
    const reserve = floor && history.length < floor
      ? Math.min(256, Math.floor(budget.maxChars / floor)) * (floor - history.length - 1) : 0
    const allowance = budget.maxChars - chars - reserve
    if (allowance < 1) break
    const content = trimTail(cleaned, Math.min(16_000, allowance))
    if (!content.trim()) continue
    if (isAssistant) assistantExamples++
    chars += content.length
    history.push({ role: message.role, content })
  }
  return history.reverse()
}
