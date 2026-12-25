import type { ChatEmotion } from './emotionRuntime'
import { stripChatMarkupForSpeech } from './chatMessageFormat'
import { inferIrodoriCueEmotion, isAllowedIrodoriParenContent } from './irodoriExpression'
import { createStreamLineReader } from './streamLines'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

/**
 * 情绪标签协议解析（纯 TS，无 DOM）。
 *
 * 协议：回复文本中的行内标签 `[mood=happy]` / `[mood:happy]`（大小写不敏感）
 * 显式声明情绪，替代"从文本猜情绪"的启发式。
 *
 * 降级安全：
 * - 无标签 → emotion=null，cleanText 与原文一致；
 * - 非法情绪值 → 标签仍从展示文本剥离，情绪不生效；
 * - 悬挂标签（`[mood=` 已出现但未闭合）→ 剥离到文本末尾，情绪不生效，
 *   避免流式增量过程中协议残留闪现到界面；
 * - 多标签 → 取最后一个合法值（流式末尾的声明最准）。
 */

/** 协议接受的合法情绪（与 emotionRuntime 的 ChatEmotion 一致）。 */
const MOOD_TAG_EMOTIONS: readonly ChatEmotion[] = [
  'neutral',
  'shy',
  'happy',
  'sad',
  'serious',
  'gentle',
  'jealous',
  'tearful',
  'angry',
]

interface MoodTagExtract {
  /** 最后一个合法标签声明的情绪；无标签/非法值/悬挂时为 null */
  emotion: ChatEmotion | null
  /** 剥离全部标签（含非法与悬挂部分）后的展示文本 */
  cleanText: string
}

