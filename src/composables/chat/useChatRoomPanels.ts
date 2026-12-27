import { computed, nextTick, onScopeDispose, provide, ref, shallowRef, watch, type Ref } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { isBackdropClick, useFluidDialog } from '@/composables/useFluidDialog'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { artworkRepository } from '@/storage/artworkRepository'
import { chatProfile } from '@/storage/chatProfile'
import { isRuntimeResultPath } from '@/application/artwork/taskResultIdentity'
import { CHAT_ROOM_BG_KEY } from '@/utils/storageKeys'
import {
  clearChatRoomBackground, loadChatRoomBackgrounds, setChatRoomBackground,
  updateChatRoomBackground, type ChatRoomBackgroundEntry, type ChatRoomBackgroundStore,
  type ChatUserProfile,
} from '@/storage/chatPreferences'
import type { CompanionChatImage } from '@/types/companion'
import type { ChatMessage } from './chatStorageState'
import { chatRoomDismissGuardKey, useConversationReading, type ChatRoomDismissGuard } from './chatWindowHelpers'
import { tComposablesChat } from '@/i18n/composablesChat'

type RoomPanel = 'archive' | 'memory' | 'profile' | 'rp' | 'sprites' | 'cards' | 'lorebooks' | 'voice' | 'settings'

// The local boundary mounts portal controls in the visible dialog and owns import recovery.
export const loadChatModelControls = () => import('@/components/ChatModelControls.vue')
export const loadChatApiSettings = () => import('@/components/ChatApiSettings.vue')
export const loadSpeechInputSettings = () => import('@/components/SpeechInputSettings.vue')
export const loadSpeechPopover = () => import('@/components/ui/StudioPopover.vue')
export const loadChatReadingControls = () => import('@/components/ChatReadingControls.vue')

// These panels mount only after a menu action; load their component CSS then too.
export const roomToolLoaders = {
  archive: () => import('@/components/ChatArchivePanel.vue'),
  profile: () => import('@/components/ChatUserProfilePanel.vue'),
  memory: () => import('@/components/ChatMemoryPanel.vue'),
  cards: () => import('@/components/ChatCardManagerPanel.vue'),
  lorebooks: () => import('@/components/ChatLorebookPanel.vue'),
  rp: () => import('@/components/ChatRpPanel.vue'),
  sprites: () => import('@/components/ChatCardSpritesPanel.vue'),
  voice: () => import('@/components/ChatVoiceConfigPanel.vue'),
}

export const roomPanelLabels: Record<RoomPanel, string> = {
  get archive() { return tComposablesChat('panelArchive') },
  get memory() { return tComposablesChat('panelMemory') },
  get profile() { return tComposablesChat('panelProfile') },
  get rp() { return tComposablesChat('panelRp') },
  get sprites() { return tComposablesChat('panelSprites') },
  get cards() { return tComposablesChat('panelCards') },
  get lorebooks() { return tComposablesChat('panelLorebooks') },
  get voice() { return tComposablesChat('panelVoice') },
  get settings() { return tComposablesChat('panelSettings') },
}

interface UseChatRoomPanelsOptions {
  apiSettingsOpen: Ref<boolean>
  cardImportPending: Readonly<Ref<boolean>>
  updateUserProfile: (profile: ChatUserProfile) => Promise<boolean>
}

