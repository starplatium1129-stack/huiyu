import { computed, onScopeDispose, ref } from 'vue'
import { chatProfile } from '@/storage/chatProfile'
import {
  BUILTIN_CHAT_RP_PRESETS,
  loadChatRpState,
  normalizeAuthorNote,
  normalizeChatRpState,
  resolveActiveRpPreset,
  resolveEffectiveSampling,
  saveChatRpState,
  type ChatAuthorNote,
  type ChatContextBudget,
  type ChatRegexRule,
  type ChatRpPreset,
  type ChatRpState,
  type ChatSamplingSettings,
} from '@/utils/chatRpSettings'
import {
  cloneStoredChatSceneState,
  extractStatusUpdate,
  loadChatSceneStates,
  normalizeChatSceneState,
  resolveChatSceneState,
  saveChatSceneStates,
  sceneStateKey,
  type ChatSceneState,
  type ChatSceneStateStore,
} from '@/utils/chatSceneState'

export function useChatRpSettings() {
  const rpState = ref<ChatRpState>(loadChatRpState())

  function commit(next: ChatRpState) {
    rpState.value = saveChatRpState(next)
  }

  if (typeof window !== 'undefined')
    onScopeDispose(chatProfile.onRolePlay(() => { rpState.value = loadChatRpState() }))

  const allPresets = computed(() => [...BUILTIN_CHAT_RP_PRESETS, ...rpState.value.customPresets])
  const activePreset = computed(() => resolveActiveRpPreset(rpState.value))
  const effectiveSampling = computed(() => resolveEffectiveSampling(rpState.value))

  function selectPreset(id: string) {
    commit({ ...rpState.value, activePresetId: id })
  }

  function upsertCustomPreset(preset: ChatRpPreset) {
    const existing = rpState.value.customPresets.filter(p => p.id !== preset.id)
    commit({
      ...rpState.value,
      activePresetId: preset.id,
      customPresets: [...existing, { ...preset, builtin: false }],
    })
  }

  function deleteCustomPreset(id: string) {
    const customPresets = rpState.value.customPresets.filter(p => p.id !== id)
    const activePresetId = rpState.value.activePresetId === id ? 'default' : rpState.value.activePresetId
    commit({ ...rpState.value, activePresetId, customPresets })
  }

  function setContextBudget(budget: ChatContextBudget) {
    commit({ ...rpState.value, contextBudget: budget })
  }

  function setSampling(sampling: ChatSamplingSettings) {
    commit({ ...rpState.value, sampling })
  }

  function resetSampling() {
    commit({ ...rpState.value, sampling: {} })
  }

  function getAuthorNote(characterId: string): ChatAuthorNote {
    return rpState.value.authorNotes[characterId] || { enabled: false, text: '', depth: 2 }
  }

  function setAuthorNote(characterId: string, note: ChatAuthorNote) {
    const normalized = normalizeAuthorNote(note)
    const authorNotes = { ...rpState.value.authorNotes }
    if (!normalized.text.trim() && !normalized.enabled) {
      delete authorNotes[characterId]
    } else {
      authorNotes[characterId] = normalized
    }
    commit({ ...rpState.value, authorNotes })
  }

  function upsertRegexRule(rule: ChatRegexRule) {
    const others = rpState.value.regexRules.filter(item => item.id !== rule.id)
    commit({ ...rpState.value, regexRules: [...others, rule] })
  }

  function toggleRegexRule(id: string, enabled: boolean) {
    commit({
      ...rpState.value,
      regexRules: rpState.value.regexRules.map(rule => (rule.id === id ? { ...rule, enabled } : rule)),
    })
  }

  function deleteRegexRule(id: string) {
    commit({
      ...rpState.value,
      regexRules: rpState.value.regexRules.filter(rule => rule.id !== id),
    })
  }

  function replaceRpState(next: ChatRpState) {
    commit(normalizeChatRpState(next))
  }

  function setStatusBarEnabled(enabled: boolean) {
    commit({ ...rpState.value, statusBarEnabled: Boolean(enabled) })
  }

  function setAffectionPromptEnabled(enabled: boolean) {
    commit({ ...rpState.value, affectionPromptEnabled: Boolean(enabled) })
  }

  return {
    rpState,
    allPresets,
    activePreset,
    effectiveSampling,
    selectPreset,
    upsertCustomPreset,
    deleteCustomPreset,
    setContextBudget,
    setSampling,
    resetSampling,
    getAuthorNote,
    setAuthorNote,
    upsertRegexRule,
    toggleRegexRule,
    deleteRegexRule,
    replaceRpState,
    setStatusBarEnabled,
    setAffectionPromptEnabled,
  }
}

export function useChatSceneState() {
  const store = ref<ChatSceneStateStore>(loadChatSceneStates())

  if (typeof window !== 'undefined')
    onScopeDispose(chatProfile.onScenes(() => { store.value = loadChatSceneStates() }))

  function getSceneState(characterId: string, branchId = 'main'): ChatSceneState {
    return resolveChatSceneState(store.value, characterId, branchId)
  }

  function updateSceneState(characterId: string, patch: Partial<ChatSceneState>, branchId = 'main') {
    if (!characterId) return
    const current = getSceneState(characterId, branchId)
    const next = normalizeChatSceneState({ ...current, ...patch, updatedAt: Date.now() })
    const key = sceneStateKey(characterId, branchId)
    const nextStore = { ...store.value }
    if (!next.location && !next.outfit && !next.mood) {
      delete nextStore[key]
      if (branchId === 'main') delete nextStore[`${characterId}::main`]
    } else {
      nextStore[key] = next
      if (branchId === 'main' && nextStore[`${characterId}::main`]) delete nextStore[`${characterId}::main`]
    }
    store.value = nextStore
    saveChatSceneStates(nextStore)
  }

  function clearSceneState(characterId: string, branchId = 'main') {
    const key = sceneStateKey(characterId, branchId)
    const legacyMainKey = `${characterId}::main`
    if (!store.value[key] && !(branchId === 'main' && store.value[legacyMainKey])) return
    const nextStore = { ...store.value }
    delete nextStore[key]
    if (branchId === 'main') delete nextStore[legacyMainKey]
    store.value = nextStore
    saveChatSceneStates(nextStore)
  }

  function cloneSceneState(characterId: string, fromBranchId: string, toBranchId: string) {
    cloneStoredChatSceneState(characterId, fromBranchId, toBranchId)
    store.value = loadChatSceneStates()
  }

  return {
    sceneStates: store,
    getSceneState,
    updateSceneState,
    clearSceneState,
    cloneSceneState,
    extractStatusUpdate,
  }
}
