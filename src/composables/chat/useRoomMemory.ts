import { runtimeResourceIdentity } from '../../platform/runtimeUrl.ts'
import { isLocalStudioHost } from '../../platform/desktop/hostApi'
import { computed, ref, watch, type Ref } from 'vue'
import { chatProfile } from '@/storage/chatProfile'
import {
  DEFAULT_COMPANION_CHARACTER_ID,
  getCompanionCharacter,
  getCompanionCharacterConfig,
} from '@/utils/companionRegistry'
import {
  editChatFact, changeStoredChatMemory, loadChatMemoryState, recallChatFacts, rememberChatFact,
  removeChatFact, type ChatMemoryCharacter, type ChatMemoryState, packChatMemoryContext,
} from '@/utils/chatMemory'
import { chatResetRevision } from '@/storage/chatMaintenance'
import { loadChatUserProfile, saveChatUserProfile, type ChatUserProfile } from '@/storage/chatPreferences'
import { CHAT_MEMORY_KEY, CHAT_USER_PROFILE_KEY, CHAT_TURN_KEY, CHAT_RESET_KEY } from '@/utils/storageKeys'
import type { ChatMessage, useChatStorage } from '@/composables/chat/useChatStorage'
import { tComposablesChat } from '@/i18n/composablesChat'

/**
 * 角色设定记忆（2026-08-28 路线图第 6 条 · 最小闭环）。
 *
 * 数据源：网关按聊天字段裁剪的角色档案
 * （bg_story / personality / likes / speech / identity / visual_dna），
 * 零新增数据文件、零编造。热门角色（40+）的 canon/identityProse 在
 * sceneStore.popularCharacters 中，出图侧已消费，此处专注聊天/陪伴注入。
 *
 * 不做向量库（单人本地项目是负债）：按角色精确取设定卡 + 关键词检索，
 * 与 chatMemory 的 recallChatFacts 同思路，注入预算受控。
 */

interface CharacterIdentityRecord {
  role?: string
  age?: string
  occupation?: string
  faction?: string
}

interface CharacterSettingRecord {
  id: string
  name: string
  /** 背景故事（角色世界观与命运核心）。 */
  bgStory: string
  /** 性格标签数组。 */
  personality: string[]
  /** 喜好（情感锚点，桌宠共鸣用）。 */
  likes: string[]
  /** 说话风格（英文，LLM 语气对齐用）。 */
  speech: string
  identity?: CharacterIdentityRecord
}

const MAX_ITEM_TEXT = 240
const MAX_ITEMS = 8

function cleanText(value: unknown, fallback = '', maxLength = MAX_ITEM_TEXT): string {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
  return text || fallback
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map(item => cleanText(item)).filter(Boolean)
    : []
}

function parseIdentity(value: unknown): CharacterIdentityRecord | undefined {
  if (typeof value === 'string') {
    const role = cleanText(value)
    return role ? { role } : undefined
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const identity: CharacterIdentityRecord = {
    role: cleanText(record.role) || undefined,
    age: cleanText(record.age) || undefined,
    occupation: cleanText(record.occupation) || undefined,
    faction: cleanText(record.faction) || undefined,
  }
  return Object.values(identity).some(Boolean) ? identity : undefined
}

function parseRecord(value: unknown): CharacterSettingRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const id = cleanText(record.id)
  if (!id) return null
  const name = cleanText(record.name) || id
  return {
    id,
    name,
    bgStory: cleanText(record.bg_story, '', 4000),
    personality: stringList(record.personality),
    likes: stringList(record.likes),
    speech: cleanText(record.speech),
    identity: parseIdentity(record.identity),
  }
}

const cards = new Map<string, CharacterSettingRecord | null>()
const pending = new Map<string, Promise<CharacterSettingRecord | null>>()
let cardsOwner: string | undefined