/** Owns room tool dialog lifecycle, resize-aware speech popover focus, and panel routing. */
export function useChatRoomPanels(options: UseChatRoomPanelsOptions) {
  const { apiSettingsOpen, cardImportPending, updateUserProfile } = options
  let speechOpenRef: Ref<boolean> | null = null

  const roomPanel = ref<RoomPanel | null>(null)
  const roomPanelGeneration = ref(0)
  let roomPanelClosing = false
  let dismissGuard: ChatRoomDismissGuard | undefined
  let confirmingDismiss = false
  provide(chatRoomDismissGuardKey, guard => {
    dismissGuard = guard
    return () => { if (dismissGuard === guard) dismissGuard = undefined }
  })
  const roomPanelDialog = ref<HTMLDialogElement | null>(null)
  const roomPanelMotion = useFluidDialog(roomPanelDialog)

  useResizeObserver(roomPanelDialog, () => {
    if (!speechOpenRef?.value) return
    const dialog = roomPanelDialog.value
    const popover = dialog?.querySelector<HTMLElement>('.chat-speech-settings')
    const trigger = dialog?.querySelector<HTMLElement>('.room-settings-voice [aria-haspopup="dialog"]')
    const body = trigger?.closest<HTMLElement>('.room-tool-body')
    if (!trigger || !body || (document.activeElement !== document.body && !popover?.contains(document.activeElement))) return
    const bounds = body.getBoundingClientRect(), anchor = trigger.getBoundingClientRect()
    if (anchor.top >= bounds.top && anchor.bottom <= bounds.bottom) return
    // Keep the draft mounted when a smaller viewport clips Reka's anchor.
    trigger.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    trigger.focus({ preventScroll: true })
  }, { box: 'border-box' })

  async function focusRoomPanel() {
    const generation = roomPanelGeneration.value
    await nextTick()
    const dialog = roomPanelDialog.value, active = document.activeElement
    if (!dialog?.open || roomPanelClosing || !roomPanel.value || generation !== roomPanelGeneration.value) return
    // Loading removes its close button on resolve; preserve focus already moved into the ready panel or a nested portal.
    if (active && active !== document.body && active !== dialog && active !== dialog.querySelector('.room-panel-content > .async-panel')) return
    dialog.querySelector<HTMLElement>('.room-panel-content button')?.focus({ preventScroll: true })
  }

  async function openRoomPanel(panel: RoomPanel) {
    roomPanelClosing = false
    const generation = ++roomPanelGeneration.value
    roomPanel.value = panel
    await nextTick()
    if (roomPanelClosing || roomPanel.value !== panel || generation !== roomPanelGeneration.value) return
    roomPanelMotion.open(document.querySelector<HTMLElement>(panel === 'settings' ? '.chat-settings-trigger' : panel === 'rp' ? '.room-rp-trigger' : '.chat-more-trigger'))
    void focusRoomPanel()
  }

  function clearRoomPanel() {
    roomPanel.value = null
    apiSettingsOpen.value = false
    if (speechOpenRef) speechOpenRef.value = false
  }

  async function closeRoomPanel() {
    if (roomPanelClosing || confirmingDismiss) return
    if (dismissGuard) {
      const generation = roomPanelGeneration.value
      confirmingDismiss = true
      try {
        if (!await dismissGuard() || generation !== roomPanelGeneration.value) return
      } finally {
        confirmingDismiss = false
      }
    }
    roomPanelClosing = true
    if (speechOpenRef) speechOpenRef.value = false
    roomPanelMotion.close(clearRoomPanel)
  }

  function onRoomPanelClosed() {
    if (!roomPanelDialog.value?.open) clearRoomPanel()
  }

  function closeRoomPanelFromBackdrop(event: MouseEvent) {
    if (isBackdropClick(event, roomPanelDialog.value)) void closeRoomPanel()
  }

  async function onUserProfileSave(profile: ChatUserProfile): Promise<boolean> {
    const generation = roomPanelGeneration.value
    return await updateUserProfile(profile) && generation === roomPanelGeneration.value && !roomPanelClosing && roomPanel.value === 'profile'
  }

  watch(cardImportPending, importing => {
    if (importing && roomPanel.value === 'settings') void closeRoomPanel()
  })

  function bindSpeechSettingsOpen(speechRef: Ref<boolean>) {
    speechOpenRef = speechRef
    watch([apiSettingsOpen, speechRef], ([api, speech]) => {
      if ((api || speech) && !roomPanelClosing && roomPanel.value !== 'settings') void openRoomPanel('settings')
    }, { immediate: true })
  }

  async function focusSpeechPopover(event: Event) {
    event.preventDefault()
    const opener = document.activeElement
    await nextTick()
    const panel = document.querySelector<HTMLElement>('.chat-speech-settings')
    if (!speechOpenRef?.value || !panel || (document.activeElement !== opener && !panel.contains(document.activeElement))) return
    ;(panel.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)') || panel).focus({ preventScroll: true })
  }

  function returnSpeechFocus(event: Event) {
    const dialog = roomPanelDialog.value, active = document.activeElement
    if (!dialog?.open || (active !== document.body && !active?.closest('.chat-speech-settings'))) return
    const trigger = dialog.querySelector<HTMLElement>('.room-settings-voice [aria-haspopup="dialog"]')
    if (trigger) { event.preventDefault(); trigger.focus({ preventScroll: true }) }
  }

  function focusSpeechSettings() {
    const panel = document.querySelector<HTMLElement>('.chat-speech-settings')
    // An uncached editor arrives after Reka focuses the empty popover. Preserve
    // any focus the user has moved elsewhere while it was loading.
    if (speechOpenRef?.value && (panel === document.activeElement || panel?.querySelector(':scope > .async-panel') === document.activeElement))
      panel?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)')?.focus({ preventScroll: true })
  }

  return {
    roomPanel,
    roomPanelGeneration,
    roomPanelLabels,
    roomPanelDialog,
    focusRoomPanel,
    openRoomPanel,
    closeRoomPanel,
    onRoomPanelClosed,
    closeRoomPanelFromBackdrop,
    onUserProfileSave,
    focusSpeechPopover,
    returnSpeechFocus,
    focusSpeechSettings,
    bindSpeechSettingsOpen,
  }
}

