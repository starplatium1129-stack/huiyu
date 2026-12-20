import { deferredChatText, useChatUiFeedback } from '@/composables/chat/chatUiFeedback'
import { chatRoomCardsText } from '@/i18n/chatRoomCards'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { confirmAction } from '@/composables/useConfirm'
import { loadChatCards, announceChatCardsChanged, onChatCardsChanged, type ChatCard } from '@/utils/chatCards'
import { downloadBlob } from '@/utils/artworkDownload'
import { useChatRoomDismissGuard } from './chatWindowHelpers'
import {
  fetchChatCardExport,
  createChatCard,
  createEmptyCardDocument,
  deleteChatCard,
  fetchCatalogCharacterOptions,
  fetchChatCardDetail,
  fetchVoiceOptions,
  listChatCardSummaries,
  updateChatCard,
  type CardV2Document,
  type CardV2LoreEntry,
  type CatalogCharacterOption,
  type VoiceOption,
} from '@/utils/chatCardApi'

interface ChatCardManagerEmit {
  (e: 'close'): void
  (e: 'select-character', id: string): void
  (e: 'cards-changed'): void
  (e: 'notice', message: string, kind?: 'info' | 'warning' | 'error'): void
}

function normalizeDraftDocument(doc: CardV2Document): CardV2Document {
  const base = createEmptyCardDocument()
  const raw = doc?.data || ({} as CardV2Document['data'])
  return {
    spec: doc?.spec === 'chara_card_v3' ? 'chara_card_v3' : 'chara_card_v2',
    spec_version: doc?.spec_version || '2.0',
    data: {
      ...base.data,
      ...raw,
      alternate_greetings: Array.isArray(raw.alternate_greetings) ? [...raw.alternate_greetings] : [],
      character_book: raw.character_book
        ? {
            ...raw.character_book,
            entries: Array.isArray(raw.character_book.entries)
              ? raw.character_book.entries.map((entry: CardV2LoreEntry) => ({
                  ...entry,
                  keys: Array.isArray(entry.keys) ? [...entry.keys] : [],
                  secondary_keys: Array.isArray(entry.secondary_keys) ? [...entry.secondary_keys] : [],
                  position: entry.position === 'before_char' || entry.position === 'at_depth' ? entry.position : 'after_char',
                  enabled: entry.enabled !== false,
                }))
              : [],
          }
        : undefined,
      extensions: {
        ...(raw.extensions || {}),
        depth_prompt: raw.extensions?.depth_prompt
          ? { prompt: raw.extensions.depth_prompt.prompt || '', depth: raw.extensions.depth_prompt.depth ?? 1 }
          : { prompt: '', depth: 1 },
        huiyu: { ...(raw.extensions?.huiyu || {}) },
      },
    },
  }
}

const feedbackText = deferredChatText(chatRoomCardsText)