function loadCharacterSettingCard(id: string): Promise<CharacterSettingRecord | null> {
  const owner = runtimeResourceIdentity()
  if (cardsOwner !== owner) {
    cardsOwner = owner
    cards.clear()
    pending.clear()
  }
  if (cards.has(id)) return Promise.resolve(cards.get(id) ?? null)
  const existing = pending.get(id)
  if (existing) return existing
  const current = (async () => {
    if (isLocalStudioHost()) {
      const { catalogApi } = await import('@/api/catalogApi')
      const result = await catalogApi.record('character', id).catch(() => null)
      const data = result?.record.data
      const profile = data && !Array.isArray(data) ? parseRecord(data.profile) : null
      if (profile?.id === id) return profile
    }
    const { loadChatCharacterProfiles } = await import('../../utils/chatCardApi')
    return parseRecord((await loadChatCharacterProfiles()).find(profile => profile.id === id))
  })().then(card => {
    if (cardsOwner === owner && pending.get(id) === current) cards.set(id, card)
    return card
  }).finally(() => { if (pending.get(id) === current) pending.delete(id) })
  pending.set(id, current)
  return current
}

/** Lookup never blocks the start of a chat turn. */
function characterSettingCard(id: string): CharacterSettingRecord | null {
  return cardsOwner === runtimeResourceIdentity() ? cards.get(id) ?? null : null
}

// ── 检索与注入 ──────────────────────────────────────────────────────────

/** 单个角色设定 → 一组可注入的条目文本（预算受控）。 */
function buildCharacterSettingEntries(card: CharacterSettingRecord): string[] {
  const entries: string[] = []
  if (card.bgStory) {
    // i18n-ignore: LLM character setting prompt injection, not UI
    entries.push(`背景：${card.bgStory.slice(0, MAX_ITEM_TEXT)}`)
  }
  // i18n-ignore: LLM character setting prompt injection, not UI
  if (card.personality.length) entries.push(`性格：${card.personality.join('、')}`)
  // i18n-ignore: LLM character setting prompt injection, not UI
  if (card.likes.length) entries.push(`喜好：${card.likes.join('、')}`)
  // i18n-ignore: LLM character setting prompt injection, not UI
  if (card.speech) entries.push(`说话风格：${card.speech}`)
  const identity = card.identity
  if (identity) {
    const parts = [
      // i18n-ignore: LLM character setting prompt injection, not UI
      identity.role ? `身份 ${identity.role}` : '',
      // i18n-ignore: LLM character setting prompt injection, not UI
      identity.age ? `年龄 ${identity.age}` : '',
      // i18n-ignore: LLM character setting prompt injection, not UI
      identity.occupation ? `职业 ${identity.occupation}` : '',
      // i18n-ignore: LLM character setting prompt injection, not UI
      identity.faction ? `所属 ${identity.faction}` : '',
    ].filter(Boolean)
    // i18n-ignore: LLM character setting prompt injection, not UI
    if (parts.length) entries.push(`设定：${parts.join('；')}`)
  }
  // i18n-ignore: LLM character setting prompt injection, not UI
  for (let start = MAX_ITEM_TEXT; start < card.bgStory.length; start += MAX_ITEM_TEXT) entries.push(`背景：${card.bgStory.slice(start, start + MAX_ITEM_TEXT)}`)
  return entries
}

function relevanceTerms(value: string): Set<string> {
  const text = cleanText(value, '', 4000).toLocaleLowerCase()
  const terms = new Set<string>(text.match(/[a-z0-9][a-z0-9_-]+/g) || [])
  for (const sequence of text.match(/[\u3400-\u9fff]+/g) || []) {
    if (sequence.length === 1) terms.add(sequence)
    for (let index = 0; index < sequence.length - 1; index += 1) terms.add(sequence.slice(index, index + 2))
  }
  return terms
}

/**
 * 角色设定召回：精确角色匹配优先；query 为空时返回该角色全部设定条目，
 * 否则按关键词重叠排序截取（聊天回合按用户输入召回，与 recallChatFacts 同思路）。
 */
