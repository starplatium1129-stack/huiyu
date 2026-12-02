import { getDesktopCapabilities } from '../../platform/desktop/capabilities.ts'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { createChatDraftPersistence, useChatRegenerationEligibility, useConversationReading } from './chatWindowHelpers'
import { profileLocalStorage as localStorage } from '../../platform/web/profileStorage.ts'

import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, onUnmounted, reactive, ref, watch, type Ref } from 'vue'
import { usePolling } from '../usePolling.ts'
import { useRouter } from 'vue-router'
import {
  DEFAULT_COMPANION_CHARACTER_ID,
  getCompanionCharacterConfig,
  renderChatGreeting,
} from '../../utils/companionRegistry.ts'
import { useChatStorage } from './useChatStorage.ts'
import { useVoiceInput } from '../useVoiceInput.ts'
import { useManualSpeechHold } from '../useManualSpeechHold'
import { isSpeechInputReady, normalizeSpeechInputConfig, type SpeechInputConfig } from '../../utils/speechInputConfig.ts'
import { useSpeechInputConfig } from '../useSpeechInputConfig.ts'
import { createSpeechSession } from '../../utils/speechSession.ts'
import { createCompanionBehavior, normalizeCompanionConfig } from '../../utils/companionBehavior.ts'
import { CHAT_RESET_KEY, CHAT_USER_PROFILE_KEY, COMPANION_BEHAVIOR_KEY, COMPANION_CHAT_LIVE_KEY } from '../../utils/storageKeys.ts'
import { loadChatUserProfile } from '@/utils/chatUserProfile'

import { relayChatCommand, relayChatTurn } from '../../utils/chatRelayReceipt.ts'
import type { ChatStoryAction } from '@/types/companionDrawing'
import { useCompanionChatAttachments } from './useCompanionChatAttachments'
import { decodeCompanionChatLiveState, type CompanionChatLiveState } from '@/utils/companionChatLiveState'
import { copyText } from '@/utils/clipboard'
import { observeWindowVisibility } from '@/platform/windowVisibility'

/** Inline settings replace their focused content; keep the persistent entry usable. */
export function useInlinePanelFocus(open: Ref<boolean>, panel: () => HTMLElement | null, trigger: Ref<HTMLElement | null>) {
  let revision = 0, active = true
  watch(open, value => {
    const current = ++revision
    const enteredFromTrigger = document.activeElement === trigger.value
    const leavingPanel = panel()?.contains(document.activeElement)
    void nextTick().then(() => {
      if (!active || current !== revision) return
      if (value && enteredFromTrigger) panel()?.focus({ preventScroll: true })
      else if (!value && leavingPanel && trigger.value?.isConnected && trigger.value.getClientRects().length
        && !trigger.value.closest('[inert], [hidden]')) trigger.value.focus({ preventScroll: true })
    })
  }, { flush: 'sync' })
  onActivated(() => { active = true })
  onDeactivated(() => { active = false; revision++ })
  onBeforeUnmount(() => { active = false; revision++ })
}

