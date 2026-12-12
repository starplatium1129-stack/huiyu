import {
  profileRuntimeActive, readProfileJson, subscribeProfileKey, writeProfileChatHistory,
} from '../platform/web/profileStorage.ts'

/** Desktop reads a stable SQLite cache object; pure web retains its original
 * string snapshot and native cross-tab storage events. */
export function createChatHistorySource(key: string) {
  function token(): string | Record<string, unknown> | null {
    if (!profileRuntimeActive()) return localStorage.getItem(key)
    const value = readProfileJson(key)
    if (value === null) return null
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error('聊天记录格式无效，原件已保留。')
    return value as Record<string, unknown>
  }
  function decode(marker: unknown): unknown {
    return typeof marker === 'string' ? JSON.parse(marker) : marker
  }
  return {
    token,
    decode,
    read: () => decode(token()),
    write(value: string, characters?: readonly string[]) {
      writeProfileChatHistory(value, characters)
      return token()
    },
    subscribe(listener: () => void) { return subscribeProfileKey(key, listener) },
  }
}