function recallCharacterSetting(
  target: CharacterSettingRecord | null,
  query = '',
  limit = 6,
): string[] {
  if (!target) return []
  const count = Math.max(0, Math.min(MAX_ITEMS, Number.isFinite(limit) ? Math.floor(limit) : 6))
  if (!count) return []
  const entries = buildCharacterSettingEntries(target)
  if (!query.trim()) return entries.slice(0, count)

  const queryTerms = relevanceTerms(query)
  const ranked = entries
    .map(entry => {
      const terms = relevanceTerms(entry)
      let overlap = 0
      for (const term of queryTerms) if (terms.has(term)) overlap += 1
      return { entry, overlap }
    })
    .sort((left, right) => right.overlap - left.overlap)
  const selected = ranked.filter(item => item.overlap >= 2).map(item => item.entry)
  // 仅在话题明显触及角色档案扩展细节时补充，避免每轮与角色卡描述重复占坑。
  return selected.slice(0, Math.min(1, count))
}

interface UseRoomMemoryOptions {
  storage: ReturnType<typeof useChatStorage>
  activeChar: Ref<string>
  setError: (message: string, kind?: string, timeout?: number) => void
  stopEverything: () => void
  voice: {
    stop: (options?: { preserveMessageAudio?: boolean; silent?: boolean }) => void
  }
  clearDraftInput: () => void
}

