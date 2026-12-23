import { assertChatVersion } from './storageKeys.ts'
import {
  isCompanionCharacterId,
  listCompanionCharacterIds,
} from './companionRegistry.ts'
import { tUtilsChatCompanion } from '../i18n/utilsChatCompanion.ts'

export type ChatMemoryCharacter = string

export interface ChatMemoryItem {
  id: string
  character: ChatMemoryCharacter
  text: string
  sourceMid: string
  createdAt: number
  updatedAt: number
  pinned: boolean
  /** Explicit user topic. Only its latest fact is recalled; older facts remain editable. */
  topic?: string
}

export interface ChatMemoryState {
  version: 1
  byCharacter: Record<string, ChatMemoryItem[]>
}

const MAX_ITEMS = 200
const MAX_TEXT = 240

export function emptyChatMemoryState(): ChatMemoryState {
  const state: ChatMemoryState = {
    version: 1,
    byCharacter: Object.fromEntries(listCompanionCharacterIds().map(id => [id, []])),
  }
  return state
}

function cleanText(value: unknown): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)
}
export { cleanText as normalizeChatMemoryText }

function memoryId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `memory-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function isStoredCharacter(value: unknown): value is string {
  return isCompanionCharacterId(value) || typeof value === 'string' && /^card-[a-f0-9]{64}$/.test(value)
}

function normalizeItem(value: unknown, fallbackCharacter: ChatMemoryCharacter): ChatMemoryItem | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const character = record.character ?? fallbackCharacter
  if (!isStoredCharacter(character)) return null
  const text = cleanText(record.text)
  if (!text) return null
  const createdAt = Number(record.createdAt)
  const updatedAt = Number(record.updatedAt)
  return {
    id: cleanText(record.id) || memoryId(),
    character,
    text,
    sourceMid: cleanText(record.sourceMid),
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : Date.now(),
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : Date.now(),
    pinned: record.pinned !== false,
    ...(typeof record.topic === 'string' && record.topic.trim() ? { topic: cleanText(record.topic).slice(0, 40) } : {}),
  }
}

export function normalizeChatMemoryState(value: unknown): ChatMemoryState {
  assertChatVersion(value, 1)
  const state = emptyChatMemoryState()
  if (!value || typeof value !== 'object' || Array.isArray(value)) return state
  const byCharacter = (value as Record<string, unknown>).byCharacter
  if (!byCharacter || typeof byCharacter !== 'object' || Array.isArray(byCharacter)) return state
  for (const character of Object.keys(byCharacter).filter(isStoredCharacter)) {
    const source = (byCharacter as Record<string, unknown>)[character]
    if (!Array.isArray(source)) continue
    state.byCharacter[character] ??= []
    const seen = new Set<string>()
    const seenIds = new Set<string>()
    const items = source.map(raw => normalizeItem(raw, character)).filter((item): item is ChatMemoryItem => Boolean(item && item.character === character)).sort((a, b) => b.updatedAt - a.updatedAt)
    for (const item of items) {
      const key = `${item.topic || ''}\n${item.text}`.toLocaleLowerCase()
      if (seen.has(key) || seenIds.has(item.id)) continue
      seen.add(key)
      seenIds.add(item.id)
      state.byCharacter[character].push(item)
      if (state.byCharacter[character].length >= MAX_ITEMS) break
    }
  }
  return state
}

export function mergeChatMemoryStates(current: ChatMemoryState, incoming: ChatMemoryState): ChatMemoryState {
  current = normalizeChatMemoryState(current)
  incoming = normalizeChatMemoryState(incoming)
  const merged = emptyChatMemoryState()
  for (const character of new Set([...Object.keys(current.byCharacter), ...Object.keys(incoming.byCharacter)])) {
    const seen = new Set<string>()
    const seenIds = new Set<string>()
    merged.byCharacter[character] ??= []
    const items = [...(current.byCharacter[character] || []), ...(incoming.byCharacter[character] || [])]
      .sort((a, b) => b.updatedAt - a.updatedAt)
    for (const item of items) {
      const key = `${item.topic || ''}\n${item.text}`.toLocaleLowerCase()
      if (seen.has(key) || seenIds.has(item.id)) continue
      seen.add(key)
      seenIds.add(item.id)
      merged.byCharacter[character].push(item)
      if (merged.byCharacter[character].length >= MAX_ITEMS) break
    }
  }
  return merged
}

export function rememberChatFact(
  state: ChatMemoryState,
  character: ChatMemoryCharacter,
  textValue: string,
  sourceMid = '',
): ChatMemoryItem | null {
  const text = cleanText(textValue)
  if (!text) return null
  const list = state.byCharacter[character] ||= []
  const existing = list.find(item => (sourceMid && item.sourceMid === sourceMid) || item.text.toLocaleLowerCase() === text.toLocaleLowerCase())
  if (existing) {
    existing.text = text
    existing.sourceMid = cleanText(sourceMid) || existing.sourceMid
    existing.updatedAt = Date.now()
    existing.pinned = true
    return existing
  }
  if (list.length >= MAX_ITEMS) throw new Error(tUtilsChatCompanion('longTermMemoryFull'))
  const now = Date.now()
  const item: ChatMemoryItem = {
    id: memoryId(), character, text, sourceMid: cleanText(sourceMid), createdAt: now, updatedAt: now, pinned: true,
  }
  list.unshift(item)
  return item
}

export function editChatFact(state: ChatMemoryState, character: ChatMemoryCharacter, id: string, textValue: string, topic = ''): boolean {
  const item = state.byCharacter[character]?.find(memory => memory.id === id)
  const text = cleanText(textValue)
  if (!item || !text) return false
  item.text = text
  item.topic = cleanText(topic).slice(0, 40) || undefined
  item.updatedAt = Date.now()
  return true
}

export function removeChatFact(state: ChatMemoryState, character: ChatMemoryCharacter, id: string): boolean {
  const list = state.byCharacter[character]
  if (!list) return false
  const index = list.findIndex(item => item.id === id)
  if (index < 0) return false
  list.splice(index, 1)
  return true
}

const recallConcepts = [
  // i18n-ignore: NLP memory recall synonym table, not UI
  ['生日', '生辰', 'birthday', '出生日期'],
  // i18n-ignore: NLP memory recall synonym table, not UI
  ['喜欢吃', '最爱吃', '爱喝', '爱好', '偏好', 'favorite', 'favourite', 'hobby'],
  // i18n-ignore: NLP memory recall synonym table, not UI
  ['讨厌', '不喜欢', '厌恶', 'dislike', 'hate'],
  // i18n-ignore: NLP memory recall synonym table, not UI
  ['工作', '职业', '上班', 'job', 'career'],
  // i18n-ignore: NLP memory recall synonym table, not UI
  ['住址', '居住', '住在', '家乡', 'address', 'hometown'],
  // i18n-ignore: NLP memory recall synonym table, not UI
  ['过敏', '忌口', '不能吃', 'allergy', 'allergic'],
  // i18n-ignore: NLP memory recall synonym table, not UI
  ['称呼', '名字', '姓名', '叫我', 'name', 'nickname'],
  // i18n-ignore: NLP memory recall synonym table, not UI
  ['约定', '承诺', '答应', '说好', 'promise'],
] as const
const recallStopWords = new Set([
  // i18n-ignore: NLP memory recall stopword table, not UI
  '什么', '怎么', '知道', '记得', '可以', '这个', '那个', '我们', '你们', '的是', '我的', '你的',
  // i18n-ignore: NLP memory recall stopword table, not UI
  '今天', '明天', '昨天', '现在', '刚才', '一下', '一点', '有点', '还是', '就是', '感觉', '觉得',
  // i18n-ignore: NLP memory recall stopword table, not UI
  '其实', '真的', '已经', '如果', '因为', '所以', '不是', '没有', '不要', '一直', '一起', '这里',
  // i18n-ignore: NLP memory recall stopword table, not UI
  '那里', '这样', '那样', '时候', '事情', '然后', '但是', '不过', '或者', '而且', '虽然', '应该',
  // i18n-ignore: NLP memory recall stopword table, not UI
  '可能', '好像', '哈哈', '嗯嗯', '好的', '行吧', '没事', '算了', 'the', 'and', 'you', 'what', 'that',
])
const recallSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })

function recallTerms(value: string): Set<string> {
  const text = value.normalize('NFKC').toLocaleLowerCase().slice(0, 1200)
  const result = new Set<string>()
  for (const segment of recallSegmenter.segment(text)) {
    if (segment.isWordLike && segment.segment.length > 1 && !recallStopWords.has(segment.segment)) result.add(segment.segment)
  }
  for (const sequence of text.match(/[\u3400-\u9fff]+/g) || []) {
    for (let index = 0; index < sequence.length - 1; index++) {
      const term = sequence.slice(index, index + 2)
      if (!recallStopWords.has(term)) result.add(term)
    }
  }
  recallConcepts.forEach((words, index) => { if (words.some(word => text.includes(word))) result.add(`concept:${index}`) })
  return result
}

interface RecalledChatFact { item: ChatMemoryItem; matched: string[]; score: number }

function rankChatFacts(state: ChatMemoryState, character: string, query: string): RecalledChatFact[] {
  const normalizedQuery = query.normalize('NFKC').toLocaleLowerCase().trim()
  if (!normalizedQuery) return []
  const queryTerms = recallTerms(normalizedQuery)
  if (!queryTerms.size) return []
  const latest = new Map<string, ChatMemoryItem>()
  for (const item of state.byCharacter[character] || []) {
    const key = item.topic?.normalize('NFKC').trim().toLocaleLowerCase() || item.id
    const previous = latest.get(key)
    if (!previous || item.updatedAt > previous.updatedAt || item.updatedAt === previous.updatedAt && item.id > previous.id) latest.set(key, item)
  }
  const candidates = [...latest.values()].map(item => ({
    item,
    topic: item.topic?.normalize('NFKC').trim().toLocaleLowerCase() || '',
    terms: recallTerms(`${item.topic || ''} ${item.text}`),
  }))
  const frequency = new Map<string, number>()
  candidates.forEach(candidate => candidate.terms.forEach(term => frequency.set(term, (frequency.get(term) || 0) + 1)))
  return candidates.map(candidate => {
    const matched = [...queryTerms].filter(term => candidate.terms.has(term))
    const lexicalHits = matched.filter(term => !term.startsWith('concept:'))
    const topicHit = Boolean(candidate.topic && candidate.topic.length >= 2 && normalizedQuery.includes(candidate.topic))
    const rawScore = matched.reduce((sum, term) => {
      const weight = term.startsWith('concept:') ? 0.85 : 1
      return sum + weight * Math.log(1 + candidates.length / (frequency.get(term) || 1))
    }, 0) / Math.sqrt(Math.max(1, candidate.terms.size))
    const score = rawScore + (topicHit ? 0.6 : 0)
    return { item: candidate.item, matched, score, lexicalHits: lexicalHits.length, topicHit }
  }).filter(candidate => candidate.topicHit
    || (candidate.matched.length >= 2 && candidate.score >= 0.28)
    || (candidate.lexicalHits >= 1 && candidate.score >= 0.42))
    .map(({ item, matched, score }) => ({ item, matched, score }))
    .sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt || a.item.id.localeCompare(b.item.id))
}

export function selectChatFacts(state: ChatMemoryState, character: string, query: string, limit = 4, budget = 1000): RecalledChatFact[] {
  const out: RecalledChatFact[] = []
  let used = 0
  for (const candidate of rankChatFacts(state, character, query)) {
    const { item } = candidate
    if (out.length >= Math.max(0, limit)) break
    const text = item.topic ? `【${item.topic}】${item.text}` : item.text
    if (used + text.length > budget) continue
    out.push(candidate)
    used += text.length
  }
  return out
}

export function recallChatFacts(state: ChatMemoryState, character: string, query: string, limit = 4, budget = 1000): string[] {
  return selectChatFacts(state, character, query, limit, budget).map(({ item }) => item.topic ? `【${item.topic}】${item.text}` : item.text)
}