const HISTORY_WINDOW_SIZE = 120
const HISTORY_PAGE_SIZE = 60

/** Bound mounted rows without trimming the conversation used by export or story edits. */
export function useChatHistoryWindow(element: Ref<HTMLElement | undefined | null>, messages: Ref<ChatMessage[]>, context: Ref<string>, streamingMid: Ref<string>) {
  const fixedStart = ref<number | null>(null)
  const tailStart = computed(() => Math.max(0, messages.value.length - HISTORY_WINDOW_SIZE))
  const start = computed(() => Math.min(fixedStart.value ?? tailStart.value, tailStart.value))
  const visibleMessages = computed(() => messages.value.slice(start.value, start.value + HISTORY_WINDOW_SIZE))
  const hasEarlier = computed(() => start.value > 0)
  const hasLater = computed(() => start.value + HISTORY_WINDOW_SIZE < messages.value.length)
  // The room observes both boxes below, gated by the active history page.
  const reading = useConversationReading(element, () => messages.value.length > 0, context, 6, { observeResize: false })
  const showLatest = computed(() => hasLater.value || reading.showLatest.value)
  const historyContent = ref<HTMLElement>()
  const historyAnchor = ref('')
  useResizeObserver([element, historyContent], () => {
    if (!hasLater.value) reading.scheduleFollow()
  })

  // Remember the visible history once, not once per token. Loading an older page,
  // editing or removing a message must not look like a new incoming reply.
  const paused = shallowRef<{ known: Set<string>; streaming: string; length: number }>()
  watch(showLatest, away => {
    paused.value = away ? {
      known: new Set(messages.value.map(message => message.replyId || message.mid)),
      streaming: streamingMid.value, length: messages.value.at(-1)?.content.length || 0,
    } : undefined
  }, { flush: 'sync' })
  const hasNewReply = computed(() => {
    if (!paused.value) return false
    const last = messages.value.at(-1)
    if (last?.role !== 'assistant' || !last.content && !last.images?.length && !last.drawingBatchId) return false
    return !paused.value.known.has(last.replyId || last.mid)
      || last.mid === paused.value.streaming && last.content.length > paused.value.length
  })
  const paging = ref(false)
  let generation = 0
  watch(reading.following, following => {
    if (!following && fixedStart.value === null) fixedStart.value = start.value
    else if (following && !hasLater.value) fixedStart.value = null
  }, { flush: 'sync' })
  watch(context, () => { generation++; fixedStart.value = null; paging.value = false; historyAnchor.value = '' }, { flush: 'sync' })
  onScopeDispose(() => { generation++ })

  // Persisting a completed turn can archive the two oldest messages and remove
  // the earlier-page button. Virtual rows opt out of native scroll anchoring;
  // keep the reader's bubble stationary when that control changes above it.
  watch(hasEarlier, async () => {
    const el = element.value, revision = generation
    if (!el || paging.value || reading.following.value) return
    const top = el.getBoundingClientRect().top
    const anchor = [...el.querySelectorAll<HTMLElement>('[data-mid]')].find(row => row.getBoundingClientRect().bottom > top)
    if (!anchor) return
    const offset = anchor.getBoundingClientRect().top - top
    await nextTick()
    if (revision !== generation || element.value !== el || !anchor.isConnected || reading.following.value || paging.value) return
    const delta = anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - offset
    if (delta) el.scrollTo({ top: el.scrollTop + delta, behavior: 'instant' })
  })

  async function latest() {
    generation++
    paging.value = false
    historyAnchor.value = ''
    fixedStart.value = null
    await reading.latest()
  }

  function jumpToLatest() {
    element.value?.focus({ preventScroll: true })
    void latest()
  }

  async function page(direction: -1 | 1) {
    const el = element.value
    if (!el || paging.value) return
    const nextStart = Math.max(0, Math.min(tailStart.value, start.value + direction * HISTORY_PAGE_SIZE))
    if (nextStart === start.value) return
    const revision = ++generation
    const retained = new Set(messages.value.slice(nextStart, nextStart + HISTORY_WINDOW_SIZE).map(message => message.mid))
    const rows = [...el.querySelectorAll<HTMLElement>('[data-mid]')].filter(row => retained.has(row.dataset.mid || ''))
    const top = el.getBoundingClientRect().top
    const anchor = rows.find(row => row.getBoundingClientRect().bottom > top) || rows.at(-1)
    // Keep the overlapping measured row mounted while its logical index moves by a page.
    historyAnchor.value = anchor?.closest<HTMLElement>('[data-virtual-key]')?.dataset.virtualKey ?? ''
    const offset = anchor?.getBoundingClientRect().top
    const active = document.activeElement
    paging.value = true
    reading.pause()
    fixedStart.value = nextStart
    await nextTick()
    if (revision !== generation || element.value !== el) return
    if (anchor?.isConnected && offset !== undefined) el.scrollTo({ top: el.scrollTop + anchor.getBoundingClientRect().top - offset, behavior: 'instant' })
    paging.value = false
    await nextTick()
    if (revision !== generation || element.value !== el) return
    if (active instanceof HTMLElement && (!active.isConnected || document.activeElement === document.body)) {
      (active.isConnected ? active : anchor)?.focus({ preventScroll: true })
    }
    // Keep this one anchor until the next page/jump. Native scroll events may
    // reach the virtualizer one frame after this correction.
  }

  return { visibleMessages, hasEarlier, hasLater, paging, latest,
    historyContent, historyAnchor, showLatest, hasNewReply, jumpToLatest,
    loadEarlier: () => page(-1), loadLater: () => page(1) }
}

