import type { ChatState } from '@/types/chatState'
import { tStorageChat } from '@/i18n/storageChat'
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
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error(tStorageChat('chatHistoryInvalid'))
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
      const commit = { value: null as unknown }
      const receipt = writeProfileChatHistory(value, characters, commit)
      function committedMessages(character: string, branch: string) {
        if (receipt.state !== 'confirmed') return
        const state = decode(commit.value) as ChatState | null
        const room = state?.conversations?.[character]
        return room?.activeId === branch ? state?.histories?.[character]
          : room?.branches.find(item => item.id === branch)?.messages
      }
      return { token: token(), receipt, committedMessages }
    },
    subscribe(listener: () => void) { return subscribeProfileKey(key, listener) },
  }
}

export type ChatHistoryWrite = ReturnType<ReturnType<typeof createChatHistorySource>['write']>
