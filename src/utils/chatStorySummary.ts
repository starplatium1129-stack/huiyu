import { profileLocalStorage as localStorage, subscribeProfileKey, writeProfileLocal } from '@/platform/web/profileStorage'
import { runtimeFetch } from '@/platform/runtimeUrl'
import type { ChatMessage, ChatProvider } from '@/composables/chat/chatStorageState'
import { CHAT_STORY_SUMMARY_KEY } from './storageKeys'
import { tUtilsChatCompanion } from '../i18n/utilsChatCompanion.ts'

interface StorySummaryEntry {
  text: string
  summarizedThroughMid: string
  coverageVerified?: true
  needsReconcile?: true
  autoEnabled: boolean
  updatedAt: number
}

const DEFAULT_AUTO_SUMMARY = true

// Browser storage events only reach other documents. Notify this page too, without
// faking a global storage event or duplicating the desktop profile subscription.
const pageListeners = new Set<() => void>()
export function subscribeStorySummary(changed: () => void) {
  const stop = subscribeProfileKey(CHAT_STORY_SUMMARY_KEY, changed)
  pageListeners.add(changed)
  return () => { pageListeners.delete(changed); stop() }
}

interface StorySummaryStore {
  version: 1
  byKey: Record<string, StorySummaryEntry>
}

function keyOf(characterId: string, branchId: string): string {
  return `${characterId}::${branchId || 'main'}`
}

function loadStore(): StorySummaryStore {
  try {
    const raw = JSON.parse(localStorage.getItem(CHAT_STORY_SUMMARY_KEY) || 'null') as Record<string, unknown> | null
    if (!raw || typeof raw !== 'object' || !raw.byKey || typeof raw.byKey !== 'object' || Array.isArray(raw.byKey)) {
      return { version: 1, byKey: {} }
    }
    const byKey: Record<string, StorySummaryEntry> = {}
    for (const [key, val] of Object.entries(raw.byKey as Record<string, unknown>)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue
      const row = val as Record<string, unknown>
      byKey[key] = {
        text: typeof row.text === 'string' ? row.text.slice(0, 3000) : '',
        // Legacy editions stamped handwritten notes and truncated batches.
        summarizedThroughMid: row.coverageVerified === true && typeof row.summarizedThroughMid === 'string'
          ? row.summarizedThroughMid.slice(0, 160) : '',
        ...(row.coverageVerified === true ? { coverageVerified: true } : {}),
        ...(row.needsReconcile === true ? { needsReconcile: true } : {}),
        autoEnabled: row.autoEnabled === false ? false : true,
        updatedAt: Number.isFinite(Number(row.updatedAt)) ? Number(row.updatedAt) : 0,
      }
    }
    return { version: 1, byKey }
  } catch {
    return { version: 1, byKey: {} }
  }
}

export function getStorySummary(characterId: string, branchId: string): StorySummaryEntry {
  const store = loadStore()
  return store.byKey[keyOf(characterId, branchId)] || {
    text: '',
    summarizedThroughMid: '',
    autoEnabled: DEFAULT_AUTO_SUMMARY,
    updatedAt: 0,
  }
}

export function saveStorySummary(
  characterId: string,
  branchId: string,
  patch: Partial<StorySummaryEntry>,
): StorySummaryEntry {
  return queueStorySummary(characterId, branchId, patch).entry
}

/** Keep synchronous branch bookkeeping, but let the UI await this exact write, not an optimistic cache read. */
export function queueStorySummary(characterId: string, branchId: string, patch: Partial<StorySummaryEntry> | null) {
  patch ??= { text: '', summarizedThroughMid: '', updatedAt: 0 }
  const store = loadStore()
  const key = keyOf(characterId, branchId)
  const prev = store.byKey[key] || {
    text: '',
    summarizedThroughMid: '',
    autoEnabled: DEFAULT_AUTO_SUMMARY,
    updatedAt: 0,
  }
  const text = (patch.text !== undefined ? patch.text : prev.text).trim().slice(0, 3000)
  const covered = text && (patch.coverageVerified === true
    ? patch.summarizedThroughMid
    : patch.summarizedThroughMid === undefined && text === prev.text && 'coverageVerified' in prev && prev.coverageVerified
      ? prev.summarizedThroughMid : '')
  const needsReconcile = Boolean(
    text && (patch.needsReconcile !== undefined
      ? patch.needsReconcile
      : patch.coverageVerified === true || patch.text !== undefined
        ? false
        : prev.needsReconcile),
  )
  const next: StorySummaryEntry = {
    text,
    summarizedThroughMid: covered || '',
    ...(covered ? { coverageVerified: true } : {}),
    ...(needsReconcile ? { needsReconcile: true } : {}),
    autoEnabled: patch.autoEnabled !== undefined ? patch.autoEnabled : prev.autoEnabled,
    updatedAt: patch.updatedAt !== undefined ? patch.updatedAt : Date.now(),
  }
  store.byKey[key] = next
  const receipt = writeProfileLocal(CHAT_STORY_SUMMARY_KEY, JSON.stringify(store))
  if (receipt.state === 'confirmed' && pageListeners.size) {
    queueMicrotask(() => { for (const listener of pageListeners) listener() })
  }
  return { entry: next, receipt }
}

