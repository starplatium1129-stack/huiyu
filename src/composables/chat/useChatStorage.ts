import { chatProfile, preserveRetiredCompanionChat, restoreChatPreferences, clearMigratedCredential } from '@/storage/chatProfile'
import { isReactive, reactive, ref, getCurrentScope, onScopeDispose } from 'vue'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { createChatCredentials } from '@/utils/chatApiDrafts'
import { assertChatVersion, CHAT_CHAR_HISTORY_PREFIX, CHAT_MEMORY_KEY } from '@/utils/storageKeys'
import { assertStoredChatVersion, chatResetRevision } from '@/storage/chatMaintenance'
import { createChatHistorySource } from '@/storage/chatHistorySource'
import { STORAGE_KEY, STORAGE_VERSION, MAX_LOCAL_MESSAGES } from '@/config/characters'
import { listCompanionCharacterIds } from '@/utils/companionRegistry'
import { normalizeChatStorage, sameChatApiBinding, type PersistedChatState } from '@/utils/chatStorageCore'
import {
  CHAT_ARCHIVE_KEY, archiveCounts, forkChatArchiveMessages, serializeChatArchive, chatBranchArchiveKey, emptyChatConversation,
} from '@/utils/chatArchive'
import { useChatBranches } from './useChatBranches'
import { createChatPreferences, readChatPreferences, type ChatPreferences } from '@/storage/chatPreferences'
import {
  createChatNormalizeOptions, createChatStorageState, markRawConversations, markRawMessage, markRawMessages,
  type ChatMessage, type ChatState,
} from './chatStorageState'
import { useChatArchiveStorage } from './chatArchiveStorage'
import { createChatHistorySync, clearActiveChatHistories } from './chatHistorySync'
import { createChatPreferenceSetters } from './chatPreferenceSetters'
import { tComposablesChat } from '@/i18n/composablesChat'
export type { ChatMessage, ChatState } from './chatStorageState'

/**
 * 2026-08-16 审计：多窗口并发聊天时单键 last-writer-wins 会静默丢消息。
 * 方案：按 mid 去重合并，保留本地正在修改的对象与数组引用；独有消息追尾，
 * 极端交错时顺序近似。storage 事件被动同步 + 保存前合并远端。settings 仍 last-writer-wins
 * （可接受）；clear() 不合并（清除意图优先，跨窗口清除为已知边界）。
 */

