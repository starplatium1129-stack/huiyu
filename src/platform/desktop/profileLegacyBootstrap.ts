import {
  CHAT_HISTORY_STORAGE_VERSION, CHAT_LOREBOOKS_KEY, CHAT_PREFERENCES_KEY, CHAT_RP_SETTINGS_KEY,
  CHAT_SCENE_STATE_KEY, CHAT_STORY_SUMMARY_KEY, CHAT_ROOM_BG_KEY, CHAT_STRATA_PROFILE_KEY, NATIVE_RUNNER_MODE_KEY,
  PROFILE_SELECTION_KEYS, DRAWING_ATMOSPHERE_BOOSTS_KEY, DRAWING_STYLE_ERA_KEY, STARTER_MODEL_KEY, INTERROGATE_ASSIST_KEY, assertChatVersion,
} from '../../utils/storageKeys.ts'

const HISTORY = 'aics_chat_v1', THEME = 'aics_theme'
import { tPlatformRuntime } from '../../i18n/platformRuntime.ts'
const BASE_KEYS = [HISTORY, CHAT_STORY_SUMMARY_KEY, CHAT_LOREBOOKS_KEY, CHAT_RP_SETTINGS_KEY, CHAT_SCENE_STATE_KEY,
  CHAT_PREFERENCES_KEY, CHAT_ROOM_BG_KEY, THEME, 'atelier-desktop-appearance-v1'] as const
const KEYS = [...BASE_KEYS, ...PROFILE_SELECTION_KEYS] as const
type LegacyKey = typeof KEYS[number]
const secretName = /^(?:apikey|authorization|password|secret|accesstoken|refreshtoken|token|cookie)$/i
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

function stripCredentials(_key: string, value: unknown): unknown {
  return secretName.test(_key.replace(/[-_]/g, '')) ? undefined : value
}

function serialize(key: LegacyKey, raw: string): string {
  // These records are selection IDs, never arbitrary text or credentials.
  let valid: boolean | undefined
  switch (key) {
    case THEME: valid = ['light', 'dark', 'system'].includes(raw); break
    case NATIVE_RUNNER_MODE_KEY: valid = raw === 'sdcpp' || raw === 'python'; break
    case INTERROGATE_ASSIST_KEY: valid = raw === '1' || raw === '0'; break
    case CHAT_STRATA_PROFILE_KEY: valid = /^[a-z][a-z0-9_-]{0,63}$/.test(raw); break
    case STARTER_MODEL_KEY: valid = /^anima-[a-z0-9][a-z0-9._-]{0,95}$/.test(raw); break
    case DRAWING_STYLE_ERA_KEY: valid = ['modern', '2010s', '2000s', '1990s'].includes(raw); break
    case DRAWING_ATMOSPHERE_BOOSTS_KEY: {
      const ids: unknown = JSON.parse(raw)
      valid = Array.isArray(ids) && ids.length <= 2 && ids.every(id => id === 'blurred_bg' || id === 'photo_bg')
      break
    }
  }
  if (valid === false) throw new Error(tPlatformRuntime('legOptInvalid'))
  if (valid) return raw
  const value: unknown = JSON.parse(raw)
  if (!object(value)) throw new Error(tPlatformRuntime('legProfileInvalid'))
  if (key === HISTORY) {
    assertChatVersion(value, CHAT_HISTORY_STORAGE_VERSION)
    // Old web snapshots allowed id-only or unnumbered messages. Preserve the
    // full history, including archived-overflow candidates, instead of trimming.
    const repair = (messages: unknown) => {
      if (!Array.isArray(messages)) return
      const seen = new Set<string>()
      for (const message of messages) {
        if (!object(message)) throw new Error(tPlatformRuntime('legMsgInvalid'))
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
  const reply = await request<unknown>({ kind: 'profile.readLegacy', scope: 'preferences-v1' })
  check()
  // An older sidecar returns its original key array. A newer sidecar can add
  // fields; intersect with our own allowlist, never copy a server-supplied key.
  const extended = object(reply) && reply.version === 2
  const missing = extended ? reply.missing : reply
  if (!Array.isArray(missing) || missing.some(key => typeof key !== 'string')) throw new Error(tPlatformRuntime('legReceiptInvalid'))
  const failed: LegacyKey[] = []
  for (const [key, raw] of present) {
    if (!extended && (PROFILE_SELECTION_KEYS as readonly string[]).includes(key)) { failed.push(key); continue }
    if (!missing.includes(key) || raw === null) continue
    check()
    try {
      const value = serialize(key, raw)
      check()
      const response = await request<{ imported: boolean }>({ kind: 'profile.importLegacy', operationId: crypto.randomUUID(), key, value })
      if (typeof response?.imported !== 'boolean') throw new Error(tPlatformRuntime('legReceiptInvalid'))
    } catch { failed.push(key) }
    check()
  }
  return failed
}