export function clearStorySummary(characterId: string, branchId: string): void {
  queueStorySummary(characterId, branchId, null)
}

export function cloneStorySummary(
  fromCharacterId: string,
  fromBranchId: string,
  toCharacterId: string,
  toBranchId: string,
  targetMessages?: readonly Pick<ChatMessage, 'mid'>[],
): void {
  const source = getStorySummary(fromCharacterId, fromBranchId)
  const hasCoverage = Boolean(
    source.text
    && source.coverageVerified
    && source.summarizedThroughMid
    && (!targetMessages || targetMessages.some(message => message.mid === source.summarizedThroughMid)),
  )
  saveStorySummary(toCharacterId, toBranchId, {
    text: source.text,
    summarizedThroughMid: hasCoverage ? source.summarizedThroughMid : '',
    ...(hasCoverage ? { coverageVerified: true } : {}),
    ...(source.text && !hasCoverage ? { needsReconcile: true } : {}),
    autoEnabled: source.autoEnabled,
    updatedAt: source.updatedAt,
  })
}

/** A wording note may survive an edit, but must be reconciled when edited prefix overlaps. */
export function invalidateStorySummaryCoverage(
  characterId: string, branchId: string, before: readonly Pick<ChatMessage, 'mid'>[], firstChangedIndex: number,
) {
  const entry = getStorySummary(characterId, branchId)
  if (!entry.text && !entry.summarizedThroughMid) return
  if (firstChangedIndex <= 0) {
    clearStorySummary(characterId, branchId)
    return
  }
  const covered = entry.summarizedThroughMid ? before.findIndex(m => m.mid === entry.summarizedThroughMid) : -1
  if (covered >= firstChangedIndex || (covered < 0 && entry.text)) {
    saveStorySummary(characterId, branchId, { summarizedThroughMid: '', needsReconcile: true })
  }
}

export async function requestStorySummary(params: {
  provider: ChatProvider
  model?: string
  hostConfig?: boolean
  api?: { baseUrl: string; model: string; apiKey: string }
  chatgptClientId?: string
  strataProfile?: string
  characterName: string
  userName?: string
  existingSummary?: string
  reconcileConflict?: boolean
  messages: ReadonlyArray<Pick<ChatMessage, 'role' | 'content'>>
  signal?: AbortSignal
}): Promise<string> {
  if (params.provider === 'muse') {
    throw new Error(tUtilsChatCompanion('museNoAutoSummary'))
  }
  const cleanMessages = params.messages
    .filter(m => m.content && m.content.trim())
    .slice(-60)
    .map(m => ({ role: m.role, content: m.content.slice(0, 1000) }))
  if (!cleanMessages.length) {
    throw new Error(tUtilsChatCompanion('summaryNotEnoughMessages'))
  }
  const response = await runtimeFetch('/api/chat/summarize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: params.provider,
      model: params.model || '',
      hostConfig: params.hostConfig || undefined,
      api: params.api,
      chatgptClientId: params.chatgptClientId || undefined,
      strataProfile: params.strataProfile || undefined,
      characterName: params.characterName,
      userName: params.userName || tUtilsChatCompanion('defaultUserLabel'),
      existingSummary: params.existingSummary || '',
      reconcileConflict: params.reconcileConflict || undefined,
      messages: cleanMessages,
    }),
    signal: params.signal,
  })
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null
  if (!response.ok || payload?.ok !== true || typeof payload.summary !== 'string') {
    const msg = typeof payload?.msg === 'string' && payload.msg
      ? payload.msg
      : typeof payload?.error === 'string' && payload.error
        ? payload.error
        : tUtilsChatCompanion('summaryFailedHttp', { status: response.status })
    throw new Error(msg)
  }
  const summary = payload.summary.trim().slice(0, 3000)
  if (!summary) throw new Error(tUtilsChatCompanion('summaryEmptyResponse'))
  return summary
}