export function useChatStorage(onError: (msg: string) => void = () => {}) {
  let resetRevision = ''
  try { resetRevision = chatResetRevision() } catch { /* load reports inaccessible storage */ }
  const credentials = createChatCredentials()
  const historySource = createChatHistorySource(STORAGE_KEY)
  let pendingLegacyKey = ''
  let credentialRevision = 0, credentialWrites = 0, connectionReloadPending = false
  let connectionSnapshot = '', disposed = false, credentialLoad = 0
  const credentialsLoading = ref(false)
  if (getCurrentScope()) onScopeDispose(() => { disposed = true; credentialsLoading.value = false })
  const characterIds = listCompanionCharacterIds()
  const state = reactive<ChatState>(createChatStorageState(characterIds))
  const normalizeOptions = createChatNormalizeOptions(characterIds)
  const preferences = createChatPreferences(state, normalizeOptions, message => { if (!disposed) onError(message) })

  /** 用户从未配置过 API（当前是开箱即用兜底值）；站主配置优先于此标记 */
  const neverConfigured = ref(true)
  const writeBlocked = ref(false)
  function canWrite() {
    try {
      if (resetRevision !== chatResetRevision()) {
        resetRevision = chatResetRevision()
        pendingPreferences.clear()
        archiveStorage.reset()
        for (const char of characterIds) { state.histories[char] = []; state.conversations[char] = emptyChatConversation(); state.settings.drafts[char] = '' }
        onError(tComposablesChat('otherWindowClearedChat'))
        return false
      }
      readChatPreferences()
      const currentToken = historySource.token()
      if (currentToken === null || currentToken !== historySync.lastToken) {
        assertStoredChatVersion(STORAGE_KEY, STORAGE_VERSION)
        if (historySource.isShardedWeb && historySource.isShardedToken(currentToken)) {
          for (const charId of currentToken.shards.keys()) {
            assertStoredChatVersion(CHAT_CHAR_HISTORY_PREFIX + charId, STORAGE_VERSION)
          }
        }
      }
      assertStoredChatVersion(CHAT_ARCHIVE_KEY, 1)
      assertStoredChatVersion(CHAT_MEMORY_KEY, 1)
      writeBlocked.value = false
      return true
    } catch {
      writeBlocked.value = true
      onError(tComposablesChat('chatDataIncompatible'))
      return false
    }
  }
  const archiveStorage = useChatArchiveStorage(characterIds, canWrite, onError)
  const { archive } = archiveStorage
  const pendingPreferences = new Map<string, string>()
  let saveFailed = false
  if (getCurrentScope()) onScopeDispose(registerMaintenanceParticipant(async () => {
    await chatProfile.loadHistory()
    if (!canWrite()) throw new Error('CHAT_WRITE_BLOCKED')
    await preferences.confirm()
    for (const [key, value] of pendingPreferences) savePreference(key, value)
    if (pendingPreferences.size || saveFailed && !save(true, false) || !await saveArchive()) throw new Error('CHAT_SAVE_FAILED')
  }))
  const historySync = createChatHistorySync(state, characterIds, normalizeOptions, historySource, canWrite)
  const { includeStoredCards, writeHistory, rememberMessages, mergeRemoteIntoState } = historySync

  const syncStorage = () => {
    if (disposed) return
    mergeRemoteIntoState()
    void archiveStorage.refresh().catch(() => {
      if (!disposed) onError(tComposablesChat('syncArchiveOtherWindowFailed'))
    })
  }
  const stopHistory = historySource.subscribe(changedCharId => { if (!disposed) mergeRemoteIntoState(changedCharId) })
  const stopArchive = chatProfile.onArchive(syncStorage)
  const stopLegacyArchive = chatProfile.onLegacyArchive(syncStorage)
  if (getCurrentScope()) onScopeDispose(() => { stopHistory(); stopArchive(); stopLegacyArchive() })

  const pendingTrims = new Map<string, { history: ChatMessage[]; ids: Set<string> }>()
  async function saveArchive() {
    const trims = new Map(pendingTrims)
    const saved = await archiveStorage.save()
    if (!saved || !trims.size) return saved
    if (!mergeRemoteIntoState()) { pendingTrims.clear(); return false }
    for (const [char, trim] of trims) {
      if (state.histories[char] !== trim.history) continue
      for (let index = trim.history.length - 1; index >= 0; index--) {
        if (trim.ids.has(trim.history[index].mid)) trim.history.splice(index, 1)
      }
    }
    for (const [char, trim] of trims) if (pendingTrims.get(char) === trim) pendingTrims.delete(char)
    // Publish the smaller history only after its archive is durable.
    if (!save(false, false, [...trims.keys()])) {
      for (const [char, trim] of trims) if (!pendingTrims.has(char)) pendingTrims.set(char, trim)
      return false
    }
    return true
  }

  /** 把超限消息转入归档，而不是直接丢弃。 */
  function archiveOverflow(char: string, messages: ChatMessage[], limit: number) {
    if (messages.length <= limit) return
    const removed = messages.slice(0, messages.length - limit)
    archiveStorage.add(currentArchiveKey(char), removed)
    const pending = pendingTrims.get(char)
    pendingTrims.set(char, { history: messages, ids: new Set([...(pending?.ids || []), ...removed.map(message => message.mid)]) })
    void saveArchive()
  }

  function applyPersisted(persisted: PersistedChatState) {
    state.historiesRevision = persisted.historiesRevision
    state.historiesRevisions = { ...persisted.historiesRevisions }
    state.conversations = markRawConversations(persisted.conversations)
    state.active = persisted.active
    for (const char of characterIds) {
      state.histories[char] = markRawMessages(persisted.histories[char] || [])
      state.settings.drafts[char] = persisted.settings.drafts[char] || ''
    }
    const { drafts: _drafts, apiConfiguredByUser: _configured, apiSettingsRevision: _revision, ...settings } = persisted.settings
    Object.assign(state.settings, settings)
  }

  /** Convert a settled streaming reactive message into a non-reactive markRaw copy. */
  function sealMessage(char: string, mid: string) {
    const list = state.histories[char]
    if (!list) return
    const index = list.findIndex(item => item.mid === mid)
    if (index < 0) return
    const current = list[index]
    if (!isReactive(current)) return
    list.splice(index, 1, markRawMessage(current))
  }

  const readConnection = () => preferences.connection(historySource.read)
  function savePreferences(patch: Partial<ChatPreferences>) {
    if (writeBlocked.value || resetRevision !== chatResetRevision() && !canWrite()) return null
    try { return preferences.save(patch, !neverConfigured.value, JSON.parse(connectionSnapshot || '{}').apiSettingsRevision || '') }
    catch (error) { onError(error instanceof Error ? error.message : tComposablesChat('chatPrefsNotSaved')); return null }
  }

  async function load() {
    try { await chatProfile.loadHistory() }
    catch (error) { if (!disposed) onError(error instanceof Error ? error.message : tComposablesChat('chatHistoryNotLoaded')); return }
    if (disposed || !canWrite()) return
    const revision = ++credentialRevision
    let stored: unknown, raw: unknown
    try {
      stored = historySource.token()
    } catch {
      onError(tComposablesChat('cannotReadLocalChatHistory'))
      return
    }
    try {
      raw = stored ? historySource.decode(stored) : {}
    } catch {
      writeBlocked.value = true
      onError(tComposablesChat('localChatHistoryCorrupted'))
      return
    }
    const loading = ++credentialLoad; credentialsLoading.value = true
    try {
      assertChatVersion(raw, STORAGE_VERSION)
      preserveRetiredCompanionChat(raw)
      includeStoredCards(raw)
      const normalized = normalizeChatStorage(
        preferences.overlay(raw),
        chatProfile.legacyModel(),
        normalizeOptions,
      )
      connectionSnapshot = JSON.stringify(readConnection())
      applyPersisted(normalized.state)
      historySync.acceptLoaded(stored || null, raw)
      loadFrequentPreferences()
      neverConfigured.value = normalized.neverConfigured

      const legacy = raw as { settings?: { apiKey?: unknown }; apiKey?: unknown; api?: { apiKey?: unknown } } | null
      const legacyValue = legacy?.settings?.apiKey || legacy?.apiKey || legacy?.api?.apiKey
      pendingLegacyKey = normalized.state.settings.apiKey && typeof legacyValue === 'string' ? legacyValue.trim().slice(0, 1000) : ''
      rememberMessages()

      // Rewriting legacy monolithic records migrates them to per-character shards
      // and scrubs unsupported credentials. Skip rewriting when already sharded & clean.
      const rawHistoryLists = (raw as { histories?: Record<string, unknown> })?.histories
      const hasOverflow = characterIds.some(char => Array.isArray(rawHistoryLists?.[char]) && (rawHistoryLists[char] as unknown[]).length > MAX_LOCAL_MESSAGES)
      const manifestRaw = historySource.isShardedWeb ? historySource.readManifestOnly().parsed : null
      const alreadyShardedClean = Boolean(
        manifestRaw?.sharded === true
        && !pendingLegacyKey
        && (!manifestRaw.histories || Object.keys(manifestRaw.histories as object).length === 0)
        && (!manifestRaw.conversations || Object.keys(manifestRaw.conversations as object).length === 0),
      )
      if (stored && !hasOverflow && !chatProfile.active() && !alreadyShardedClean) writeHistory()
      try {
        await archiveStorage.ready
      // 先把持久化里的超限消息归档，再走白名单归一化，保证旧消息不丢。
      const rawHistories = raw && typeof raw === 'object' && (raw as Record<string, unknown>).histories
      if (rawHistories && typeof rawHistories === 'object') {
        for (const char of characterIds) {
          const list = (rawHistories as Record<string, unknown>)[char]
          if (Array.isArray(list) && list.length > MAX_LOCAL_MESSAGES) {
            const overflow = list.slice(0, list.length - MAX_LOCAL_MESSAGES)
            archiveStorage.add(currentArchiveKey(char), overflow as ChatMessage[])
          }
        }
      }
        if (!await saveArchive()) throw new Error('Archive commit failed')
        if (stored && hasOverflow) writeHistory()
      } catch { onError(tComposablesChat('cannotReadChatArchive')) }
      const endpoint = state.settings.apiBaseUrl
      try {
        await credentials.load(endpoint, pendingLegacyKey, {
          isCurrent: () => {
            if (!canWrite()) return false
            if (revision !== credentialRevision) return false
            const current = historySource.read() as { settings?: { apiBaseUrl?: string; apiKey?: string } } | null
            return current?.settings?.apiBaseUrl === endpoint && current?.settings?.apiKey === pendingLegacyKey
          },
          commit: secret => {
            if (!canWrite()) return
            if (revision !== credentialRevision) return
            state.settings.apiKey = secret || (normalized.neverConfigured ? normalized.state.settings.apiKey : '')
            clearMigratedCredential(endpoint, pendingLegacyKey)
            pendingLegacyKey = ''
          },
        })
      } catch {
        onError(tComposablesChat('secureCredsUnavailable'))
      }
    } catch {
      onError(tComposablesChat('storageQuotaChatHistory'))
    } finally { if (loading === credentialLoad) credentialsLoading.value = false }
  }

  // Separate keys remain authoritative after a legacy/full-history save from
  // another window. Per-character keys also prevent unrelated drafts clobbering.
  function loadFrequentPreferences() {
    restoreChatPreferences(state.settings, characterIds)
  }

  function savePreference(key: string, value: string) {
    // Independent preferences never rewrite the versioned record. The load /
    // storage-event guard blocks editing when incompatibility is known.
    if (writeBlocked.value) return
    if (resetRevision !== chatResetRevision() && !canWrite()) return
    pendingPreferences.set(key, value)
    try {
      chatProfile.writePreference(key, value)
      pendingPreferences.delete(key)
    } catch {
      onError(tComposablesChat('storageQuotaDraftPrefs'))
    }
  }

  function save(mergeRemote = true, flushArchive = true, characters?: string[]) {
    return Boolean(queueHistory(mergeRemote, flushArchive, characters))
  }

  function queueHistory(mergeRemote: boolean, flushArchive: boolean, characters?: string[]) {
    if (!canWrite()) { saveFailed = true; return }
    for (const [key, value] of pendingPreferences) savePreference(key, value)
    try {
      // 2026-08-16 审计：写盘前先合并其他窗口的更新，避免单键 last-writer-wins
      // 覆盖掉另一窗口的新消息。clear() 传 false 跳过（清除意图优先）。
      if (mergeRemote && !mergeRemoteIntoState()) return
      const written = writeHistory(characters)
      rememberMessages(characters)
      if (flushArchive) void saveArchive()
      saveFailed = false; return written
    } catch {
      saveFailed = true
      onError(tComposablesChat('storageQuotaTurn'))
    }
  }

  const saveMessages = (char: string) => queueHistory(true, true, [char])
  const branchStorage = useChatBranches(state, canWrite, mergeRemoteIntoState, (merge, char) => queueHistory(merge, true, [char]), (source, target, forkMessageId, followingMessageIds) => {
    archiveStorage.add(target, forkChatArchiveMessages(archive.value.archived[source] || [], forkMessageId, followingMessageIds))
    void saveArchive()
  })
  const currentArchiveKey = (char: string) => chatBranchArchiveKey(char, branchStorage.branchId(char))

  function messages(char = state.active): ChatMessage[] {
    return state.histories[char] || []
  }

  const { setActive, setModel, setProvider, setWebSearchEnabled, setLive2dEnabled, live2dOutfit, setLive2dOutfit, setAutoVoice, setVolume, draft, setDraft } =
    createChatPreferenceSetters(state, characterIds, savePreferences, savePreference)
  async function reloadConnectionSettings(): Promise<boolean> {
    if (credentialWrites) { connectionReloadPending = true; return false }
    if (disposed || !canWrite()) return false
    const incoming = readConnection(), snapshot = JSON.stringify(incoming)
    if (snapshot === connectionSnapshot) return false
    const revision = ++credentialRevision
    const changedCredential = incoming.apiSettingsRevision !== JSON.parse(connectionSnapshot || '{}').apiSettingsRevision || incoming.apiBaseUrl !== state.settings.apiBaseUrl
    if (!credentials.desktop && changedCredential) await credentials.save(incoming.apiBaseUrl, '')
    const secret = credentials.desktop ? await credentials.load(incoming.apiBaseUrl, '') : changedCredential ? '' : state.settings.apiKey
    if (credentialWrites) { connectionReloadPending = true; return false }
    if (disposed || revision !== credentialRevision || snapshot !== JSON.stringify(readConnection()) || !canWrite()) return false
    const { neverConfigured: unconfigured, apiSettingsRevision: _revision, ...settings } = incoming
    Object.assign(state.settings, settings, { apiKey: secret })
    neverConfigured.value = unconfigured
    connectionSnapshot = snapshot
    return true
  }
  async function setApiSettings(settings: { baseUrl: string; model: string; apiKey: string }, intent: 'user' | 'model' = 'user') {
    if (!canWrite()) throw new Error(tComposablesChat('chatConfigVersionProtected'))
    const endpoint = String(settings.baseUrl || '').trim().slice(0, 500)
    const secret = String(settings.apiKey || '').trim().slice(0, 1000)
    const revision = intent === 'user' ? ++credentialRevision : credentialRevision
    credentialWrites++
    if (intent === 'model') state.settings.apiModel = String(settings.model || '').trim().slice(0, 200)
    try {
      let written: ReturnType<typeof savePreferences> = null
      const commit = () => {
        if (revision !== credentialRevision) return
        if (intent === 'model' && (endpoint !== state.settings.apiBaseUrl || secret !== state.settings.apiKey
          || !sameChatApiBinding(readConnection(), JSON.parse(connectionSnapshot || '{}')))) return
        if (intent === 'user') { pendingLegacyKey = ''; state.settings.apiKey = secret; neverConfigured.value = false }
        state.settings.apiBaseUrl = endpoint
        state.settings.apiModel = String(settings.model || '').trim().slice(0, 200)
        written = savePreferences({ apiBaseUrl: endpoint, apiModel: state.settings.apiModel, apiConfiguredByUser: !neverConfigured.value,
          apiSettingsRevision: intent === 'user' ? crypto.randomUUID() : readConnection().apiSettingsRevision })
        if (!written) throw new Error(tComposablesChat('chatConfigSaveFailed'))
        connectionSnapshot = JSON.stringify(readConnection())
      }
      if (intent === 'model') await credentials.load(endpoint, '', { isCurrent: () => false, commit })
      else await credentials.save(endpoint, secret, commit)
      await (written as ReturnType<typeof savePreferences>)?.confirm()
    } finally {
      if (--credentialWrites === 0 && connectionReloadPending) { connectionReloadPending = false; await reloadConnectionSettings() }
    }
  }
  function trim(char = state.active) {
    if (!canWrite()) return
    const msgs = messages(char)
    archiveOverflow(char, msgs, MAX_LOCAL_MESSAGES)
  }
  function archiveCount(): Record<string, number>
  function archiveCount(char: string): number
  function archiveCount(char?: string) {
    const counts = archiveCounts(archive.value, characterIds)
    if (char) return counts[currentArchiveKey(char)] || 0
    const totals = new Map(characterIds.map(id => [id, 0]))
    for (const [key, count] of Object.entries(counts)) { const id = key.split('::')[0]; totals.set(id, (totals.get(id) || 0) + count) }
    return Object.fromEntries(totals)
  }
  async function exportArchiveJson(): Promise<string> {
    await archiveStorage.refresh(true)
    return serializeChatArchive(archive.value)
  }
  async function exportArchiveMarkdown(): Promise<string> {
    const [formatter] = await Promise.all([import('@/utils/chatArchiveMarkdown'), archiveStorage.refresh(true)])
    return formatter.exportChatArchiveMarkdown(archive.value, characterIds, branchStorage.branches)
  }
  /** 导入归档 JSON：合并去重后落盘，返回导入条数。 */
  async function importArchiveJson(textValue: string, isCurrent: () => boolean = () => true): Promise<number> {
    if (!isCurrent() || !canWrite()) throw new Error(tComposablesChat('chatArchiveVersionProtectedEdit'))
    const revision = resetRevision, current = () => !disposed && isCurrent() && revision === chatResetRevision()
    const { importChatArchive } = await import('./chatArchiveActions')
    return importChatArchive(textValue, characterIds, state, { current, canWrite, archiveStorage, saveArchive, save })
  }
  /** 把该角色归档并回当前对话；返回并入条数。 */
  async function restoreFromArchive(char = state.active, isCurrent: () => boolean = () => true): Promise<number> {
    if (!canWrite()) throw new Error(tComposablesChat('chatArchiveVersionProtectedRestore'))
    if (!characterIds.includes(char)) return 0
    const branch = branchStorage.branchId(char), selection = state.conversations[char].selectionRevision
    const revision = state.historiesRevisions[char] ?? state.historiesRevision
    const key = chatBranchArchiveKey(char, branch)
    const reset = chatResetRevision(), runtime = chatProfile.active()
    const current = () => !disposed && isCurrent() && reset === chatResetRevision() && runtime === chatProfile.active()
      && branch === branchStorage.branchId(char) && selection === state.conversations[char].selectionRevision
      && revision === (state.historiesRevisions[char] ?? state.historiesRevision)
    if (!current() || !canWrite()) throw new Error(tComposablesChat('storyChangedReimportArchive'))
    const { restoreChatArchive } = await import('./chatArchiveActions')
    return restoreChatArchive({
      current,
      refresh: mergeRemoteIntoState,
      readArchive: async () => { await archiveStorage.refresh(true); return archive.value.archived[key] || [] },
      history: () => messages(char), replaceHistory: history => { state.histories[char] = markRawMessages(history) }, save,
    })
  }
  async function clearArchive(char?: string, isCurrent: () => boolean = () => true) {
    if (!isCurrent() || !canWrite() || !await saveArchive() || !isCurrent() || !canWrite()) return false
    if (char) archiveStorage.clearCharacter(char); else archiveStorage.clear()
    return saveArchive()
  }
  function clear(char?: string) {
    if (!canWrite() || char && !characterIds.includes(char)) return false
    // Preserve a clear made by another tab for a different character before
    // applying this character's clear. localStorage access is synchronous, so
    // the read and the following write are one uninterrupted mutation.
    if (char && !mergeRemoteIntoState()) return false
    return clearActiveChatHistories(state, char ? [char] : characterIds, () => save(false, true, char ? [char] : undefined))
  }

  return {
    ...branchStorage, refresh: mergeRemoteIntoState, state, load, save, saveMessages, sealMessage, messages, neverConfigured, canWrite, writeBlocked, credentialsLoading, flushArchive: saveArchive,
    setActive, setModel, setProvider, setApiSettings, reloadConnectionSettings, setWebSearchEnabled,
    setLive2dEnabled, live2dOutfit, setLive2dOutfit, setAutoVoice, setVolume, draft, setDraft, trim, clear,
    archiveCount, exportArchiveJson, exportArchiveMarkdown, importArchiveJson,
    restoreFromArchive, clearArchive,
  }
}