const TAG_START = /\[mood\s*[:=]/i
const TAG_PREFIX = /\[(?:m(?:o(?:o(?:d\s*)?)?)?)?$/i
const MAX_MOOD_LENGTH = Math.max(...MOOD_TAG_EMOTIONS.map(value => value.length))

/** 只重读可能继续组成标签的尾部；未形成起点的前缀仍立即显示。 */
export function createMoodTagStream() {
  let clean = ''
  let pending = ''
  let emotion: ChatEmotion | null = null
  let insideTag = false
  let value = ''
  let trailingSpace = false
  let invalidTag = false

  function acceptValue(chunk: string) {
    if (invalidTag) return
    const trimmed = chunk.trim()
    if (!trimmed) {
      if (value && chunk) trailingSpace = true
      return
    }
    if (trailingSpace || value.length + trimmed.length > MAX_MOOD_LENGTH
      || (value && chunk.trimStart().length !== chunk.length)) {
      invalidTag = true
      return
    }
    value += trimmed
    trailingSpace = chunk.trimEnd().length !== chunk.length
  }

  return {
    /** 下个片段无法改写的干净前缀，供启发式保留跨标签的关键词衔接。 */
    get committedLength() { return clean.length },
    push(delta: string): MoodTagExtract {
      const raw = pending + delta
      pending = ''
      let index = 0
      while (index < raw.length) {
        if (insideTag) {
          const close = raw.indexOf(']', index)
          // Once the tag is recognized, discard an invalid body as it arrives.
          // Do not hold or rescan it while waiting for the closing bracket.
          acceptValue(raw.slice(index, close < 0 ? raw.length : close))
          if (close < 0) break
          const candidate = value.toLowerCase()
          if (!invalidTag && (MOOD_TAG_EMOTIONS as readonly string[]).includes(candidate)) emotion = candidate as ChatEmotion
          insideTag = false
          index = close + 1
          continue
        }
        const match = TAG_START.exec(raw.slice(index))
        if (!match) {
          const tail = raw.slice(index)
          const prefix = TAG_PREFIX.exec(tail)
          clean += prefix ? tail.slice(0, prefix.index) : tail
          pending = prefix ? tail.slice(prefix.index) : ''
          return { emotion, cleanText: clean + pending }
        }
        const open = index + match.index
        clean += raw.slice(index, open)
        insideTag = true
        value = ''
        trailingSpace = false
        invalidTag = false
        index = open + match[0].length
      }
      return { emotion, cleanText: clean }
    },
  }
}

interface ChatStreamEvent {
  type: string
  model?: string
  matchedLore?: string[]
  content?: string
  speechFirst?: boolean
  /** 工具调用事件（type:'tool-call'）：index/id/name/arguments */
  index?: number
  id?: string
  name?: string
  arguments?: string
  drawing?: Record<string, unknown>
  /** Opaque Gemini tool signature; only replay within the current tool loop. */
  thoughtSignature?: string
}

interface RoleplaySpeech {
  text: string
  directions: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function parseChatStreamEvent(value: unknown): ChatStreamEvent | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null
  const matchedLore = Array.isArray(value.matchedLore)
    ? value.matchedLore.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).slice(0, 16)
    : undefined
  return {
    type: value.type,
    model: typeof value.model === 'string' ? value.model : undefined,
    matchedLore: matchedLore?.length ? matchedLore : undefined,
    content: typeof value.content === 'string' ? value.content : undefined,
    speechFirst: value.speechFirst === true || undefined,
    index: typeof value.index === 'number' ? value.index : undefined,
    id: typeof value.id === 'string' ? value.id : undefined,
    name: typeof value.name === 'string' ? value.name : undefined,
    arguments: typeof value.arguments === 'string' ? value.arguments : undefined,
    drawing: value.type === 'drawing' && isRecord(value.drawing) && !Array.isArray(value.drawing) ? value.drawing : undefined,
    thoughtSignature: typeof value.thoughtSignature === 'string' && value.thoughtSignature.length <= 65536 ? value.thoughtSignature : undefined,
  }
}

const EMOTION_NEGATION = '(?:不|没|别|没有|并不|不会|不用|不必|无需|不要|从不|毫不)(?:太|再|那么|这么|有点|有些|觉得|感到|是|算){0,2}' // i18n-ignore: Chinese emotion negation regex
const NEGATED_SHY = new RegExp(`${EMOTION_NEGATION}(?:害羞|羞涩|羞怯|羞赧|脸红|红着脸|红了脸|羞红|面红耳赤)`, 'g')
const NEGATED_HAPPY = new RegExp(`${EMOTION_NEGATION}(?:开心|高兴|快乐|兴奋|雀跃|大笑|笑起来|笑出声|笑我|笑)`, 'g')
const NEGATED_SAD = new RegExp(`${EMOTION_NEGATION}(?:难过|伤心|寂寞|失落|委屈|哭|哭腔|哽咽|对不起|抱歉)`, 'g')
const NEGATED_SERIOUS = new RegExp(`${EMOTION_NEGATION}(?:认真|严肃|紧张|危险|警惕)`, 'g')
const NEGATED_ANGRY = new RegExp(`${EMOTION_NEGATION}(?:生气|发火|气死|愤怒|讨厌|怪你)`, 'g')
const NEGATED_JEALOUS = new RegExp(`${EMOTION_NEGATION}(?:吃醋|嫉妒|介意|赌气|酸)`, 'g')

export function inferEmotion(text: string, character = ''): string {
  // Strip negated cues and keep single-word triggers conservative so ordinary
  // clauses do not abruptly switch to an extreme reference clip mid-reply.
  const cueEmotion = inferIrodoriCueEmotion(text)
  if (cueEmotion === 'tearful' || cueEmotion === 'angry' || cueEmotion === 'jealous') return cueEmotion
  const sadText = text.replace(NEGATED_SAD, '')
  if (/哭腔|哽咽|抽泣|泣きそう|涙声|眼泪汪汪|快哭了|别丢下我/.test(sadText)) return 'tearful'
  const angryText = text.replace(NEGATED_ANGRY, '')
  if (/生气|发火|气死了|太过分|愤怒|怒り|ぷんすか|住手啊|烦死了/.test(angryText)) return 'angry'
  const jealousText = text.replace(NEGATED_JEALOUS, '')
  if (/吃醋|嫉妒|赌气|不理你|别的女生|别看别人|酸溜溜|むすっ|拗ね|やきもち/.test(jealousText)) return 'jealous'
  const shyText = text.replace(NEGATED_SHY, '')
  if (/害羞|羞涩|羞怯|羞赧|脸红|红着脸|红了脸|羞红|面红耳赤/.test(shyText) || cueEmotion === 'shy') return 'shy'
  const happyText = text.replace(NEGATED_HAPPY, '')
  if (/开心|高兴|太好了|哈哈|嘻嘻|大笑|笑起来|笑出声|欢呼|挥手|雀跃/.test(happyText) || cueEmotion === 'happy') return 'happy'
  if (/难过|伤心|寂寞|失落|委屈|眼泪|哭了|叹气|对不起|很抱歉|真抱歉|实在抱歉/.test(sadText)) return 'sad'
  const seriousText = text.replace(NEGATED_SERIOUS, '')
  if (/认真|严肃|必须|危险|别逞强|皱眉|警惕|住手|绝对不行/.test(seriousText)) return 'serious'
  if (/温柔|谢谢|陪着|安心|辛苦|休息|没关系|微笑|轻轻|安抚|小心点|路上小心|注意身体|放心|抱抱/.test(text)) return 'gentle'
  if (character === 'natsume' && /真是的|算了|我在|放心/.test(text)) return 'gentle'
  if (cueEmotion) return cueEmotion
  return 'neutral'
}

/**
 * Roleplay models often prefix dialogue with directions such as
 * `（稍微有点慌乱）`. Keep those directions in the text transcript, but never
 * submit them to translation or TTS unless `preserveIrodoriCues` is enabled for
 * Irodori-TTS's allowlisted paralinguistic cues and kaomoji.
 */
export function extractSpokenDialogue(
  value: unknown,
  options?: { preserveIrodoriCues?: boolean },
): RoleplaySpeech {
  const directions: string[] = []
  const cleaned = stripChatMarkupForSpeech(String(value || ''))
  const preserveIrodoriCues = options?.preserveIrodoriCues === true
  const text = cleaned.replace(
    /（([^（）]{1,240})）|\(([^()]{1,240})\)|【([^【】\n]{1,120})】|\[([^\[\]\n]{1,120})\]|(?:\*|＊)([^*＊\n]{1,200})(?:\*|＊)/g,
    (all, roundCn, round, squareCn, square, stars) => {
      const direction = String(roundCn || round || squareCn || square || stars || '')
        .replace(/\s+/g, ' ')
        .trim()
      if (direction) directions.push(direction)
      const parenInner = roundCn ?? round
      if (preserveIrodoriCues && typeof parenInner === 'string' && isAllowedIrodoriParenContent(parenInner)) {
        return all
      }
      return ' '
    },
  ).replace(/\s+/g, ' ').trim()
  return { text, directions }
}

const SPEECH_BLOCK_STARTS = ['```', '~~~', '<status', '<think', '<thought', '<details']

// Hide the same block types as the whole-message formatter, before the
// sentence splitter can send half of a block to translation or speech.
class SpeechBlockFilter {
  private pending = ''
  private fence = ''
  private tags: string[] = []
  private openingTag = false
  private readonly openings = /```|~~~|<(status|think|thought|details)(?=\W)/gi
  private readonly insideTag = /<(status|think|thought|details)(?=\W)|<\/(status|think|thought|details)>/gi

  reset() {
    this.pending = ''
    this.fence = ''
    this.tags.length = 0
    this.openingTag = false
  }

  push(fragment: string, flush: boolean): string {
    const text = this.pending + fragment
    this.pending = ''
    let at = 0
    const visible: string[] = []
    while (at < text.length) {
      if (this.fence) {
        const end = text.indexOf(this.fence, at)
        if (end < 0) {
          this.pending = text.slice(Math.max(at, text.length - 2))
          break
        }
        at = end + this.fence.length
        this.fence = ''
      } else if (this.openingTag) {
        const end = text.indexOf('>', at)
        if (end < 0) break // Opening attributes are not dialogue either.
        this.openingTag = false
        at = end + 1
      } else if (this.tags.length) {
        this.insideTag.lastIndex = at
        const match = this.insideTag.exec(text)
        if (!match) {
          this.pending = text.slice(Math.max(at, text.length - 9)) // Prefix of </details>.
          break
        }
        if (match[1]) {
          this.tags.push(match[1].toLowerCase())
          this.openingTag = true
        } else if (match[2]?.toLowerCase() === this.tags.at(-1)) {
          this.tags.pop()
        }
        at = this.insideTag.lastIndex
      } else {
        this.openings.lastIndex = at
        const match = this.openings.exec(text)
        if (!match) {
          let end = text.length
          if (!flush) {
            // Only a possible delimiter prefix needs to wait for another token.
            for (let i = Math.max(at, end - 8); i < end; i++) {
              const suffix = text.slice(i).toLowerCase()
              if (SPEECH_BLOCK_STARTS.some(marker => marker.startsWith(suffix))) {
                this.pending = text.slice(i)
                end = i
                break
              }
            }
          }
          visible.push(text.slice(at, end))
          break
        }
        visible.push(text.slice(at, match.index), ' ')
        if (match[1]) {
          this.tags.push(match[1].toLowerCase())
          this.openingTag = true
        } else {
          this.fence = match[0]
        }
        at = this.openings.lastIndex
      }
    }
    if (flush) this.reset()
    return visible.join('')
  }
}

export class SentenceBuffer {
  minimumLength: number
  maximumLength: number
  immediateFirst: boolean
  firstThreshold: number
  buffer = ''
  short = ''
  emitted = 0
  private paragraph = false
  private readonly blocks = new SpeechBlockFilter()

  constructor(options: { minimumLength?: number; maximumLength?: number; immediateFirst?: boolean; firstThreshold?: number } = {}) {
    this.minimumLength = options.minimumLength ?? 4
    this.maximumLength = options.maximumLength ?? 100
    this.immediateFirst = Boolean(options.immediateFirst)
    // 首句单独阈值：对话开场白通常短，等满 minimumLength 才放行会拖慢
    // 第一句语音；达到 firstThreshold 的首句立即合成（默认等同 minimumLength，
    // 不传即保持原行为）。
    this.firstThreshold = options.firstThreshold ?? options.minimumLength ?? 4
  }

  reset() { this.buffer = ''; this.short = ''; this.emitted = 0; this.paragraph = false; this.blocks.reset() }

  push(fragment: string, flush = false, irodori?: 'collect' | 'prefetch' | 'emotion'): string[] {
    this.buffer += this.blocks.push(String(fragment || ''), flush)
    const maximumLength = Math.max(1, Math.trunc(this.maximumLength) || 1)
    const output: string[] = []
    const emit = (text: string) => {
      if (irodori && !/[\p{L}\p{N}]/u.test(text)) return
      output.push((this.paragraph ? '\n' : '') + text.trim())
      this.paragraph = false
      this.emitted++
    }
    const accept = (part: string) => {
      // Repeated punctuation can arrive in a later token, after we already
      // dispatched the sentence. Do not attach it to the next utterance.
      if (irodori && this.emitted && !this.short && /^[。！？!?…♡♥♪♫☆★～〜/]+$/u.test(part.trim())) return
      if (!part.trim()) {
        if (this.short && part) this.short = this.short.trimEnd() + ' '
        return
      }
      if (this.short && (this.short + part).trim().length > maximumLength) {
        emit(this.short); this.short = ''
      }
      const text = this.short + part
      const length = text.trim().length
      const first = this.emitted === 0
      const allowShort = first && (this.immediateFirst || length >= this.firstThreshold)
      if (!allowShort && length < (irodori ? this.firstThreshold : this.minimumLength)) this.short = text
      else { emit(text); this.short = '' }
    }

    let start = 0
    while (start < this.buffer.length) {
      // Decide from the same prefix whether the gateway sent a full answer or
      // token-sized deltas. Prefer a nearby comma/space over cutting mid-word.
      // Keep the opening sentence aligned with speculative TTS. Once it is
      // playing, let Irodori read a paragraph with its original punctuation.
      const collect = irodori && this.emitted > 0
      const cap = collect ? 96 : maximumLength
      const limit = Math.min(start + cap, this.buffer.length)
      let hard = 0, soft = 0, sentenceEnd = 0
      // Do not split mid-direction when an action parenthesis contains internal punctuation.
      let parenDepth = 0
      for (let i = start; i < limit; i++) {
        const ch = this.buffer[i]
        if (ch === '（' || ch === '(') { parenDepth++; continue }
        if ((ch === '）' || ch === ')') && parenDepth > 0) { parenDepth--; continue }
        if (parenDepth > 0) continue
        if (/[。！？!?；;\n]/.test(ch)) {
          let nextEnd = i + 1
          if (ch !== '\n') {
            while (nextEnd < limit && /[。！？!?…♪♫♡♥☆★～〜/wW]/.test(this.buffer[nextEnd])) {
              nextEnd++
            }
          }
          if (!collect || ch === '\n') { hard = nextEnd; break }
          sentenceEnd = nextEnd
          i = nextEnd - 1
          continue
        }
        if (i - start + 1 >= cap * 0.75 && /[，、,\s]/.test(ch)) soft = i + 1
      }
      if (!hard && limit - start < cap) {
        if (!collect || irodori !== 'prefetch' || !sentenceEnd) break
        hard = sentenceEnd
      }
      let end = hard || sentenceEnd || soft || limit
      // A UTF-16 boundary can fall between a Unicode character's surrogates.
      const last = this.buffer.charCodeAt(end - 1)
      if (last >= 0xd800 && last <= 0xdbff) {
        if (end > start + 1) end--
        else {
          if (end === this.buffer.length && !flush) break
          const next = this.buffer.charCodeAt(end)
          if (next >= 0xdc00 && next <= 0xdfff) end++
        }
      }
      accept(this.buffer.slice(start, end))
      if (irodori && this.buffer[end - 1] === '\n') {
        if (this.short) { emit(this.short); this.short = '' }
        this.paragraph = true
      }
      start = end
    }
    this.buffer = this.buffer.slice(start)
    if (flush || irodori === 'emotion') {
      accept(this.buffer); this.buffer = ''
      if (this.short) { emit(this.short); this.short = '' }
    }
    return output
  }
}

async function errorFromResponse(response: Response, fallback: string): Promise<Error> {
  const text = await response.text()
  try {
    const parsed: unknown = JSON.parse(text)
    const data = isRecord(parsed) ? parsed : {}
    const message = typeof data.error === 'string' && data.error ? data.error : fallback
    const detail = typeof data.detail === 'string' ? data.detail : ''
    const code = typeof data.code === 'string' ? data.code : ''
    const error = Object.assign(new Error(message), { detail, ...(code ? { code } : {}),
      ...(isRecord(data.upstream) ? { upstream: data.upstream } : {}),
    })
    return error
  } catch {
    return new Error(text.trim() || fallback)
  }
}

export async function parseNdjsonResponse(response: Response, onEvent: (event: ChatStreamEvent) => Promise<void> | void): Promise<void> {
  if (!response.ok) throw await errorFromResponse(response, tUtilsDrawing('streamChatFailed'))
  if (!response.body || typeof response.body.getReader !== 'function') throw new Error(tUtilsDrawing('streamNotSupported'))
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const lines = createStreamLineReader()
  // 2026-08-16 审计：流必须收到终止事件（done/error）才算正常结束——服务端进程
  // 崩溃/连接被掐时 reader 会以 done 结束但没有任何终止事件，此前会静默截断
  // 对话（用户看到回复说了一半）。缺终止事件一律按「意外中断」抛错。
  let sawTerminal = false
  const consume = async (line: string) => {
    if (!line.trim()) return
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { throw new Error(tUtilsDrawing('streamInvalidData')) }
    if (isRecord(parsed) && parsed.type === 'error') {
      const code = typeof parsed.code === 'string' ? parsed.code : ''
      const message = typeof parsed.error === 'string' && parsed.error ? parsed.error : tUtilsDrawing('streamInterrupted')
      throw Object.assign(new Error(message), code ? { code } : {},
        isRecord(parsed.upstream) ? { upstream: parsed.upstream } : {})
    }
    const event = parseChatStreamEvent(parsed)
    if (!event) throw new Error(tUtilsDrawing('streamInvalidEvent'))
    if (event.type === 'done') sawTerminal = true
    await onEvent(event)
  }
  try {
    while (!sawTerminal) {
      const result = await reader.read()
      const chunk = decoder.decode(result.value || new Uint8Array(), { stream: !result.done })
      for (const line of lines.read(chunk)) {
        await consume(line)
        if (sawTerminal) break
      }
      if (result.done) break
    }
    if (!sawTerminal) await consume(lines.takeTail(decoder.decode()))
    if (!sawTerminal) throw new Error(tUtilsDrawing('streamUnexpectedEnd'))
  } finally {
    // 完成事件或消费失败后立即释放连接，不等待服务端继续关闭流。
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export { isAbortError } from './abortError'

export function streamErrorCode(error: unknown): string {
  return isRecord(error) && typeof error.code === 'string' ? error.code : ''
}

export function streamErrorMessage(error: unknown, fallback: string): string {
  if (!isRecord(error)) return error instanceof Error && error.message ? error.message : fallback
  const message = typeof error.message === 'string' ? error.message : ''
  const detail = typeof error.detail === 'string' ? error.detail : ''
  return (detail ? `${message || fallback}：${detail}` : message) || fallback
}
