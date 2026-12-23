import { watch } from 'vue'
import { textOnlyChatProvider } from '@/config/chatProviderIdentity'
import { publishCompanionLiveState } from '@/storage/companionLiveState'
import { isChatRelayCancelled, publishChatReceipt, screenRelayAuthority } from '../../utils/companionChatRelay.ts'
import { parseCompanionChatImage } from '@/utils/chatStorageSchema'
import { assertWorkspaceMediaAuthority } from '@/platform/desktop/workspaceMediaSource'
import { loadActiveCompanion } from '@/router/companionResources'
import type { CompanionChatCommand } from '@/types/companion'
import type { useCharacterRoomSession } from './useCharacterRoomSession'
import type { useCompanionScreenTarget } from './useCompanionScreenTarget'
import { tComposablesCompanion } from '@/i18n/composablesCompanion'

interface RelayControls {
  desktop: boolean
  isAlive(): boolean
  cancelCapture(): void
  stopScreenWatch(): void
  startConversation(): void
}

/** The character window owns the writer; the dialogue receives only its published state and receipts. */
export function useCompanionWorkspaceRelay(
  room: ReturnType<typeof useCharacterRoomSession>,
  screenTarget: ReturnType<typeof useCompanionScreenTarget>,
  controls: RelayControls,
) {
  const {
    busy, storyBusy, thinkingActivity, toolActivity, isSpeaking, voiceActive, activeChar, chatReady,
    chatProvider, strataVision, chatError, branchId, handleSend, handleStoryAction, switchCharacter, stopEverything,
  } = room

  function publishLiveState() {
    if (!controls.desktop) return
    try {
      publishCompanionLiveState({
        busy: busy.value || storyBusy.value,
        thinking: Boolean(thinkingActivity.value || toolActivity.value),
        toolActivity: toolActivity.value,
        speaking: isSpeaking.value,
        voiceActive: voiceActive.value,
        activeChar: activeChar.value,
        chatReady: chatReady.value,
        textOnly: textOnlyChatProvider(chatProvider.value, strataVision.value),
        screenTarget: screenTarget.value,
        chatError: chatError.value,
        ts: Date.now(),
      })
    } catch { /* 隐私模式忽略 */ }
  }
  watch([busy, storyBusy, thinkingActivity, toolActivity, isSpeaking, voiceActive, activeChar, chatReady,
    chatProvider, strataVision, screenTarget, chatError], publishLiveState, { flush: 'sync' })

  let switchRevision = 0
  function onChatCommand(payload: CompanionChatCommand) {
    if (!controls.isAlive()) return
    if (payload.command === 'send' && typeof payload.text === 'string' && payload.text.trim()) {
      if (payload.character && payload.character !== activeChar.value) { publishChatReceipt(payload.requestId, false); return }
      const image = parseCompanionChatImage(payload.image)
      if (payload.image && !image || payload.action && (payload.action !== 'generate-from-image' || !image)) {
        publishChatReceipt(payload.requestId, false); return
      }
      // Repository images keep their media authority. A raw screen frame instead
      // carries the exact recipient revision shown in the dialogue confirmation.
      const frame = payload.imageUrl && !image
      const target = screenTarget.value
      if (frame && (!target || payload.imageAuthority !== screenRelayAuthority(target) || isChatRelayCancelled(payload.requestId))) {
        publishChatReceipt(payload.requestId, false)
        return
      }
      const screen = frame && target ? {
        origin: target.origin, native: true, current: () => screenTarget.value === target,
      } : undefined
      // handleSend calls this admission only after acquiring its chat writer.
      const accept = (accepted: boolean) => {
        if (accepted && screen && !screen.current()) { publishChatReceipt(payload.requestId, false); return false }
        if (accepted && image) {
          try { assertWorkspaceMediaAuthority(payload.imageAuthority || '') }
          catch { publishChatReceipt(payload.requestId, false); return false }
        }
        return publishChatReceipt(payload.requestId, accepted)
      }
      handleSend(payload.text, payload.imageUrl, accept, {
        screen, ...(image ? { image, imageAuthority: payload.imageAuthority } : {}), ...(payload.action ? { action: payload.action } : {}),
      })
    } else if (payload.command === 'story-action' && payload.storyAction && payload.requestId) {
      if (payload.character !== activeChar.value || payload.branchId !== branchId.value) { publishChatReceipt(payload.requestId, false); return }
      handleStoryAction(payload.storyAction, accepted => publishChatReceipt(payload.requestId, accepted), payload.branchId, () => isChatRelayCancelled(payload.requestId))
    } else if (payload.command === 'switch-character' && payload.character) {
      const character = payload.character, revision = ++switchRevision
      if (character === activeChar.value) return
      controls.cancelCapture()
      controls.stopScreenWatch()
      controls.startConversation()
      // Changing to a built-in character must not depend on the whole
      // imported-card directory being online. Only the latest pick wins.
      const current = activeChar.value
      void loadActiveCompanion(character).then(() => {
        if (!controls.isAlive() || revision !== switchRevision || current !== activeChar.value) return
        switchCharacter(character)
        if (character !== activeChar.value) room.setError(tComposablesCompanion('charNotFoundReselect'), 'warning')
      }).catch(() => {
        if (controls.isAlive() && revision === switchRevision && current === activeChar.value) room.setError(tComposablesCompanion('charLoadFailedReselect'), 'warning')
      })
    } else if (payload.command === 'stop') {
      controls.cancelCapture()
      stopEverything()
    }
  }
  return { publishLiveState, onChatCommand }
}