/** Owns SillyTavern Card v2/v3 listing, editing draft state, avatar previews, and CRUD mutations. */
export function useChatCardManager(emit: ChatCardManagerEmit, canEdit: () => boolean) {
  const mode = ref<'list' | 'edit'>('list')
  const search = ref('')
  const loading = ref(true)
  const loadError = useChatUiFeedback()
  const cards = ref<ChatCard[]>([])
  const catalogOptions = ref<CatalogCharacterOption[]>([])
  const voiceOptions = ref<VoiceOption[]>([])

  const openingId = ref('')
  const deletingId = ref('')
  const editingId = ref<string | null>(null)
  const draft = ref<CardV2Document>(createEmptyCardDocument())
  const saving = ref(false)
  const exporting = ref('')
  const saveError = useChatUiFeedback()
  let originalDraft = ''
  let refreshVersion = 0

  const avatarInputRef = ref<HTMLInputElement>()
  const pendingAvatarFile = ref<File | null>(null)
  const removeAvatarFlag = ref(false)
  const existingAvatarUrl = ref('')
  let objectAvatarUrl = ''

  const controller = new AbortController()
  onBeforeUnmount(() => {
    controller.abort()
    if (objectAvatarUrl) URL.revokeObjectURL(objectAvatarUrl)
  })

  const avatarPreviewUrl = computed(() => {
    if (removeAvatarFlag.value) return ''
    if (pendingAvatarFile.value && objectAvatarUrl) return objectAvatarUrl
    return existingAvatarUrl.value
  })

  const filteredCards = computed(() => {
    const q = search.value.trim().toLowerCase()
    if (!q) return cards.value
    return cards.value.filter(card =>
      card.name.toLowerCase().includes(q)
      || card.description.toLowerCase().includes(q)
      || (card.catalogId && card.catalogId.toLowerCase().includes(q))
      || (card.voiceId && card.voiceId.toLowerCase().includes(q)),
    )
  })

  const catalogSelectOptions = computed(() => [
    { value: '', label: chatRoomCardsText('cardNoArt') },
    ...catalogOptions.value.map(item => ({
      value: item.id,
      label: item.franchise ? `${item.name} · ${item.franchise}` : item.name,
    })),
  ])

  const voiceSelectOptions = computed(() => [
    { value: '', label: chatRoomCardsText('cardNoVoice') },
    ...voiceOptions.value.map(item => ({ value: item.id, label: `${item.label} (${item.id})` })),
  ])

  const huiyuCatalogId = computed({
    get: () => draft.value.data.extensions.huiyu?.character_id || '',
    set: (value: string) => {
      draft.value.data.extensions.huiyu ||= {}
      if (value) draft.value.data.extensions.huiyu.character_id = value
      else delete draft.value.data.extensions.huiyu.character_id
    },
  })

  const huiyuVoiceId = computed({
    get: () => draft.value.data.extensions.huiyu?.voice_id || '',
    set: (value: string) => {
      draft.value.data.extensions.huiyu ||= {}
      if (value) draft.value.data.extensions.huiyu.voice_id = value
      else delete draft.value.data.extensions.huiyu.voice_id
    },
  })

  const catalogBindingLabel = computed(() => huiyuCatalogId.value ? catalogNameOf(huiyuCatalogId.value) : chatRoomCardsText('cardNotLinked'))
  const voiceBindingLabel = computed(() => huiyuVoiceId.value ? voiceNameOf(huiyuVoiceId.value) : chatRoomCardsText('cardNotLinked'))

  const depthPromptText = computed({
    get: () => draft.value.data.extensions.depth_prompt?.prompt || '',
    set: (value: string) => {
      draft.value.data.extensions.depth_prompt ||= { prompt: '', depth: 1 }
      draft.value.data.extensions.depth_prompt.prompt = value
    },
  })

  const depthPromptDepth = computed({
    get: () => draft.value.data.extensions.depth_prompt?.depth ?? 1,
    set: (value: number) => {
      draft.value.data.extensions.depth_prompt ||= { prompt: '', depth: 1 }
      const clamped = Number.isFinite(value) ? Math.max(0, Math.min(16, Math.round(value))) : 1
      draft.value.data.extensions.depth_prompt.depth = clamped
    },
  })

  const cardLoreEntries = computed(() => draft.value.data.character_book?.entries || [])
  const entryKeys = new WeakMap<CardV2LoreEntry, number>()
  let nextEntryKey = 0
  function cardLoreKey(entry: CardV2LoreEntry) {
    let key = entryKeys.get(entry)
    if (key === undefined) {
      key = ++nextEntryKey
      entryKeys.set(entry, key)
    }
    return key
  }

  function catalogNameOf(id: string): string {
    return catalogOptions.value.find(item => item.id === id)?.name || id
  }

  function voiceNameOf(id: string): string {
    return voiceOptions.value.find(item => item.id === id)?.label || id
  }

  function addCardLore() {
    draft.value.data.character_book ||= { entries: [] }
    draft.value.data.character_book.entries.push({
      comment: '',
      keys: [],
      secondary_keys: [],
      content: '',
      enabled: true,
      position: 'after_char',
      insertion_order: 100,
      depth: 4,
    })
  }

  function removeCardLore(index: number) {
    draft.value.data.character_book?.entries.splice(index, 1)
  }

  function resetAvatarDraft(initialUrl = '') {
    if (objectAvatarUrl) {
      URL.revokeObjectURL(objectAvatarUrl)
      objectAvatarUrl = ''
    }
    pendingAvatarFile.value = null
    removeAvatarFlag.value = false
    existingAvatarUrl.value = initialUrl
  }

  function onPickAvatar(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    if (objectAvatarUrl) URL.revokeObjectURL(objectAvatarUrl)
    objectAvatarUrl = URL.createObjectURL(file)
    pendingAvatarFile.value = file
    removeAvatarFlag.value = false
  }

  function clearAvatar() {
    if (objectAvatarUrl) {
      URL.revokeObjectURL(objectAvatarUrl)
      objectAvatarUrl = ''
    }
    pendingAvatarFile.value = null
    existingAvatarUrl.value = ''
    removeAvatarFlag.value = true
  }

  async function refreshCards() {
    const version = ++refreshVersion
    loadError.value = ''
    try {
      const cardList = await listChatCardSummaries(controller.signal)
      if (controller.signal.aborted || version !== refreshVersion) return
      cards.value = cardList
    } catch (error) {
      if (!controller.signal.aborted && version === refreshVersion) {
        loadError.value = error instanceof Error ? error.message : feedbackText('cardListError')
      }
    } finally {
      if (version === refreshVersion) loading.value = false
    }
  }

  onMounted(() => {
    onChatCardsChanged(() => { void refreshCards() }, controller.signal)
    void refreshCards()
    void fetchCatalogCharacterOptions(controller.signal).then(options => {
      if (!controller.signal.aborted) catalogOptions.value = options
    }).catch(error => {
      if (!controller.signal.aborted) emit('notice', error instanceof Error ? error.message : chatRoomCardsText('cardCatalogError'), 'warning')
    })
    void fetchVoiceOptions(controller.signal).then(options => {
      if (!controller.signal.aborted) voiceOptions.value = options
    })
  })

  function startCreate() {
    if (!canEdit() || openingId.value) return
    editingId.value = null
    draft.value = createEmptyCardDocument()
    originalDraft = JSON.stringify(draft.value)
    saveError.value = ''
    resetAvatarDraft('')
    mode.value = 'edit'
  }

  async function startEdit(id: string) {
    if (!canEdit() || openingId.value) return
    openingId.value = id
    saveError.value = ''
    try {
      const detail = await fetchChatCardDetail(id, controller.signal)
      if (controller.signal.aborted || !canEdit()) return
      editingId.value = detail.id
      draft.value = normalizeDraftDocument(detail.document)
      originalDraft = JSON.stringify(draft.value)
      resetAvatarDraft(detail.summary.avatarUrl || '')
      mode.value = 'edit'
    } catch (error) {
      if (!controller.signal.aborted) {
        emit('notice', error instanceof Error ? error.message : chatRoomCardsText('cardDetailsError'), 'warning')
      }
    } finally {
      openingId.value = ''
    }
  }

  function showList() {
    mode.value = 'list'
    editingId.value = null
    saveError.value = ''
    resetAvatarDraft('')
  }

  async function canDiscardDraft() {
    if (saving.value) return false
    if (mode.value !== 'edit' || (!pendingAvatarFile.value && !removeAvatarFlag.value && originalDraft === JSON.stringify(draft.value))) return true
    return confirmAction({
      title: chatRoomCardsText('cardDiscardTitle'),
      message: chatRoomCardsText('cardDiscardBody'),
      confirmLabel: chatRoomCardsText('cardDiscard'),
      danger: true,
      signal: controller.signal,
    })
  }
  useChatRoomDismissGuard(canDiscardDraft)

  async function backToList() {
    if (await canDiscardDraft()) showList()
  }

  async function exportCard(card: ChatCard, format: 'json' | 'png') {
    if (exporting.value) return
    exporting.value = `${card.id}:${format}`
    try {
      const blob = await fetchChatCardExport(card.id, format, controller.signal)
      if (!controller.signal.aborted) downloadBlob(blob, `card-${card.id.slice(5, 17)}.${format}`)
    } catch (error) {
      if (!controller.signal.aborted) emit('notice', error instanceof Error ? error.message : chatRoomCardsText('cardExportError'), 'warning')
    } finally {
      exporting.value = ''
    }
  }

  function selectAndClose(id: string) {
    emit('select-character', id)
    emit('close')
  }

  async function saveCard() {
    if (!canEdit() || saving.value || !draft.value.data.name.trim()) return
    saving.value = true
    saveError.value = ''
    try {
      const payload = normalizeDraftDocument(draft.value)
      payload.data.alternate_greetings = payload.data.alternate_greetings.filter(item => Boolean(item.trim()))
      if (payload.data.character_book && !payload.data.character_book.entries.length) {
        delete payload.data.character_book
      }
      const saved = editingId.value
        ? await updateChatCard(editingId.value, payload, {
            avatarFile: pendingAvatarFile.value,
            removeAvatar: removeAvatarFlag.value,
            signal: controller.signal,
          })
        : await createChatCard(payload, pendingAvatarFile.value, controller.signal)
      if (!controller.signal.aborted) {
        const index = cards.value.findIndex(card => card.id === saved.id)
        refreshVersion++
        loading.value = false
        cards.value = index < 0 ? [...cards.value, saved] : cards.value.toSpliced(index, 1, saved)
        emit('notice', editingId.value ? chatRoomCardsText('cardUpdated', { name: saved.name }) : chatRoomCardsText('cardCreated', { name: saved.name }), 'info')
        showList()
      }
      await loadChatCards().catch(() => {})
      announceChatCardsChanged()
      emit('cards-changed')
    } catch (error) {
      if (!controller.signal.aborted) {
        saveError.value = error instanceof Error ? error.message : feedbackText('cardSaveError')
      }
    } finally {
      saving.value = false
    }
  }

  async function requestDelete(card: ChatCard) {
    if (!canEdit() || deletingId.value) return
    const isCatalog = card.source === 'catalog'
    const confirmed = await confirmAction({
      title: isCatalog ? chatRoomCardsText('cardResetTitle', { name: card.name }) : chatRoomCardsText('cardDeleteTitle', { name: card.name }),
      message: isCatalog
        ? chatRoomCardsText('cardResetBody')
        : chatRoomCardsText('cardDeleteBody'),
      confirmLabel: isCatalog ? chatRoomCardsText('cardReset') : chatRoomCardsText('cardDeleteAction'),
      danger: true,
    })
    if (!confirmed || !canEdit() || controller.signal.aborted || deletingId.value) return
    deletingId.value = card.id
    try {
      const res = await deleteChatCard(card.id, controller.signal)
      if (!controller.signal.aborted && !res.restoredCatalog) {
        refreshVersion++
        loading.value = false
        cards.value = cards.value.filter(entry => entry.id !== card.id)
      }
      await loadChatCards().catch(() => {})
      announceChatCardsChanged()
      emit('cards-changed')
      emit('notice', res.restoredCatalog ? chatRoomCardsText('cardRestored', { name: card.name }) : chatRoomCardsText('cardDeleted', { name: card.name }), 'info')
    } catch (error) {
      if (!controller.signal.aborted) {
        emit('notice', error instanceof Error ? error.message : chatRoomCardsText('cardFailed'), 'warning')
      }
    } finally {
      deletingId.value = ''
    }
  }

  return {
    mode,
    search,
    loading,
    loadError,
    openingId,
    deletingId,
    editingId,
    draft,
    saving,
    exporting,
    saveError,
    avatarInputRef,
    avatarPreviewUrl,
    filteredCards,
    catalogSelectOptions,
    voiceSelectOptions,
    huiyuCatalogId,
    huiyuVoiceId,
    catalogBindingLabel,
    voiceBindingLabel,
    depthPromptText,
    depthPromptDepth,
    cardLoreEntries,
    cardLoreKey,
    exportCard,
    catalogNameOf,
    voiceNameOf,
    addCardLore,
    removeCardLore,
    onPickAvatar,
    clearAvatar,
    startCreate,
    startEdit,
    backToList,
    selectAndClose,
    saveCard,
    requestDelete,
  }
}