export function useChatCardImport(allowed: () => boolean, active: () => string, select: (id: string) => void,
  notice: (text: string, kind: string, timeout?: number) => void) {
  const pending = ref(false), progress = ref('')
  const failures = ref<string[]>([])
  let operation: AbortController | undefined
  let disposed = false
  onScopeDispose(() => { disposed = true; operation?.abort() })

  async function importFiles(files: File[]) {
    if (!allowed() || pending.value || !files.length) return
    const controller = new AbortController(), original = active()
    const owner = runtimeResourceIdentity()
    operation = controller
    pending.value = true
    failures.value = []
    let first = '', count = 0
    const failed: string[] = []
    try {
      const { importChatCard, announceChatCardsChanged } = await import('@/utils/chatCards')
      for (const [i, file] of files.entries()) {
        if (controller.signal.aborted || owner !== runtimeResourceIdentity()) break
        progress.value = tComposablesChat('importingCardProgress', { current: i + 1, total: files.length, name: file.name })
        try {
          if (!/\.(png|json)$/i.test(file.name)) throw new Error(tComposablesChat('selectPngOrJsonCard'))
          const limit = /\.png$/i.test(file.name) ? 16 : 1
          if (!file.size || file.size > limit * 1024 * 1024) throw new Error(tComposablesChat('fileSizeLimitMib', { limit }))
          const id = await importChatCard(file, AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]))
          first ||= id
          count++
        } catch (error) {
          if (controller.signal.aborted) break
          failed.push(`${file.name}（${error instanceof Error ? error.message : tComposablesChat('readFailedShort')}）`)
        }
      }
      if (owner !== runtimeResourceIdentity()) {
        if (!disposed) notice(tComposablesChat('workspaceSwitchedStopImport'), 'info')
        return
      }
      if (count) announceChatCardsChanged()
      if (disposed) return
      if (first && active() === original && allowed() && !controller.signal.aborted) select(first)
      const summary = controller.signal.aborted ? tComposablesChat('stoppedImportedCardsCount', { count }) : tComposablesChat('importedCardsCount', { count })
      failures.value = failed
      notice(failed.length ? tComposablesChat('importedCardsWithFailures', { summary, failed: failed.length }) : summary, failed.length ? 'warning' : 'info', failed.length ? 0 : 4000)
    } catch (error) {
      if (!disposed) notice(error instanceof Error ? error.message : tComposablesChat('importFailedRetry'), 'error')
    } finally {
      operation = undefined
      pending.value = false
      progress.value = ''
    }
  }
  function choose(event: Event) {
    const input = event.currentTarget as HTMLInputElement
    const files = Array.from(input.files || [])
    input.value = ''
    void importFiles(files)
  }
  function dragOver(event: DragEvent) {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    event.dataTransfer.dropEffect = allowed() && !pending.value ? 'copy' : 'none'
  }
  function drop(event: DragEvent) {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    void importFiles(Array.from(event.dataTransfer.files))
  }
  return { pending, progress, failures, choose, dragOver, drop, importFiles, cancel: () => operation?.abort() }
}