export function useCompanionChatWindow() {

/** 无桥降级：允许纯浏览器里用本地 storage 观看/本地切角色（发送需桌宠桥） */
const storage = useChatStorage(() => { /* 聊天窗静默收集失败即可 */ })
const bridge = getDesktopCapabilities('companion-chat')
/** 浏览器形态（无桥）下 /companion-chat 是死路：window.close() 对非脚本打开的
 *  窗口无效，页面里也没有任何路由出口。这里给一个真正走得通的返回。 */
const router = useRouter()

const liveState = reactive<CompanionChatLiveState>({
  busy: false,
  thinking: false,
  toolActivity: '',
  speaking: false,
  voiceActive: false,
  activeChar: storage.state.active,
  chatReady: false,
  textOnly: false,
  chatError: '',
  ts: 0,
})
const activeChar = computed<string>(() =>
  getCompanionCharacterConfig(liveState.activeChar) ? liveState.activeChar : storage.state.active,
)
const callName = ref(loadChatUserProfile().callName)
const currentCharacter = computed(() => {
  const config = getCompanionCharacterConfig(activeChar.value)
    || getCompanionCharacterConfig(DEFAULT_COMPANION_CHARACTER_ID)
  if (!config) throw new Error('No companion character presentation is registered')
  return renderChatGreeting(config, callName.value)
})

const inputText = ref('')
const sending = ref(false)
const windowVisible = ref(true)
const pageHidden = ref(document.hidden)
const windowFocused = ref(document.hasFocus())
let alive = true
let liveInitialized = false
let textRelay: AbortController | null = null
let storyRelay: AbortController | null = null
const listRef = ref<HTMLDivElement>()
const inputRef = ref<HTMLTextAreaElement>()
const { config: speechConfig, loadError } = useSpeechInputConfig()
const speechSettingsOpen = ref(Boolean(loadError.value))
const speechSession = createSpeechSession()
const speechSessionState = ref(speechSession.state())
const stopSpeechSessionWatch = speechSession.onChange(() => { speechSessionState.value = speechSession.state() })
const behavior = createCompanionBehavior(readBehaviorConfig())
const quietHint = ref(behavior.inQuietHours())
const quietClock = usePolling({ intervalMs: 30_000, immediate: false, paused: () => !windowVisible.value || pageHidden.value, tick: () => {
  quietHint.value = behavior.inQuietHours()
  reconcileAutoListen()
} })

const visibleMessages = computed(() => storage.messages(activeChar.value).slice(-40))
const branchId = computed(() => storage.branchId(activeChar.value))
const storyBranches = computed(() => storage.branches(activeChar.value))
const canRegenerateMessage = useChatRegenerationEligibility(() => storage.messages(activeChar.value))
const storyBusy = ref(false)
async function handleStoryAction(action: ChatStoryAction) {
  if (!alive || !bridge || storyBusy.value || liveState.busy || sending.value || attachments.sendingImage.value || !storage.canWrite()) return
  storyBusy.value = true
  const controller = new AbortController()
  storyRelay = controller
  cancelSpeechActivity()
  try {
    await relayChatCommand(bridge, { command: 'story-action', character: activeChar.value, branchId: branchId.value, storyAction: action }, controller.signal)
  } catch { if (alive && !controller.signal.aborted) listenerError('剧情操作未被接收，请检查角色窗后重试。') }
  finally { if (storyRelay === controller) { storyRelay = null; storyBusy.value = false } }
}
const attachments = useCompanionChatAttachments({
  bridge, activeChar, inputText, busy: computed(() => sending.value || storyBusy.value || liveState.busy),
  chatReady: computed(() => liveState.chatReady && !liveState.textOnly), visible: computed(() => bridge ? windowVisible.value : !pageHidden.value),
  writeBlocked: storage.writeBlocked,
  characterName: () => currentCharacter.value.name, persistDraft: text => storage.setDraft(activeChar.value, text),
  notice: listenerNotice, error: listenerError,
})
const canSend = computed(() => Boolean(bridge && inputText.value.trim()) && !sending.value && !storyBusy.value && !liveState.busy && liveState.chatReady && !storage.writeBlocked.value && !attachments.sendingImage.value)

const speechInput = useVoiceInput({ config: () => speechConfig.value, onText: onSpeechText })
const {
  state: speechState,
  errorMessage: speechError,
  supported: speechSupported,
  autoListening: speechAutoListening,
  start: speechStart,
  release: speechRelease,
} = speechInput

const speechReady = computed(() => isSpeechInputReady(speechConfig.value) && speechSupported)
const speechBusy = computed(() => ['acquiring', 'capturing', 'recognizing'].includes(speechState.value))
const replyActive = computed(() => sending.value || storyBusy.value || liveState.busy || liveState.thinking || liveState.speaking || liveState.voiceActive)
const canCapture = computed(() => speechReady.value && !replyActive.value && !speechSettingsOpen.value && !attachments.sendingImage.value
  && windowVisible.value && !pageHidden.value && windowFocused.value)
const speechButtonDisabled = computed(() => !canCapture.value || speechState.value === 'recognizing')
const speechHold = useManualSpeechHold(speechInput, () => canCapture.value)
const speechSessionActive = computed(() => {
  void speechSessionState.value
  return speechSession.isSessionActive()
})
const speechButtonText = computed(() => {
  if (speechState.value === 'acquiring') return '启动中…'
  if (speechState.value === 'capturing') return '松开结束'
  if (speechState.value === 'recognizing') return '识别中…'
  if (speechState.value === 'error') return '重试'
  return '按住说话'
})

function readBehaviorConfig() {
  try {
    return normalizeCompanionConfig(JSON.parse(localStorage.getItem(COMPANION_BEHAVIOR_KEY) || 'null'))
  } catch {
    return normalizeCompanionConfig(null)
  }
}

function readLive() {
  try {
    const previousCharacter = activeChar.value
    const snapshot = decodeCompanionChatLiveState(
      JSON.parse(localStorage.getItem(COMPANION_CHAT_LIVE_KEY) || 'null'), liveState,
    )
    if (!snapshot) return
    Object.assign(liveState, snapshot)
    if (liveInitialized && previousCharacter !== activeChar.value) {
      draft.clear()
      storage.setDraft(previousCharacter, inputText.value)
      inputText.value = storage.draft(activeChar.value)
    }
  } catch { /* 解析失败保持现状 */ }
}

async function onSend() {
  const text = inputText.value.trim()
  if (!alive || !windowVisible.value || pageHidden.value || !canSend.value) return
  if (bridge) {
    const character = activeChar.value, controller = new AbortController()
    textRelay = controller
    const current = () => alive && textRelay === controller && !controller.signal.aborted
      && activeChar.value === character && windowVisible.value && !pageHidden.value
    draft.clear()
    storage.setDraft(character, inputText.value)
    sending.value = true
    try {
      await relayChatTurn(bridge, text, character, undefined, controller.signal)
      if (!current()) return
      if (inputText.value.trim() === text) inputText.value = ''
      if (storage.draft(character).trim() === text) storage.setDraft(character, '')
    } catch { if (current()) listenerError('发送失败，草稿已保留，请重试。') }
    finally {
      if (textRelay === controller) {
        textRelay = null; sending.value = false
        if (alive && !replyActive.value) speechSession.markReplyIdle()
      }
    }
  } else {
    listenerError('桌宠桥未连接，无法发送（请在角色窗中打开聊天）。')
  }
}
function cancelTextRelay() { textRelay?.abort(); textRelay = null; sending.value = false; storyRelay?.abort(); storyRelay = null; storyBusy.value = false }
watch(activeChar, cancelTextRelay, { flush: 'sync' })

function onStop() {
  cancelTextRelay()
  attachments.cancelAttachments()
  if (bridge) void bridge.chatRelay({ command: 'stop' }).catch(() => listenerError('停止失败，请重试。'))
}

function switchCharacter(id: string) {
  if (!getCompanionCharacterConfig(id) || id === activeChar.value) return
  cancelTextRelay()
  if (bridge) {
    void bridge.chatRelay({ command: 'switch-character', character: id }).catch(() => listenerError('角色切换失败，请重试。'))
  } else {
    draft.clear()
    storage.setDraft(activeChar.value, inputText.value)
    storage.setActive(id)
    liveState.activeChar = id
  }
}

function openFullRoom() {
  cancelTextRelay()
  attachments.cancelAttachments()
  draft.clear()
  storage.setDraft(activeChar.value, inputText.value)
  speechHold.cancel(); speechSession.endSession()
  if (bridge) { bridge.openAtelier(`/chat?character=${encodeURIComponent(activeChar.value)}`); return }
  // 2026-08-30 UX 审计：无桥（浏览器形态）时这里原来是空操作，页面无任何
  // 路由出口，用户既关不掉也回不去。降级为路由跳转。
  void router.push({ path: '/chat', query: { character: activeChar.value } })
}

function closeWindow() {
  cancelTextRelay()
  attachments.cancelAttachments()
  draft.clear()
  storage.setDraft(activeChar.value, inputText.value)
  speechHold.cancel(); speechSession.endSession()
  // 直接 hide 聊天窗（不触发 window.close → CloseRequested 链路），避免
  // WebView2 内容被卸载、再次打开显示空白白板。
  if (bridge?.hideChatWindow) {
    void bridge.hideChatWindow()
    return
  }
  // 2026-08-30 UX 审计：window.close() 只对脚本打开的窗口生效，浏览器里直接
  // 打开这个地址时它什么都不做——关窗按钮点了没反应，页面又无任何出口。
  // 有历史就后退，没有就回桌宠页。
  if (window.history.length > 1) router.back()
  else void router.push('/companion')
}

const errorText = ref('')
let errorTimer = 0
function listenerError(message: string) {
  if (!alive) return
  errorText.value = message
  clearTimeout(errorTimer)
  errorTimer = window.setTimeout(() => { errorText.value = '' }, 4000) as unknown as number
}

/* —— 语音输入（与 CompanionView 语义一致：manual 长按 + auto 唤醒） —— */
function onSpeechText(text: string, source: string) {
  if (!alive || !canCapture.value) return
  if (source === 'manual') {
    commitSpeechText(text)
    return
  }
  if (source === 'auto' && !speechSession.isSessionActive()) {
    if (speechSession.onWakeText(text)) listenerNotice(`已唤醒${currentCharacter.value.name}，直接对话吧`)
    return
  }
  const action = speechSession.onSessionText(text)
  if (action === 'end') {
    speechSession.endSession()
    listenerNotice('已退出连续对话')
    return
  }
  if (action === 'submit') {
    commitSpeechText(text)
  }
}

function commitSpeechText(text: string) {
  inputText.value = inputText.value.trim() ? `${inputText.value.trimEnd()}\n${text}` : text
  onInput()
  if (speechConfig.value.autoSend && canSend.value) void onSend()
  else {
    speechSession.markReplyIdle()
    listenerNotice(liveState.chatReady ? '识别文字已填入输入框。' : '识别文字已保存，连接聊天后可发送。')
  }
}

const noticeText = ref('')
let noticeTimer = 0
function listenerNotice(message: string) {
  if (!alive) return
  noticeText.value = message
  clearTimeout(noticeTimer)
  noticeTimer = window.setTimeout(() => { noticeText.value = '' }, 3000) as unknown as number
}

function reconcileAutoListen() {
  if (!alive) return
  if (!canCapture.value) {
    cancelSpeechActivity()
    return
  }
  const shouldListen = speechReady.value
    && speechConfig.value.wakeEnabled
    && liveState.chatReady
    && !liveState.busy
    && !behavior.config().dnd
    && !behavior.inQuietHours()
    && !inputText.value.trim()
    && speechState.value !== 'error'
    && speechSession.shouldAutoListen()
  if (shouldListen && !speechAutoListening.value && !speechBusy.value) {
    void speechStart('auto')
  } else if (!shouldListen && speechAutoListening.value) {
    speechHold.cancel()
  }
}

function cancelSpeechActivity() {
  speechHold.cancelHeld()
  if (speechBusy.value || speechAutoListening.value) speechHold.cancel()
}

watch(replyActive, active => {
  if (active) cancelSpeechActivity()
  else speechSession.markReplyIdle()
  reconcileAutoListen()
})
watch(speechConfig, () => {
  speechHold.cancel()
  speechSession.applyConfig(speechConfig.value, currentCharacter.value.name)
  reconcileAutoListen()
})
watch([speechState, canCapture, speechSessionState, inputText], reconcileAutoListen)

function onSpeechSessionEnd() {
  speechSession.endSession()
  listenerNotice('已结束连续对话')
  reconcileAutoListen()
}
function onSpeechSettingsSaved(config: SpeechInputConfig) {
  speechConfig.value = normalizeSpeechInputConfig(config)
  speechSession.applyConfig(speechConfig.value, currentCharacter.value.name)
  reconcileAutoListen()
  speechSettingsOpen.value = false
}

function onWindowKeydown(event: KeyboardEvent) {
  if (event.key !== ' ' || event.repeat || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || document.querySelector('dialog[open]')) return
  const target = event.target
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
    || target instanceof HTMLSelectElement || (target instanceof HTMLElement && target.isContentEditable)
    || (target instanceof HTMLElement && Boolean(target.closest('button, a, [role="button"]')))) return
  speechHold.keyDown(event)
}
function onWindowKeyup(event: KeyboardEvent) {
  speechHold.keyUp(event)
}

