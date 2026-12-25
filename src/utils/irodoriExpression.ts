import type { ChatEmotion } from './emotionRuntime'

/**
 * Shared allowlist for Irodori-TTS inline paralinguistic cues.
 * Mirrors `runtime-rs/crates/huiyu-chat/src/chat/stream/irodori_cues.rs` so
 * speculative first-sentence cache keys stay aligned between frontend and Rust.
 */
// i18n-ignore: Irodori TTS paralinguistic cue protocol tokens
const TEARFUL_CUES = ['哭', '哭腔', '泣', '泣き', '泣き声', '泣きそう', '涙声', 'ぐすっ', 'うるうる'] as const
// i18n-ignore: Irodori TTS paralinguistic cue protocol tokens
const ANGRY_CUES = ['怒', '怒り', '生气', 'イライラ', 'ぷんすか'] as const
// i18n-ignore: Irodori TTS paralinguistic cue protocol tokens
const JEALOUS_CUES = ['吃醋', '拗ね', 'むすっ', 'ムスッ', '妬き', 'やきもち', '嫉妬', 'ふてくされ'] as const
// i18n-ignore: Irodori TTS paralinguistic cue protocol tokens
const SHY_CUES = ['害羞', '照れ', '恥ずかしい', 'もじもじ'] as const
// i18n-ignore: Irodori TTS paralinguistic cue protocol tokens
const HAPPY_CUES = ['笑', 'くすっ', 'ふふ', 'えへへ', '笑い'] as const
// i18n-ignore: Irodori TTS paralinguistic cue protocol tokens
const SAD_CUES = ['ため息', '嘆息', '叹气'] as const
// i18n-ignore: Irodori TTS paralinguistic cue protocol tokens
const GENTLE_CUES = ['小声', 'ささやき', '囁き', 'ひそひそ', 'ほっ'] as const

const ALLOWED_PAREN_CUES: ReadonlySet<string> = new Set([
  ...TEARFUL_CUES,
  ...ANGRY_CUES,
  ...JEALOUS_CUES,
  ...SHY_CUES,
  ...HAPPY_CUES,
  ...SAD_CUES,
  ...GENTLE_CUES,
])

const KAOMOJI_SYMBOL_RE = /[＞＜><^＾_＿ω;；▽〃・´｀*＊°゜Дﾟ∀∇≧≦˘ς∩∪･｡～~=/／＼♥♡☆★♪♫]/
const CJK_OR_KANA_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/
const MULTI_ASCII_LETTERS_RE = /[A-Za-z]{2,}/

export function isAllowedIrodoriParenContent(inner: string): boolean {
  const trimmed = inner.trim()
  if (!trimmed || trimmed.length > 14) return false
  if (ALLOWED_PAREN_CUES.has(trimmed)) return true
  if (CJK_OR_KANA_RE.test(trimmed) || MULTI_ASCII_LETTERS_RE.test(trimmed)) return false
  return KAOMOJI_SYMBOL_RE.test(trimmed)
}

function hasAnyParenCue(text: string, cues: readonly string[]): boolean {
  return cues.some(cue => text.includes(`（${cue}）`) || text.includes(`(${cue})`))
}

const LAUGH_WW_RE = /(?:^|[^A-Za-z0-9])w{2,}(?:$|[^A-Za-z0-9])/

export function inferIrodoriCueEmotion(text: string): ChatEmotion | null {
  if (
    hasAnyParenCue(text, TEARFUL_CUES)
    || /[(（](?:;_;|；_；|T_T|[^()（）]{0,6}[;；]ω[;；][^()（）]{0,6})[)）]/.test(text)
  ) {
    return 'tearful'
  }
  if (hasAnyParenCue(text, ANGRY_CUES)) return 'angry'
  if (hasAnyParenCue(text, JEALOUS_CUES)) return 'jealous'
  if (
    hasAnyParenCue(text, SHY_CUES)
    || text.includes('///')
    || /(?:（＞＜）|\(><\)|\(>_<\)|（>_<）)/.test(text)
  ) {
    return 'shy'
  }
  if (hasAnyParenCue(text, HAPPY_CUES) || /[♪♫☆]/.test(text) || LAUGH_WW_RE.test(text)) {
    return 'happy'
  }
  if (hasAnyParenCue(text, SAD_CUES)) return 'sad'
  if (hasAnyParenCue(text, GENTLE_CUES) || /[♡♥]/.test(text)) return 'gentle'
  return null
}
