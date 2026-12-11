import {
  CHAT_HISTORY_STORAGE_VERSION, CHAT_LOREBOOKS_KEY, CHAT_PREFERENCES_KEY, CHAT_RP_SETTINGS_KEY,
  CHAT_SCENE_STATE_KEY, CHAT_STORY_SUMMARY_KEY, assertChatVersion,
} from '../../utils/storageKeys.ts'

const HISTORY = 'aics_chat_v1', THEME = 'aics_theme'
const KEYS = [HISTORY, CHAT_STORY_SUMMARY_KEY, CHAT_LOREBOOKS_KEY, CHAT_RP_SETTINGS_KEY, CHAT_SCENE_STATE_KEY,
  CHAT_PREFERENCES_KEY, THEME, 'atelier-desktop-appearance-v1'] as const
type LegacyKey = typeof KEYS[number]
const secretName = /^(?:apikey|authorization|password|secret|accesstoken|refreshtoken|token|cookie)$/i
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

function stripCredentials(_key: string, value: unknown): unknown {
  return secretName.test(_key.replace(/[-_]/g, '')) ? undefined : value
}

function serialize(key: LegacyKey, raw: string): string {
  if (key === THEME) return raw
  const value: unknown = JSON.parse(raw)
  if (!object(value)) throw new Error('旧资料格式无效')
  if (key === HISTORY) {
    assertChatVersion(value, CHAT_HISTORY_STORAGE_VERSION)
    // Old web snapshots allowed id-only or unnumbered messages. Preserve the
    // full history, including archived-overflow candidates, instead of trimming.
    const repair = (messages: unknown) => {
      if (!Array.isArray(messages)) return
      const seen = new Set<string>()
      for (const message of messages) {
        if (!object(message)) throw new Error('旧聊天消息格式无效')
        const original = typeof message.mid === 'string' && message.mid || typeof message.id === 'string' && message.id
        const id = original && !seen.has(original) ? original : 'legacy-' + crypto.randomUUID()
        message.mid = id
        seen.add(id)
      }
    }
    const histories = object(value.histories) ? value.histories : {}
    for (const list of Object.values(histories)) repair(list)
    if (object(value.conversations)) for (const conversation of Object.values(value.conversations)) {
      if (!object(conversation) || !Array.isArray(conversation.branches)) continue
      for (const branch of conversation.branches) if (object(branch)) repair(branch.messages)
    }
  }
  return JSON.stringify(value, stripCredentials)
}

/** Best-effort, absent-only import. A failed or interrupted copy never changes
 * browser data. The SQLite marker survives concurrent startup and lost replies. */
export async function bootstrapLegacyProfile(
  source: Pick<Storage, 'getItem'>,
  request: <T>(command: Record<string, unknown>) => Promise<T>,
  check: () => void,
): Promise<readonly LegacyKey[]> {
  check()
  const present = KEYS.map(key => [key, source.getItem(key)] as const).filter(pair => pair[1] !== null)
  if (!present.length) return []
  const missing = await request<unknown>({ kind: 'profile.readLegacy' })
  check()
  if (!Array.isArray(missing) || missing.some(key => !KEYS.includes(key as LegacyKey))) throw new Error('旧资料迁移回执无效')
  const failed: LegacyKey[] = []
  for (const [key, raw] of present) {
    if (!missing.includes(key) || raw === null) continue
    check()
    try {
      const value = serialize(key, raw)
      check()
      const response = await request<{ imported: boolean }>({ kind: 'profile.importLegacy', operationId: crypto.randomUUID(), key, value })
      if (typeof response?.imported !== 'boolean') throw new Error('旧资料迁移回执无效')
    } catch { failed.push(key) }
    check()
  }
  return failed
}