export function useChatRoomBackground(activeChar: Ref<string>) {
  const store = ref<ChatRoomBackgroundStore>(loadChatRoomBackgrounds())
  const imageUrl = ref('')
  const imageMissing = ref(false)
  let activeObjectUrl = ''
  let resolverController: AbortController | null = null
  let disposed = false

  const entry = computed<ChatRoomBackgroundEntry | null>(() => store.value[activeChar.value] || null)

  function releaseUrl() {
    if (activeObjectUrl) {
      URL.revokeObjectURL(activeObjectUrl)
      activeObjectUrl = ''
    }
    imageUrl.value = ''
  }

  async function resolveCurrentUrl() {
    resolverController?.abort()
    const current = entry.value
    if (!current || !current.enabled) {
      imageMissing.value = false
      releaseUrl()
      return
    }
    const controller = new AbortController()
    resolverController = controller
    const image = current.image
    try {
      const id = image.imageId || (/^(?:image-|img_|task-)/.test(image.path) ? image.path : '')
      let blob = id ? await artworkRepository.getImage(id, controller.signal).catch(() => null) : null
      if (controller.signal.aborted || disposed) return
      if (!blob && isRuntimeResultPath(image.path)) {
        blob = await import('@/api/runtimeTasks').then(api => api.fetchRuntimeResult(image.path, controller.signal)).catch(() => null)
      }
      if (controller.signal.aborted || disposed) return
      if (blob && blob.size && blob.type.startsWith('image/')) {
        const nextUrl = URL.createObjectURL(blob)
        releaseUrl()
        activeObjectUrl = nextUrl
        imageUrl.value = nextUrl
        imageMissing.value = false
        return
      }
      const thumb = id ? await artworkRepository.getThumbnail(id).catch(() => null) : null
      if (controller.signal.aborted || disposed) return
      releaseUrl()
      if (thumb?.startsWith('data:image/')) {
        imageUrl.value = thumb
        imageMissing.value = false
      } else {
        imageUrl.value = ''
        imageMissing.value = true
      }
    } catch {
      if (!controller.signal.aborted && !disposed) {
        releaseUrl()
        imageMissing.value = true
      }
    }
  }

  watch(
    [activeChar, () => entry.value?.enabled, () => entry.value?.image?.imageId, () => entry.value?.image?.path],
    () => { void resolveCurrentUrl() },
    { immediate: true },
  )

  function refreshStore() {
    store.value = loadChatRoomBackgrounds()
  }

  function onStorage(event: StorageEvent) {
    if (event.key === null || event.key === CHAT_ROOM_BG_KEY) {
      refreshStore()
    }
  }

  const unsubscribeProfile = chatProfile.onRoomBackground(refreshStore)
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage)
  }

  onScopeDispose(() => {
    disposed = true
    resolverController?.abort()
    releaseUrl()
    unsubscribeProfile()
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
  })

  async function confirmPersistence(): Promise<boolean> {
    try {
      await chatProfile.flush()
      refreshStore()
      return true
    } catch {
      refreshStore()
      return false
    }
  }

  async function setBackground(image: CompanionChatImage, characterId = activeChar.value): Promise<boolean> {
    const { saved } = setChatRoomBackground(characterId, image)
    refreshStore()
    if (!saved) return false
    const confirmed = await confirmPersistence()
    return confirmed && Boolean(store.value[characterId])
  }

  async function setOpacity(opacity: number, characterId = activeChar.value): Promise<boolean> {
    const saved = updateChatRoomBackground(characterId, { opacity })
    refreshStore()
    if (!saved) return false
    return confirmPersistence()
  }

  async function setEnabled(enabled: boolean, characterId = activeChar.value): Promise<boolean> {
    const saved = updateChatRoomBackground(characterId, { enabled })
    refreshStore()
    if (!saved) return false
    return confirmPersistence()
  }

  async function clearBackground(characterId = activeChar.value): Promise<boolean> {
    const saved = clearChatRoomBackground(characterId)
    refreshStore()
    if (!saved) return false
    const confirmed = await confirmPersistence()
    return confirmed && !store.value[characterId]
  }

  function isCurrentBackground(image: CompanionChatImage | null | undefined, characterId = activeChar.value): boolean {
    const current = store.value[characterId]
    if (!current || !image) return false
    if (current.image.imageId && image.imageId && current.image.imageId === image.imageId) return true
    if (current.image.taskId && image.taskId && current.image.taskId === image.taskId) return true
    return Boolean(current.image.path && image.path && current.image.path === image.path)
  }

  return {
    entry,
    imageUrl,
    imageMissing,
    isCurrentBackground,
    setBackground,
    setOpacity,
    setEnabled,
    clearBackground,
  }
}