/* —— 草稿回填与保存（与角色窗同键位，跨窗可接力） —— */
const draft = createChatDraftPersistence((character, value) => storage.setDraft(character, value))
const releaseMaintenance = registerMaintenanceParticipant(() => { if (sending.value || liveState.busy) throw new Error('CHAT_BUSY') })
function onInput() {
  draft.schedule(activeChar.value, inputText.value)
}
if (!CSS.supports('field-sizing', 'content')) {
  const resizeComposer = () => {
    const input = inputRef.value
    if (!input) return
    input.style.height = 'auto'
    input.style.height = `${input.scrollHeight}px`
  }
  watch([inputRef, inputText], resizeComposer, { flush: 'post' })
  onMounted(() => window.addEventListener('resize', resizeComposer))
  onUnmounted(() => window.removeEventListener('resize', resizeComposer))
}

const { showLatest: hasNew, latest } = useConversationReading(listRef, () => visibleMessages.value.length > 0, computed(() => `${activeChar.value}:${branchId.value}`))
const docked = ref(true), docking = ref(false)
let dockRevision = 0
async function startWindowDrag(event: MouseEvent) {
  if (!alive || docking.value || event.button !== 0 || !bridge?.startDragging || event.target instanceof Element && event.target.closest('button, input, select, textarea, a, summary')) return
  event.preventDefault(); event.stopPropagation()
  dockRevision++; docking.value = true
  try {
    if (docked.value) {
      const value = await bridge.setChatDocked?.(false) ?? false
      if (!alive) return
      docked.value = value
    }
    if (alive && windowVisible.value) await bridge.startDragging()
  } catch { if (alive) listenerError('无法移动聊天窗，请重试。') }
  finally { docking.value = false }
}
async function toggleDock() {
  if (!alive || docking.value || !bridge?.setChatDocked) return
  dockRevision++; docking.value = true
  try {
    const value = await bridge.setChatDocked(!docked.value)
    if (alive) docked.value = value
  } catch { if (alive) listenerError('贴靠未能完成，请重试。') }
  finally { docking.value = false }
}
async function copyMessage(content: string) {
  if (await copyText(content)) listenerNotice('已复制')
  else listenerError('复制失败，可以选中文字后复制。')
}