/** Owns character memory, user profile, and memory synchronization across storage events. */
export function useRoomMemory(options: UseRoomMemoryOptions) {
  const { storage, activeChar, setError, stopEverything, voice, clearDraftInput } = options

  const userProfile = ref(loadChatUserProfile())
  const chatMemory = ref(loadChatMemoryState())
  let confirmedMemory = chatMemory.value
  let memoryRevision = 0, confirmedMemoryRevision = 0
  let memoryWriteUnconfirmed = false

  function reloadMemory() {
    confirmedMemoryRevision = ++memoryRevision
    confirmedMemory = chatMemory.value = loadChatMemoryState()
    memoryWriteUnconfirmed = false
  }

  function memoryCharacter(value = activeChar.value): ChatMemoryCharacter {
    return getCompanionCharacterConfig(value) ? value : DEFAULT_COMPANION_CHARACTER_ID
  }
  const catalogCharacter = (id: string) => getCompanionCharacter(id)?.catalogId || (id === 'nene' || id.startsWith('card-') ? '' : id)
  watch([() => catalogCharacter(activeChar.value), runtimeResourceIdentity], ([id]) => {
    if (id) void loadCharacterSettingCard(id).catch(() => {})
  }, { immediate: true })

  const currentMemories = computed(() => chatMemory.value.byCharacter[memoryCharacter()] || [])
  const rememberedMessageIds = computed(() => new Set((currentMemories.value || []).map(item => item.sourceMid)))

  function onChatAuxStorage(event: StorageEvent) {
    if (event.key === CHAT_RESET_KEY) {
      stopEverything()
      voice.stop({ preserveMessageAudio: false, silent: true })
      clearDraftInput()
      storage.canWrite()
      // The reset marker precedes deletion; loading here can republish pre-reset drafts.
      reloadMemory()
      userProfile.value = loadChatUserProfile()
    }
    if (event.key === CHAT_TURN_KEY) voice.stop({ preserveMessageAudio: true, silent: true })
    if (event.key === null || event.key === CHAT_MEMORY_KEY) reloadMemory()
    if (event.key === CHAT_USER_PROFILE_KEY) userProfile.value = loadChatUserProfile()
  }

  async function updateUserProfile(profile: ChatUserProfile): Promise<boolean> {
    if (!storage.canWrite()) { userProfile.value = loadChatUserProfile(); return false }
    const reset = chatResetRevision()
    try {
      saveChatUserProfile(profile)
      await chatProfile.flush()
      // Reset conflicts can resolve the flush after retiring the old write.
      if (reset !== chatResetRevision()) { resetMemoryState(); return false }
      userProfile.value = loadChatUserProfile(true)
      if (!storage.canWrite()) return false
      setError(tComposablesChat('userProfileSaved'), 'info', 3000)
      return true
    } catch {
      if (reset !== chatResetRevision()) { resetMemoryState(); return false }
      setError(tComposablesChat('userProfileSaveUnconfirmed'), 'warning')
      return false
    }
  }

  async function changeMemory(change: (state: ChatMemoryState) => boolean, message: string): Promise<boolean> {
    if (!storage.canWrite()) return false
    const reset = chatResetRevision()
    let revision = 0
    try {
      const edited = changeStoredChatMemory(change)
      if (!edited && !memoryWriteUnconfirmed) return false
      // A retained outbox write can already look applied to the next edit. Confirm it on retry.
      const next = edited ?? loadChatMemoryState()
      revision = ++memoryRevision
      chatMemory.value = next
      // Keep the rollback point for each acknowledged edit, even if a later write fails in the same flush.
      const confirmation = chatProfile.confirmMemory().then(() => {
        if (reset !== chatResetRevision() || revision <= confirmedMemoryRevision) return
        confirmedMemoryRevision = revision
        confirmedMemory = next
      })
      const [receipt] = await Promise.allSettled([confirmation, chatProfile.flush()])
      if (reset !== chatResetRevision()) { resetMemoryState(); return false }
      if (receipt.status === 'rejected') throw receipt.reason
      if (!storage.canWrite()) return false
      if (revision === memoryRevision) {
        confirmedMemory = chatMemory.value = loadChatMemoryState()
        memoryWriteUnconfirmed = false
        setError(message, 'info', 2500)
      }
      return true
    } catch (error) {
      if (reset !== chatResetRevision()) { resetMemoryState(); return false }
      if (revision === memoryRevision) {
        memoryWriteUnconfirmed = true
        chatMemory.value = confirmedMemory
      }
      setError(error instanceof Error ? error.message : tComposablesChat('longTermMemorySaveUnconfirmed'), 'warning')
      return false
    }
  }

  function rememberMessage(message: ChatMessage) {
    const cleaned = message.content
      .replace(/<(think|thought|reasoning|status)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
      .replace(/\[(?:mood|emotion)\s*[:=][^\]\r\n]*(?:\]|(?=\r?\n|$))/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!cleaned) return
    const text = message.role === 'assistant' ? tComposablesChat('characterMentionedPrefix', { text: cleaned }) : cleaned
    changeMemory(state => Boolean(rememberChatFact(state, memoryCharacter(), text, message.mid)), tComposablesChat('addedLongTermMemory'))
  }

  function updateMemory(id: string, text: string, topic = '') {
    return changeMemory(state => editChatFact(state, memoryCharacter(), id, text, topic), tComposablesChat('updatedLongTermMemory'))
  }

  function deleteMemory(id: string) {
    return changeMemory(state => removeChatFact(state, memoryCharacter(), id), tComposablesChat('removedLongTermMemory'))
  }

  function messageRemembered(mid: string) {
    return Boolean(mid && rememberedMessageIds.value.has(mid))
  }

  function recallMemories(character: string, query: string) {
    if (!getCompanionCharacterConfig(character)) return []
    // 人设先于用户事实呈现，但两类召回共用网关预算，不各自占满注入名额。
    const catalogId = catalogCharacter(character)
    const card = catalogId ? characterSettingCard(catalogId) : null
    if (catalogId && !card) void loadCharacterSettingCard(catalogId).catch(() => {})
    const setting = recallCharacterSetting(card, query)
    const facts = recallChatFacts(chatMemory.value, memoryCharacter(character), query)
    return packChatMemoryContext(setting, facts)
  }

  function resetMemoryState() {
    reloadMemory()
    userProfile.value = loadChatUserProfile()
  }

  return {
    userProfile,
    chatMemory,
    currentMemories,
    updateUserProfile,
    rememberMessage,
    updateMemory,
    deleteMemory,
    messageRemembered,
    recallMemories,
    onChatAuxStorage,
    resetMemoryState,
  }
}
