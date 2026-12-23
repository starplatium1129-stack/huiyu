import { confirmAction } from './useConfirm'
import type { CompanionScreenTarget } from '@/types/companion'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { maintenanceFrozen, registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { onMounted, onUnmounted, ref, watch, type Ref, onDeactivated, shallowRef } from 'vue'
import type { CompanionDesktopBridge } from '@/types/desktop'
import type { ImportSourceFile, localImageImportStatus as LocalImageImportStatusFn } from '@/utils/desktopImport'
import { imageMediaSession } from '../platform/imageMediaSession'
import { onDesktopRuntime } from '../platform/desktop/runtime'
import { tComposablesCompanion } from '@/i18n/composablesCompanion'

type LocalImageImportStatus = ReturnType<typeof LocalImageImportStatusFn>
const EMPTY_IMPORT_STATUS: LocalImageImportStatus = { items: [], error: '', busy: false }
const loadDesktopImport = () => import('@/utils/desktopImport')

function useLocalImageImportRecovery(onSaved: () => void) {
  const status = shallowRef<LocalImageImportStatus>(EMPTY_IMPORT_STATUS)
  const input = ref<HTMLInputElement>()
  const workingId = ref('')
  const feedback = ref('')
  let alive = true
  let action: AbortController | undefined
  let selection: { id: string; invalid: boolean; stop(): void } | undefined
  let stopWatcher: (() => void) | undefined
  let readStatus: (() => LocalImageImportStatus) | undefined
  const refresh = () => { if (readStatus) status.value = readStatus() }
  const bindInput = (value: HTMLInputElement | undefined) => { input.value = value }
  onMounted(() => {
    void loadDesktopImport().then(({ localImageImportStatus, watchLocalImageImports }) => {
      if (!alive) return
      readStatus = localImageImportStatus
      status.value = localImageImportStatus()
      stopWatcher = watchLocalImageImports(refresh)
    }).catch(() => {})
  })
  async function resolve(id: string, kind: 'save' | 'abort', file?: Blob) {
    if (workingId.value || status.value.busy) return
    workingId.value = id; feedback.value = ''
    const controller = new AbortController(), session = imageMediaSession()
    action = controller
    const stopRuntime = onDesktopRuntime(() => { if (imageMediaSession() !== session) controller.abort() })
    try {
      if (kind === 'abort' && !await confirmAction({ title: tComposablesCompanion('cciDismissTitle'),
        message: tComposablesCompanion('cciDismissBody'),
        confirmLabel: tComposablesCompanion('cciDismissConfirm'), signal: controller.signal })) return
      if (controller.signal.aborted) return
      const { retryLocalImageImport, endLocalImageImport, localImageImportStatus } = await loadDesktopImport()
      readStatus = localImageImportStatus
      if (!alive || controller.signal.aborted) return
      const outcome = await (kind === 'save' ? retryLocalImageImport(id, file) : endLocalImageImport(id))
      if (!alive || controller.signal.aborted) return
      if (outcome === 'saved') { feedback.value = tComposablesCompanion('cciConfirmedNoDup'); onSaved() }
      else if (outcome === 'superseded') feedback.value = tComposablesCompanion('cciChangedDismissed')
      else feedback.value = outcome === 'not-live' ? tComposablesCompanion('cciDeletedDismissed') : tComposablesCompanion('cciTerminatedDismissed')
    } catch (error) {
      if (alive) feedback.value = error instanceof Error ? error.message : tComposablesCompanion('cciPendingKept')
    } finally { stopRuntime(); action = undefined; workingId.value = ''; if (alive) refresh() }
  }
  const retry = (id: string, file?: Blob) => resolve(id, 'save', file)
  const end = (id: string) => resolve(id, 'abort')
  function selectOriginal(id: string) {
    if (workingId.value || status.value.busy) return
    selection?.stop()
    const session = imageMediaSession()
    const selected = { id, invalid: false, stop: () => {} }
    selection = selected
    selected.stop = onDesktopRuntime(() => { if (imageMediaSession() !== session) selected.invalid = true })
    input.value?.click()
  }
  function selectedOriginal() {
    const selected = selection, file = input.value?.files?.[0]
    if (input.value) input.value.value = ''
    selection = undefined; selected?.stop()
    if (!selected || !file) return
    if (selected.invalid) { feedback.value = tComposablesCompanion('cciConnectionChangedRetry'); return }
    void retry(selected.id, file)
  }
  function cancelInteraction() {
    // Close only the UI-owned confirmation/chooser. Accepted saves keep their owner.
    action?.abort()
    if (selection) { selection.invalid = true; selection.stop() }
  }
  onDeactivated(cancelInteraction)
  onUnmounted(() => { alive = false; cancelInteraction(); stopWatcher?.() })
  return { status, bindInput, workingId, feedback, refresh, retry, end, selectOriginal, selectedOriginal, cancelInteraction }
}
export type LocalImageImportRecovery = ReturnType<typeof useLocalImageImportRecovery>

interface CompanionClipboardImportDeps {
  activeChar: Ref<string>
  desktopBridge?: CompanionDesktopBridge
  currentCharacterName: () => string
  /** 带台词轮转的「回来」问候入队（useCompanionBehaviorRuntime.noteReturn）。 */
  noteReturn: (pickLine: (offset: number) => string) => void
  /** 固定话术入队（不轮转台词序号）。 */
  noteReturnPlain: (line: string) => void
  inputText: Ref<string>
  /** 文本卡片「发给角色」落草稿（storage.setDraft）。 */
  persistDraft: (text: string) => void
  scrollChatToBottom: () => void
  handleSend: (text?: string, imageUrl?: string) => unknown
  screenTarget: Ref<CompanionScreenTarget | null>
  sendScreen: (text: string, imageUrl: string, target: CompanionScreenTarget, signal: AbortSignal) => Promise<void>
  busy: Ref<boolean>
  chatReady: Ref<boolean>
  listenClipboard?: boolean
  importOnDrop?: boolean
  isActive?: () => boolean
  onError?: (message: string) => void
}

interface ClipboardCard {
  kind: 'image' | 'text'
  imageBlob?: Blob
  previewUrl?: string
  text?: string
  saving?: boolean
  error?: string
  importId?: string
}

/**
 * 陪伴页「剪贴板 + 本地导入 + 看屏检视」簇（2026-08-22 自 CompanionView 下沉）。
 *
 * 桌面端剪贴板监听（图/文）→ 20s 自动消隐的浮卡：图片可入作品册或交给
 * 角色看图说话，文本可发给角色；窗口拖拽/隐藏 file input 走同一条
 * importLocalImages 入册路径。「看屏幕」按钮捕获屏幕帧送角色检视。
 * 剪贴板订阅、拖拽监听与浮卡计时器的生命周期由本 composable 自持。
 */
export function useCompanionClipboardImport(deps: CompanionClipboardImportDeps) {
  const { activeChar, desktopBridge } = deps

  const importInputRef = ref<HTMLInputElement>()
  const clipboardCard = ref<ClipboardCard | null>(null)
  const capturingScreen = ref(false)
  let clipboardCardTimer = 0
  let clipboardImageSubscription: number | undefined
  let clipboardTextSubscription: number | undefined
  let importBusy = false
  let alive = true
  let characterRevision = 0
  let captureController: AbortController | null = null
  let inspectionController: AbortController | null = null
  let picker: { invalid: boolean; stop(): void } | undefined
  const importRecovery = useLocalImageImportRecovery(() => {
    if (!alive) return
    deps.noteReturnPlain(tComposablesCompanion('cciAlreadyImported'))
  })
  const active = () => alive && (deps.isActive?.() ?? true)
  function importFeedbackAccess() {
    const session = imageMediaSession()
    let current = true
    const stop = onDesktopRuntime(() => { if (imageMediaSession() !== session) current = false })
    return { current: () => alive && current, stop }
  }
  watch(activeChar, () => { characterRevision += 1; cancelCapture(); dismissClipboardCard() }, { flush: 'sync' })

  function showClipboardCard(card: ClipboardCard) {
    dismissClipboardCard()
    clipboardCard.value = card
    clearTimeout(clipboardCardTimer)
    clipboardCardTimer = window.setTimeout(dismissClipboardCard, 20_000) as unknown as number
  }

  function clipboardPngBlob(png: Uint8Array | number[]): Blob | null {
    if (!png.length || png.length > 15 * 1024 * 1024) { deps.onError?.(tComposablesCompanion('cciClipboardTooLarge')); return null }
    try {
      const copy = png instanceof Uint8Array ? new Uint8Array(png) : new Uint8Array(png)
      return new Blob([copy.buffer as ArrayBuffer], { type: 'image/png' })
    } catch {
      return null
    }
  }

  function onClipboardImage(png: Uint8Array | number[]) {
    if (!active()) return
    const blob = clipboardPngBlob(png)
    if (!blob) return
    try {
      const previewUrl = URL.createObjectURL(blob)
      showClipboardCard({ kind: 'image', imageBlob: blob, previewUrl })
    } catch { /* 大图/内存异常时忽略 */ }
  }

  function onClipboardText(text: string) {
    if (!active() || !text.trim()) return
    showClipboardCard({ kind: 'text', text: text.slice(0, 1200), ...(text.length > 1200 ? { error: tComposablesCompanion('cciTruncated1200') } : {}) })
  }

  function dismissClipboardCard() {
    inspectionController?.abort(); inspectionController = null
    clearTimeout(clipboardCardTimer)
    if (clipboardCard.value?.previewUrl) URL.revokeObjectURL(clipboardCard.value.previewUrl)
    clipboardCard.value = null
  }

  async function acceptClipboardCard() {
    const card = clipboardCard.value
    if (!alive || !card || card.saving) return
    if (card.kind === 'image' && card.imageBlob) {
      const blob = card.imageBlob
      clearTimeout(clipboardCardTimer)
      if (!blob) { card.error = tComposablesCompanion('cciImageUnreadable'); return }
      card.saving = true; card.error = ''
      const feedback = importFeedbackAccess()
      try {
        const extension = blob.type === 'image/jpeg' ? 'jpg' : blob.type === 'image/webp' ? 'webp' : 'png'
        let imported = 0
        const { importLocalImages, retryLocalImageImport } = await loadDesktopImport()
        if (card.importId) {
          const outcome = await retryLocalImageImport(card.importId, blob)
          if (outcome !== 'saved') {
            if (clipboardCard.value === card) dismissClipboardCard()
            if (feedback.current()) deps.noteReturnPlain(tComposablesCompanion('cciOriginalEnded'))
            return
          }
          imported = 1
        }
        else {
          const result = await importLocalImages([{ name: tComposablesCompanion('cciClipboardFilename', { timestamp: Date.now(), extension }), size: blob.size, type: blob.type, blob }])
          imported = result.imported
          card.importId = result.pending[0]
        }
        if (!feedback.current()) return
        if (imported > 0) {
          if (clipboardCard.value === card) dismissClipboardCard()
          deps.noteReturnPlain(tComposablesCompanion('cciClipboardSavedLine'))
          if (desktopBridge) desktopBridge.notify(deps.currentCharacterName(), tComposablesCompanion('cciSavedNotify'))
        } else if (clipboardCard.value === card) card.error = card.importId ? tComposablesCompanion('cciPendingResumeHint') : tComposablesCompanion('cciImportFailedCheck')
      } catch (error) {
        if (alive && clipboardCard.value === card) card.error = error instanceof Error ? error.message : tComposablesCompanion('cciUnconfirmedResume')
      } finally { feedback.stop(); if (clipboardCard.value === card) card.saving = false }
    } else if (card.kind === 'text' && card.text) {
      const text = card.text
      const combined = deps.inputText.value.trim() ? `${deps.inputText.value.trimEnd()}\n${text}` : text
      if (combined.length > 1200) { clearTimeout(clipboardCardTimer); card.error = tComposablesCompanion('cciInputFull'); return }
      dismissClipboardCard()
      deps.inputText.value = combined
      deps.persistDraft(deps.inputText.value)
      deps.scrollChatToBottom()
    }
  }

  async function handleImportedFiles(files: readonly ImportSourceFile[]) {
    if (importBusy || !files.length) return
    importBusy = true
    const feedback = importFeedbackAccess()
    try {
      const { importLocalImages } = await loadDesktopImport()
      const { imported, skipped, pending } = await importLocalImages(files)
      if (!feedback.current()) return
      if (imported > 0) {
        const line = skipped > 0 && pending.length ? tComposablesCompanion('cciBatchImportedSkippedPending', { imported, skipped, pending: pending.length }) : skipped > 0 ? tComposablesCompanion('cciBatchImportedSkipped', { imported, skipped }) : pending.length ? tComposablesCompanion('cciBatchImportedPending', { imported, pending: pending.length }) : tComposablesCompanion('cciBatchImported', { imported })
        deps.noteReturn(() => line)
        if (desktopBridge) desktopBridge.notify(deps.currentCharacterName(), line)
      } else if (pending.length) deps.noteReturnPlain(tComposablesCompanion('cciBatchPendingOnly', { pending: pending.length }))
      else if (skipped > 0) deps.noteReturnPlain(tComposablesCompanion('cciBatchSkippedOnly'))
    } catch (error) {
      if (alive) deps.noteReturnPlain(error instanceof Error ? error.message : tComposablesCompanion('cciUnconfirmedResume'))
    } finally {
      feedback.stop()
      importBusy = false
    }
  }

  function onImportInputChange() {
    const selected = picker
    picker = undefined; selected?.stop()
    const input = importInputRef.value
    const files = input?.files ? Array.from(input.files) : []
    if (input) input.value = ''
    if (!selected || selected.invalid) {
      if (files.length) deps.noteReturnPlain(tComposablesCompanion('cciSourceChangedPickAgain'))
      return
    }
    void handleImportedFiles(files.map(file => ({ name: file.name, size: file.size, type: file.type, blob: file })))
  }
  function openImportPicker() {
    picker?.stop()
    const session = imageMediaSession(), selected = { invalid: false, stop: () => {} }
    picker = selected
    selected.stop = onDesktopRuntime(() => { if (imageMediaSession() !== session) selected.invalid = true })
    importInputRef.value?.click()
  }

  function onWindowDrop(event: DragEvent) {
    const files = event.dataTransfer?.files
    if (!files || !files.length) return
    event.preventDefault()
    void handleImportedFiles(Array.from(files).map(file => ({ name: file.name, size: file.size, type: file.type, blob: file })))
  }

  function onWindowDragOver(event: DragEvent) {
    event.preventDefault()
  }

  function cancelScreen() {
    captureController?.abort()
    captureController = null
    capturingScreen.value = false
  }
  watch([active, runtimeResourceIdentity, () => deps.screenTarget.value?.revision, () => deps.screenTarget.value?.origin],
    cancelScreen, { flush: 'sync' })
  onDeactivated(cancelScreen)

  async function onCaptureAndInspectScreen() {
    if (!active() || capturingScreen.value || clipboardCard.value?.saving || deps.busy.value || maintenanceFrozen()) return
    const character = activeChar.value, target = deps.screenTarget.value
    if (!target || !deps.chatReady.value) {
      deps.onError?.(tComposablesCompanion('cciNeedVisionModel'))
      return
    }
    capturingScreen.value = true
    const controller = new AbortController(); captureController = controller
    const unregister = registerMaintenanceParticipant(cancelScreen)
    try {
      const { captureScreenFrame, getCharacterInspectionPrompt } = await import('@/utils/companionVision')
      const dataUrl = await captureScreenFrame(target.origin, controller.signal)
      if (!dataUrl || !active() || controller.signal.aborted || maintenanceFrozen()) return
      if (deps.busy.value || !deps.chatReady.value) {
        deps.onError?.(tComposablesCompanion('cciChatChangedNoShot'))
        return
      }
      await deps.sendScreen(getCharacterInspectionPrompt(character), dataUrl, target, controller.signal)
    } catch (error) {
      if (!controller.signal.aborted && active()) deps.onError?.(error instanceof DOMException && error.name === 'NotAllowedError'
        ? tComposablesCompanion('cciScreenShareCancelled') : error instanceof DOMException && error.name === 'TimeoutError'
          ? tComposablesCompanion('cciScreenWatchTimeout') : error instanceof Error ? error.message : tComposablesCompanion('cciScreenWatchFailed'))
    } finally {
      unregister()
      if (captureController === controller) { capturingScreen.value = false; captureController = null }
    }
  }

  async function inspectClipboardImage() {
    if (!active() || capturingScreen.value || deps.busy.value || !deps.chatReady.value) { deps.onError?.(tComposablesCompanion('cciConnectVisionWait')); return }
    const revision = characterRevision
    const card = clipboardCard.value
    if (!card || card.saving || card.kind !== 'image' || !card.imageBlob) return
    const blob = card.imageBlob
    if (!blob) return
    const controller = new AbortController(); inspectionController = controller
    const current = () => active() && inspectionController === controller && !controller.signal.aborted
      && clipboardCard.value === card && revision === characterRevision
    clearTimeout(clipboardCardTimer); card.saving = true; card.error = ''
    try {
      const { imageForInspection } = await import('@/utils/companionVision')
      const dataUrl = await imageForInspection(blob, controller.signal)
      if (!current() || deps.busy.value || !deps.chatReady.value) return
      await deps.handleSend(tComposablesCompanion('cciClipboardVisionPrompt'), dataUrl)
      if (current()) dismissClipboardCard()
    } catch (error) { if (current()) card.error = error instanceof Error ? error.message : tComposablesCompanion('cciImageSendFailed') }
    finally {
      if (inspectionController === controller) inspectionController = null
      if (clipboardCard.value === card) card.saving = false
    }
  }

  function cancelCapture() { cancelScreen(); inspectionController?.abort() }
  function onPaste(event: ClipboardEvent) {
    if (!active()) return
    const file = Array.from(event.clipboardData?.files || []).find(file => ['image/png', 'image/jpeg', 'image/webp'].includes(file.type))
    if (!file || file.size > 15 * 1024 * 1024) return
    event.preventDefault()
    showClipboardCard({ kind: 'image', imageBlob: file, previewUrl: URL.createObjectURL(file) })
  }

  onMounted(() => {
    if (deps.importOnDrop !== false) {
      window.addEventListener('dragover', onWindowDragOver, { passive: false })
      window.addEventListener('drop', onWindowDrop, { passive: false })
    }
    if (deps.listenClipboard !== false) window.addEventListener('paste', onPaste)
    if (desktopBridge && deps.listenClipboard !== false) {
      clipboardImageSubscription = desktopBridge.onClipboardImage(onClipboardImage)
      clipboardTextSubscription = desktopBridge.onClipboardText(onClipboardText)
    }
  })

  onUnmounted(() => {
    alive = false
    picker?.stop()
    cancelCapture()
    clearTimeout(clipboardCardTimer)
    if (clipboardCard.value?.previewUrl) URL.revokeObjectURL(clipboardCard.value.previewUrl)
    window.removeEventListener('dragover', onWindowDragOver)
    window.removeEventListener('drop', onWindowDrop)
    window.removeEventListener('paste', onPaste)
    if (desktopBridge && clipboardImageSubscription != null) desktopBridge.offClipboardImage(clipboardImageSubscription)
    if (desktopBridge && clipboardTextSubscription != null) desktopBridge.offClipboardText(clipboardTextSubscription)
  })

  return {
    importInputRef,
    importRecovery,
    openImportPicker,
    clipboardCard,
    capturingScreen,
    onImportInputChange,
    dismissClipboardCard,
    acceptClipboardCard,
    onCaptureAndInspectScreen,
    inspectClipboardImage,
    cancelCapture,
  }
}