/* —— 生命周期 —— */
let stopVisibility: (() => void) | undefined
function onVisibilityChange() {
  pageHidden.value = document.hidden
  windowFocused.value = document.hasFocus()
  if (!windowVisible.value || pageHidden.value) cancelTextRelay()
  quietClock.sync()
  reconcileAutoListen()
}

onMounted(() => {
  quietClock.start()
  document.documentElement.classList.add('companion-mode')
  storage.load()
  readLive()
  inputText.value = storage.draft(activeChar.value)
  liveInitialized = true
  window.addEventListener('focus', onVisibilityChange)
  window.addEventListener('blur', onVisibilityChange)
  const initialDockRevision = dockRevision
  void Promise.resolve(bridge?.getChatDocked?.()).then(value => {
    if (alive && dockRevision === initialDockRevision && typeof value === 'boolean') docked.value = value
  }).catch(() => {})
  speechSession.applyConfig(speechConfig.value, currentCharacter.value.name)
  reconcileAutoListen()
  window.addEventListener('storage', onStorageChange)
  window.addEventListener('keydown', onWindowKeydown, { passive: false })
  window.addEventListener('keyup', onWindowKeyup, { passive: false })
  window.addEventListener('pointerdown', onDocFocus, { passive: true })
  stopVisibility = observeWindowVisibility(visible => {
    windowVisible.value = visible
    onVisibilityChange()
  })
})

