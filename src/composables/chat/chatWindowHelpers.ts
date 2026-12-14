import { claimPresentation, releasePresentation, presentationRemaining } from '@/storage/chatWindowState'
import { computed, inject, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, onScopeDispose, onUnmounted, ref, shallowRef, watch, type InjectionKey, type Ref } from 'vue'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { ROOM_PRESENTATION_KEY } from '@/utils/storageKeys'
import type { ChatMessage } from './chatStorageState'

/** One inference writer per local origin. A busy window keeps its turn and draft. */
export async function withChatTurn<T>(run: () => Promise<T>, unavailable: () => void): Promise<void> {
  if (!navigator.locks?.request) { await run(); return }
  await navigator.locks.request('aics-chat-turn', { ifAvailable: true }, async lock => {
    if (!lock) { unavailable(); return }
    await run()
  })
}

/** IME confirmation must not be mistaken for a request to send a message. */
export function submitChatOnEnter(event: KeyboardEvent, submit: () => unknown): void {
  if (event.isComposing || event.keyCode === 229 || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
  event.preventDefault()
  void submit()
}

const BUBBLE_TARGET_LENGTH = 44
const BUBBLE_MINIMUM_LENGTH = 20
const FORMATTED_REPLY_RE = /^[ \t]*(?:`{3,}|~{3,}|#{1,6}[ \t]|>[ \t]?|\||(?:[-*+]|\d+[.)])[ \t]|---+$)|<(?:status|think|thought|details)\b/mi

function splitLongParagraph(paragraph: string): string[] {
  if (paragraph.length <= BUBBLE_TARGET_LENGTH || /https?:\/\//i.test(paragraph)) return [paragraph]
  const bubbles: string[] = []
  let start = 0
  let previousEnd = 0
  const pushThrough = (end: number) => {
    bubbles.push(paragraph.slice(start, end).trim())
    start = end
  }
  for (const boundary of paragraph.matchAll(/(?:[。！？!?]+|\.(?=\s|$)|…{2,})[」』）》】”’"']*/g)) {
    const end = boundary.index + boundary[0].length
    if (end - start > BUBBLE_TARGET_LENGTH && previousEnd - start >= BUBBLE_MINIMUM_LENGTH) pushThrough(previousEnd)
    if (end - start >= BUBBLE_TARGET_LENGTH) pushThrough(end)
    previousEnd = end
  }
  if (paragraph.length - start > BUBBLE_TARGET_LENGTH && previousEnd - start >= BUBBLE_MINIMUM_LENGTH) pushThrough(previousEnd)
  const tail = paragraph.slice(start).trim()
  if (tail) bubbles.push(tail)
  return bubbles
}

export function chatMessageBubbles(message: ChatMessage, disableSplit = false): string[] {
  const { content } = message
  if (disableSplit || message.role === 'user' || message.drawingBatchId || message.drawingDrafts?.length
    || message.images?.length || message.toolTrace?.length || FORMATTED_REPLY_RE.test(content)) return [content]
  return content.trim().split(/\r?\n(?:[ \t]*\r?\n)+/).flatMap(splitLongParagraph)
}

/** Preserve the character captured by the input event, even if selection changes. */
export function createChatDraftPersistence(save: (character: string, value: string) => void) {
  let timer = 0, pending: [string, string] | undefined
  function clear() { clearTimeout(timer); timer = 0; pending = undefined }
  function flush() { const value = pending; clear(); if (value) save(...value) }
  const unregister = registerMaintenanceParticipant(flush)
  return {
    schedule(character: string, value: string) { clear(); pending = [character, value]; timer = window.setTimeout(flush, 240) },
    clear, flush, dispose() { clear(); unregister() },
  }
}

/** Scan once per history/variant change, rather than scanning for every row. */
export function useChatRegenerationEligibility(messages: () => readonly ChatMessage[]) {
  const eligible = computed(() => {
    const items = messages()
    const ids = new Set<string>()
    let hasUser = false
    for (let index = 0; index < items.length; index++) {
      const message = items[index]
      if (message.role === 'user') {
        hasUser = true
        if (index === items.length - 1) ids.add(message.mid)
      } else if (hasUser) ids.add(message.mid)
    }
    return ids
  })
  return (mid: string) => eligible.value.has(mid)
}

/** Only a live tail gets an arrival. Opening a branch or loading history stays still. */
export function useChatMessageArrival(messages: () => readonly ChatMessage[], thread: () => string, live: () => boolean) {
  const arriving = shallowRef(new Set<string>())
  let timer: ReturnType<typeof setTimeout> | undefined
  watch(() => [thread(), messages().slice(-6).map(message => message.mid)] as const, ([key, ids], [previousKey, previousIds]) => {
    if (key !== previousKey) {
      clearTimeout(timer)
      arriving.value = new Set()
      return
    }
    if (!live() || ids.at(-1) === previousIds.at(-1)) return
    const tail = previousIds.at(-1)
    const anchor = tail ? ids.lastIndexOf(tail) : -1
    // Regenerating the last reply may replace its ID in place.
    const start = anchor >= 0 ? anchor + 1 : tail ? ids.length - 1 : 0
    const added = ids.slice(Math.max(0, start)).filter(id => !previousIds.includes(id))
    if (!added.length || added.length > 2) return
    clearTimeout(timer)
    arriving.value = new Set([...arriving.value, ...added])
    timer = setTimeout(() => { arriving.value = new Set() }, 650)
  })
  onScopeDispose(() => clearTimeout(timer))
  return arriving
}

/** Allow a few pixels of rounding, not a whole PageUp in the compact companion. */
export function useConversationReading(
  element: Ref<HTMLElement | undefined | null>, hasMessages: () => boolean,
  character: Ref<string>, followThreshold = 6, { observeResize = true } = {},
) {
  const following = ref(true)
  let followFrame = 0, followedTop = -1
  function cancelFollow() { cancelAnimationFrame(followFrame); followFrame = 0 }
  function followNow() {
    const el = element.value
    if (!el || document.hidden || !following.value) return
    const top = hasMessages() ? Math.max(0, el.scrollHeight - el.clientHeight) : 0
    // Never restart a scroll at its current position: a pending native PageUp
    // could be cancelled before its first scroll event.
    if (el.scrollTop !== top) el.scrollTo({ top, behavior: 'instant' })
    followedTop = el.scrollTop
  }
  function scheduleFollow() {
    if (!element.value || document.hidden || !following.value || followFrame) return
    followFrame = requestAnimationFrame(() => {
      followFrame = 0
      followNow()
    })
  }
  const changes = new MutationObserver(scheduleFollow)
  const sizes = observeResize ? new ResizeObserver(scheduleFollow) : undefined
  function onScroll() {
    const el = element.value
    if (!el) return
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < followThreshold
    // A wrap/resize can land between scrollTo and its native scroll event.
    // An unchanged offset is our own delayed event, not a reader scrolling up.
    if (!near && following.value && el.scrollTop === followedTop && hasMessages()) {
      scheduleFollow()
      return
    }
    following.value = near
    if (!following.value) cancelFollow()
  }
  function pause() { following.value = false; cancelFollow() }
  async function latest() {
    const resuming = !following.value
    following.value = true
    await nextTick()
    // An explicit return must win over the scroll event for collapsed history
    // and finish before the next key press. Keep streaming updates coalesced.
    if (resuming) { cancelFollow(); followNow() }
    else scheduleFollow()
  }
  function stopObserving(el: HTMLElement | undefined | null) {
    followedTop = -1
    el?.removeEventListener('scroll', onScroll)
    changes.disconnect()
    sizes?.disconnect()
    cancelFollow()
  }
  watch(element, (el, old) => {
    stopObserving(old)
    el?.addEventListener('scroll', onScroll, { passive: true })
    if (el) {
      changes.observe(el, { subtree: true, childList: true, characterData: true })
      sizes?.observe(el)
      void latest()
    }
  }, { flush: 'post' })
  watch(character, latest)
  document.addEventListener('visibilitychange', scheduleFollow)
  onBeforeUnmount(() => {
    stopObserving(element.value)
    document.removeEventListener('visibilitychange', scheduleFollow)
  })
  return { showLatest: computed(() => !following.value), following, pause, latest, scheduleFollow }
}

/** Focused full room owns the animated presentation; the pet resumes when it leaves. */
export function useRoomPresentation(surface: 'room' | 'companion') {
  const suspended = ref(false)
  const id = Math.random().toString(36).slice(2)
  const heartbeat = 4000
  const expiry = heartbeat * 3
  let timer = 0, listening = false
  function update() {
    clearTimeout(timer)
    try {
      if (surface === 'room') {
        const active = !document.hidden && document.hasFocus()
        suspended.value = !active
        if (active) {
          claimPresentation(id)
          timer = window.setTimeout(update, heartbeat)
        } else releasePresentation(id)
      } else {
        const remaining = presentationRemaining(expiry)
        suspended.value = remaining > 0
        // Storage events deliver renewals. A single wake-up covers an owner
        // that disappears without releasing the presentation.
        if (suspended.value && !document.hidden) timer = window.setTimeout(update, Math.min(expiry, remaining))
      }
    } catch { suspended.value = false }
  }
  function onStorage(event: StorageEvent) {
    if (event.key === ROOM_PRESENTATION_KEY || event.key === null) update()
  }
  function start() {
    if (listening) return
    if (!getDesktopCapabilities()) { suspended.value = false; return }
    listening = true
    update()
    window.addEventListener('focus', update)
    window.addEventListener('blur', update)
    window.addEventListener('storage', onStorage)
    document.addEventListener('visibilitychange', update)
  }
  function stop() {
    if (!listening) return
    listening = false
    suspended.value = true
    clearTimeout(timer)
    window.removeEventListener('focus', update)
    window.removeEventListener('blur', update)
    window.removeEventListener('storage', onStorage)
    document.removeEventListener('visibilitychange', update)
    if (surface === 'room') {
      try { releasePresentation(id) } catch { /* unavailable */ }
    }
  }
  onMounted(start)
  onActivated(start)
  onDeactivated(stop)
  onUnmounted(stop)
  return suspended
}

export type ChatRoomDismissGuard = () => boolean | Promise<boolean>
export const chatRoomDismissGuardKey: InjectionKey<(guard: ChatRoomDismissGuard) => () => void> = Symbol('chat-room-dismiss-guard')

export function useChatRoomDismissGuard(guard: ChatRoomDismissGuard) {
  const unregister = inject(chatRoomDismissGuardKey, undefined)?.(guard)
  if (unregister) onScopeDispose(unregister)
}