function onStorageChange(event: StorageEvent) {
  if (!event.key || event.key === CHAT_USER_PROFILE_KEY || event.key === CHAT_RESET_KEY) callName.value = loadChatUserProfile().callName
  if (event.key === CHAT_RESET_KEY) {
    cancelSpeechActivity(); speechSession.endSession()
    draft.clear()
    inputText.value = ''
    storage.canWrite()
    // canWrite clears in-memory content; do not reload while the publisher is still deleting.
  }
  if (event.key === COMPANION_CHAT_LIVE_KEY) readLive()
  if (event.key === null || event.key === COMPANION_BEHAVIOR_KEY) {
    behavior.setConfig(readBehaviorConfig())
    quietHint.value = behavior.inQuietHours()
    reconcileAutoListen()
  }
}

function onDocFocus() {
  // 角色窗存储事件在后台可能错过 focus 时机；点击即刷新一次
  readLive()
}

onUnmounted(() => {
  alive = false
  cancelTextRelay()
  attachments.cancelAttachments()
  quietClock.stop()
  storage.setDraft(activeChar.value, inputText.value)
  window.removeEventListener('focus', onVisibilityChange)
  window.removeEventListener('blur', onVisibilityChange)
  stopSpeechSessionWatch()
  draft.dispose(); releaseMaintenance()
  clearTimeout(errorTimer)
  clearTimeout(noticeTimer)
  window.removeEventListener('storage', onStorageChange)
  window.removeEventListener('keydown', onWindowKeydown)
  window.removeEventListener('keyup', onWindowKeyup)
  window.removeEventListener('pointerdown', onDocFocus)
  stopVisibility?.()
  speechHold.cancel()
  speechRelease()
  speechSession.endSession()
  document.documentElement.classList.remove('companion-mode')
})

watch(activeChar, () => {
  speechHold.cancel()
  noticeText.value = ''
  speechSession.applyConfig(speechConfig.value, currentCharacter.value.name)
  inputText.value = storage.draft(activeChar.value)
  reconcileAutoListen()
})

return { attachments, activeChar, currentCharacter, bridge, switchCharacter, openFullRoom, closeWindow, startWindowDrag, noticeText, quietHint, listRef, visibleMessages, liveState, inputRef, inputText, onInput, onSend, speechReady, speechState, speechError, speechButtonDisabled, speechHold, speechButtonText, speechSettingsOpen, onStop, canSend, sending, errorText, speechSessionActive, onSpeechSessionEnd, onSpeechSettingsSaved, hasNew, latest, copyMessage, docked, docking, toggleDock, branchId, storyBranches, storyBusy, handleStoryAction, canRegenerateMessage }
}
