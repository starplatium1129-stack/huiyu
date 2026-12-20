<template>
  <article ref="surfaceRef" class="companion-dialogue-window" :data-character="activeChar" :data-desktop="Boolean(bridge) || undefined"
    :data-dock-side="docked ? dockSide : undefined" @keydown.esc="onEscape"
    @dragover.prevent @drop="attachments.onImageDrop" @paste="attachments.onImagePaste">
    <section class="companion-dialogue" :aria-label="companionDialogueText('dialogue')">
      <header class="companion-dialogue-heading" @pointerdown="startWindowDrag">
        <div class="companion-dialogue-identity">
          <CompanionCharacterPicker :model-value="activeChar" @update:model-value="switchCharacter" />
        </div>
        <div class="companion-dialogue-controls">
          <CompanionImportRecoveryDialog :recovery="attachments.importRecovery" :character-id="activeChar" compact />
          <StudioTooltip :content="historyOpen ? companionDialogueText('backRecent') : companionDialogueText('reviewDialogue')">
            <button type="button" :aria-label="historyOpen ? companionDialogueText('backRecent') : companionDialogueText('reviewDialogue')"
              :aria-expanded="historyOpen" aria-controls="companion-dialogue-history"
              @click="historyOpen = !historyOpen; speechSettingsOpen = false"><ArchiveIcon name="chat" /></button>
          </StudioTooltip>
          <StudioTooltip :content="companionDialogueText('dialogueSettings')">
            <button ref="speechSettingsTrigger" type="button" :aria-label="companionDialogueText('dialogueSettings')" :aria-expanded="speechSettingsOpen"
              aria-controls="companion-dialogue-preferences" @click="speechSettingsOpen = !speechSettingsOpen"><ArchiveIcon name="gear" /></button>
          </StudioTooltip>
          <StudioTooltip v-if="bridge?.setChatDocked" anchor :content="docking ? companionDialogueText('adjustingDock') : docked ? companionDialogueText('undock') : companionDialogueText('dockCompanion')">
            <button type="button" :disabled="docking" :aria-pressed="docked" :aria-label="docked ? companionDialogueText('undock') : companionDialogueText('dockCompanion')"
              @click="toggleDock"><ArchiveIcon name="pin" /></button>
          </StudioTooltip>
          <StudioTooltip :content="companionDialogueText('hideDialogueEsc')">
            <button type="button" :aria-label="companionDialogueText('hideDialogue')" @click="closeWindow"><ArchiveIcon name="close" /></button>
          </StudioTooltip>
        </div>
      </header>
      <ChatStoryPicker v-if="storyBranches.length > 1" :branch-id="branchId" :branches="storyBranches" :disabled="!bridge || replyPending || storyBusy || attachments.sendingImage.value"
        @select="handleStoryAction({ kind: 'switch-branch', branchId: $event })" />

      <section v-if="speechSettingsOpen" ref="speechSettingsPanel" tabindex="-1" id="companion-dialogue-preferences" class="companion-dialogue-preferences" :aria-label="companionDialogueText('dialogueSettings')">
        <div class="companion-dialogue-preference-actions">
          <button type="button" @click="openFullRoom"><ArchiveIcon name="gear" />{{ companionDialogueText('connectionAndMemory') }}</button>
          <AppearanceButton compact />
        </div>
        <Suspense>
          <SpeechInputSettings :data-character="activeChar" @save="onSpeechSettingsSaved" @close="speechSettingsOpen = false" />
          <template #fallback><p role="status">{{ companionDialogueText('loadingSpeechSettings') }}</p></template>
        </Suspense>
      </section>

      <section v-show="!speechSettingsOpen" :inert="speechSettingsOpen || undefined" :aria-hidden="speechSettingsOpen || undefined" id="companion-dialogue-history" class="companion-dialogue-history" :aria-label="companionCommonText('recentChat')">
        <div ref="listRef" v-content-motion:up="activeChar" class="companion-dialogue-history-list" :class="{ 'is-following': !showLatest }"
          :aria-busy="replyPending" role="log" tabindex="0" :aria-label="companionDialogueText('chatLog')" aria-live="off" @scroll.capture="speechSettingsOpen && $event.stopImmediatePropagation()">
          <div v-if="!displayedMessages.length" class="companion-dialogue-message" data-role="assistant">
            <div class="companion-dialogue-avatar" :data-chibi="Boolean(chibiAvatars[activeChar]) || undefined" aria-hidden="true"><RuntimeImage :src="avatar" alt=""><template #fallback>{{ currentCharacter.name.slice(0, 1) }}</template></RuntimeImage></div>
            <div class="companion-dialogue-bubble"><p class="companion-dialogue-line">{{ currentCharacter.greeting }}</p></div>
          </div>
          <div v-for="{ message: msg, bubbles } in displayedMessages" :key="msg.replyId || msg.mid" class="companion-dialogue-message" :data-role="msg.role" :data-message-id="msg.mid"
            role="group" :aria-label="msg.role === 'user' ? companionDialogueText('yourMessage') : companionDialogueText('characterReply', { name: currentCharacter.name })">
            <div v-if="msg.role === 'assistant'" class="companion-dialogue-avatar" :data-chibi="Boolean(chibiAvatars[activeChar]) || undefined" aria-hidden="true"><RuntimeImage :src="avatar" alt=""><template #fallback>{{ currentCharacter.name.slice(0, 1) }}</template></RuntimeImage></div>
            <div class="companion-dialogue-bubbles">
              <div v-for="(text, index) in bubbles" :key="index" class="companion-dialogue-bubble"
                v-content-motion:up="(index === 0 ? arrivingMessages.has(msg.mid) : liveState.busy && msg.mid === latestReply?.mid) ? `${msg.mid}:${index}` : false">
                <div v-if="index === 0" class="companion-dialogue-speaker">
                  <span aria-hidden="true">{{ msg.role === 'user' ? companionCommonText('you') : currentCharacter.name }}</span>
                  <ChatMessageActions :can-copy="Boolean(msg.content)" :can-remember="false" :remembered="false" :can-play="false" :playing="false"
                    :can-regenerate="Boolean(bridge && liveState.chatReady && canRegenerateMessage(msg.mid))" :reply-missing="msg.role === 'user'"
                    :can-fork="Boolean(bridge && msg.content)" :story-disabled="replyPending || storyBusy || attachments.sendingImage.value"
                    @copy="copyMessage(msg.content)" @regenerate="handleStoryAction({ kind: 'regenerate', messageId: msg.mid })"
                    @fork="handleStoryAction({ kind: 'fork', messageId: msg.mid })" />
                </div>
                <p v-if="text" class="companion-dialogue-line"
                  :class="{ 'is-streaming': index === bubbles.length - 1 && liveState.busy && msg.mid === latestReply?.mid }">
                  <ChatMessageText :text="text" :streaming="liveState.busy && msg.mid === latestReply?.mid" :regex-rules="messageRegexRules" />
                </p>
                <template v-if="index === bubbles.length - 1">
                  <ChatMessageAttachments :message="msg" />
                  <ChatTurnIndicator v-if="!msg.content && !msg.drawingBatchId && msg.mid === latestReply?.mid && replyPending"
                    class="companion-dialogue-waiting" :label="liveState.toolActivity || (liveState.thinking ? companionCommonText('thinking') : companionCommonText('replying'))" animated />
                  <small v-if="msg.stopped">{{ companionDialogueText('replyStopped') }}</small>
                  <ChatReplyVariants :message="msg" :disabled="!bridge || replyPending || storyBusy || attachments.sendingImage.value"
                    @select="handleStoryAction({ kind: 'select-variant', messageId: msg.mid, variantId: $event })" />
                </template>
              </div>
            </div>
          </div>
        </div>
        <button v-if="showLatest" class="companion-dialogue-latest" type="button" @click="listRef?.focus({ preventScroll: true }); latest()">{{ companionDialogueText('backToNewest') }}<ArchiveIcon name="chevron-down" /></button>
        <div v-if="liveState.speaking || speechSessionActive || quietHint" class="companion-dialogue-presence" role="status">
          <span v-if="liveState.speaking"><ArchiveIcon name="sound" />{{ companionDialogueText('speaking') }}</span>
          <span v-if="quietHint"><ArchiveIcon name="moon" />{{ companionCommonText('quietHours') }}</span>
          <button v-if="speechSessionActive" type="button" @click="onSpeechSessionEnd">{{ companionCommonText('endContinuous') }}<ArchiveIcon name="close" /></button>
        </div>
      </section>
    </section>

    <div v-if="!liveState.chatReady" class="companion-dialogue-connection" role="status">
      <span>{{ companionDialogueText('disconnected') }}</span><button type="button" @click="openFullRoom">{{ companionDialogueText('connectionSettings') }}<ArchiveIcon name="chevron-down" /></button>
    </div>
    <section v-if="selectedImage" class="companion-dialogue-attachment" :aria-label="companionDialogueText('pendingImage')">
      <img :src="selectedImage.previewUrl" :alt="companionDialogueText('pendingImageName', { name: selectedImage.name })" />
      <div><strong>{{ selectedImage.name }}</strong></div>
      <button type="button" :aria-label="companionDialogueText('removePendingImage')" @click="attachments.cancelImageInput"><ArchiveIcon name="close" /></button>
      <button class="companion-dialogue-image-generate" type="button" :disabled="!attachments.canGenerateImage.value"
        @click="attachments.sendPendingImage('generate-from-image')"><ArchiveIcon name="palette" />{{ companionDialogueText('analyzeAndGenerate') }}</button>
    </section>
    <input ref="imageInputRef" class="sr-only" type="file" tabindex="-1" aria-hidden="true" accept="image/png,image/jpeg,image/webp" @change="attachments.onImageInputChange" />
    <ConversationComposer class="companion-dialogue-composer" density="compact" :has-tools="Boolean(bridge) || speechReady">
      <template #tools>
      <StudioTooltip v-if="bridge" anchor :content="attachments.preparingImage.value ? companionDialogueText('preparingImage') : liveState.textOnly ? companionDialogueText('addAnalysisImage') : companionDialogueText('sendPasteDrop')">
        <button class="companion-dialogue-microphone" type="button" :aria-label="companionDialogueText('addImage')" :disabled="attachments.preparingImage.value"
          @click="attachments.pickImage"><ArchiveIcon name="image" /></button>
      </StudioTooltip>
      <StudioTooltip v-if="bridge && !liveState.textOnly" anchor :content="!liveState.chatReady ? companionDialogueText('connectChatFirst') : attachments.capturingScreen.value ? companionDialogueText('stopCancelsCapture') : replyPending || attachments.sendingImage.value ? companionDialogueText('waitForImage') : companionDialogueText('captureOnceConsent')">
        <button class="companion-dialogue-microphone companion-dialogue-screen" type="button" :aria-label="companionCommonText('inspectScreen')"
          :aria-busy="attachments.capturingScreen.value" :disabled="!liveState.chatReady || replyPending || attachments.sendingImage.value"
          @click="attachments.onCaptureAndInspectScreen">
          <ArchiveIcon name="eye" />{{ attachments.capturingScreen.value ? companionDialogueText('inspectingScreen') : companionCommonText('inspectScreen') }}
        </button>
      </StudioTooltip>
      <StudioTooltip v-if="speechReady" anchor :content="speechError || (replyPending ? companionDialogueText('waitForReply') : speechSettingsOpen ? companionDialogueText('closeSettingsToTalk') : speechButtonText)">
        <button class="companion-dialogue-microphone" type="button" :data-state="speechState"
          :aria-label="speechButtonText" :disabled="speechButtonDisabled"
          @pointerdown.prevent="speechHold.pointerDown" @pointerup="speechHold.pointerUp" @pointercancel="speechHold.pointerCancel" @lostpointercapture="speechHold.pointerCancel"
          @keydown.space.prevent="speechHold.keyDown" @keydown.enter.prevent="speechHold.keyDown" @keyup="speechHold.keyUp"
          @blur="speechHold.cancelHeld"><ArchiveIcon name="sound" /></button>
      </StudioTooltip>
      </template>
      <label class="sr-only" for="dialogue-chat-input">{{ companionCommonText('chatInput') }}</label>
      <textarea id="dialogue-chat-input" ref="inputRef" v-model="inputText" rows="1" maxlength="16000" class="companion-dialogue-input"
        :placeholder="companionCommonText('messageCharacter', { name: currentCharacter.name })"
        @input="onInput" @keydown.enter.exact="submitChatOnEnter($event, sendChat)"></textarea>
      <template #commit>
        <StudioTooltip anchor :content="attachments.capturingScreen.value ? companionCommonText('cancelWatch') : interruptible ? companionDialogueText('stopReplyVoice') : !bridge ? companionDialogueText('desktopSendOnly') : !liveState.chatReady ? companionDialogueText('connectChatFirst') : selectedImage && liveState.textOnly ? companionDialogueText('removeImageForText') : selectedImage ? companionDialogueText('sendImage') : !inputText.trim() ? companionDialogueText('writeMessageFirst') : companionDialogueText('enterToSend')">
          <button id="dialogue-chat-submit" class="companion-dialogue-send" type="button" :aria-label="attachments.capturingScreen.value ? companionCommonText('cancelWatch') : interruptible ? companionDialogueText('stopReplyVoice') : selectedImage ? companionDialogueText('sendImage') : companionDialogueText('sendMessage')"
            :data-interrupt="interruptible || undefined" :disabled="!interruptible && (selectedImage ? !attachments.canSendImage.value : !canSend)"
            @click="handleSubmitClick($event)">
            <ArchiveIcon class="dialogue-send-icon" name="send" /><ArchiveIcon class="dialogue-stop-icon" name="stop" />
          </button>
        </StudioTooltip>
      </template>
    </ConversationComposer>
    <p v-if="liveState.toolActivity && (latestReply?.content || latestReply?.drawingBatchId || !latestReply)" class="companion-dialogue-feedback" role="status">{{ liveState.toolActivity }}</p>
    <p v-if="errorText || liveState.chatError || speechState === 'error' && speechError || noticeText" class="companion-dialogue-feedback"
      :data-error="Boolean(errorText || liveState.chatError || speechState === 'error' && speechError)" role="status">{{ errorText || liveState.chatError || (speechState === 'error' ? speechError : '') || noticeText }}</p>
    <p v-else-if="speechState === 'acquiring' || speechState === 'capturing' || speechState === 'recognizing'"
      class="companion-dialogue-feedback" role="status">{{ speechButtonText }}</p>
    <p v-else-if="attachments.preparingImage.value" class="companion-dialogue-feedback" role="status">{{ companionDialogueText('preparingImage') }}</p>
    <p class="sr-only" role="status" aria-live="polite">{{ !replyPending ? latestReply?.content : '' }}</p>
  </article>
</template>

<script setup lang="ts">
import { companionCommonText } from '@/i18n/companionCommon'
import { companionDialogueText } from '@/i18n/companionDialogue'
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import AppearanceButton from '@/components/AppearanceButton.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import ChatMessageText from '@/components/ChatMessageText.vue'
import ChatMessageAttachments from '@/components/ChatMessageAttachments.vue'
import ChatTurnIndicator from '@/components/ChatTurnIndicator.vue'
import ConversationComposer from '@/components/ConversationComposer.vue'
import ChatReplyVariants from '@/components/ChatReplyVariants.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import CompanionCharacterPicker from '@/components/CompanionCharacterPicker.vue'
import CompanionImportRecoveryDialog from '@/components/CompanionImportRecoveryDialog.vue'
import { chatMessageBubbles, submitChatOnEnter } from '@/composables/chat/chatWindowHelpers'
import { suppressAccidentalStop } from '@/utils/drawingFeedback'
import { useCompanionChatWindow, useInlinePanelFocus } from '@/composables/chat/useCompanionChatWindow'
import { useCompanionDialogueSurface } from '@/composables/chat/useCompanionDialogueSurface'
import { useChatMessageArrival } from '@/composables/chat/chatWindowHelpers'
import { useChatRpSettings } from '@/composables/chat/useChatRpSettings'
import { characterArtEntry } from '@/platform/characterArtState'
import { resolveCompanionAvatar } from '@/utils/companionRegistry'
import { companionChatAvatars as chibiAvatars } from '@/config/companionChatAvatars'
import '@/assets/css/companion-dialogue.css'

const SpeechInputSettings = defineAsyncComponent(() => import('@/components/SpeechInputSettings.vue'))
const ChatStoryPicker = defineAsyncComponent(() => import('@/components/ChatStoryPicker.vue'))
const ChatMessageActions = defineAsyncComponent(() => import('@/components/ChatMessageActions.vue'))
const {
  attachments, activeChar, currentCharacter, bridge, switchCharacter, openFullRoom, closeWindow, startWindowDrag,
  noticeText, quietHint, listRef, visibleMessages, liveState, inputRef, inputText,
  branchId, storyBranches, storyBusy, handleStoryAction, canRegenerateMessage,
  onInput, onSend, speechReady, speechState, speechError, speechButtonDisabled,
  speechHold, speechButtonText, speechSettingsOpen,
  onStop, canSend, sending, errorText, speechSessionActive, onSpeechSessionEnd, onSpeechSettingsSaved,
  hasNew: showLatest, latest, copyMessage, docked, docking, toggleDock,
} = useCompanionChatWindow()
const selectedImage = attachments.selectedImage, imageInputRef = attachments.imageInputRef
function sendChat() {
  if (selectedImage.value) void attachments.sendPendingImage()
  else onSend()
}
const historyOpen = ref(false)
const speechSettingsTrigger = ref<HTMLElement | null>(null), speechSettingsPanel = ref<HTMLElement | null>(null)
useInlinePanelFocus(speechSettingsOpen, () => speechSettingsPanel.value, speechSettingsTrigger)
const { surfaceRef, dockSide } = useCompanionDialogueSurface(Boolean(bridge))
const rpSettings = useChatRpSettings()
const messageRegexRules = computed(() => rpSettings.rpState.value.regexRules)
const displayedMessages = computed(() => (historyOpen.value ? visibleMessages.value : visibleMessages.value.slice(-12))
  .map(message => ({ message, bubbles: chatMessageBubbles(message, rpSettings.activePreset.value.disableBubbleSplit) })))
const arrivingMessages = useChatMessageArrival(() => visibleMessages.value, () => `${activeChar.value}:${branchId.value}`, () => replyPending.value)
const interruptible = computed(() => replyPending.value || liveState.speaking || liveState.voiceActive || attachments.sendingImage.value)
const avatar = computed(() => chibiAvatars[activeChar.value] || characterArtEntry(activeChar.value)?.thumbnailUrl || resolveCompanionAvatar(activeChar.value)?.avatar.thumbnailUrl || currentCharacter.value.image)
const latestReply = computed(() => {
  const last = visibleMessages.value.at(-1)
  return last?.role === 'assistant' ? last : undefined
})
const replyPending = computed(() => sending.value || liveState.busy || liveState.thinking)
let viewAlive = true, historyRevision = 0, settingsRevision = 0
let settingsReading: { character: string; history: boolean; top: number; following: boolean; anchor?: HTMLElement; offset: number } | undefined
watch(speechSettingsOpen, open => {
  const revision = ++settingsRevision
  if (open) {
    const list = listRef.value
    const anchor = list && [...list.querySelectorAll<HTMLElement>('[data-message-id]')].find(row => row.getBoundingClientRect().bottom > list.getBoundingClientRect().top)
    settingsReading = list ? { character: activeChar.value, history: historyOpen.value, top: list.scrollTop, anchor,
      offset: anchor ? anchor.getBoundingClientRect().top - list.getBoundingClientRect().top : 0,
      following: !showLatest.value } : undefined
    return
  }
  const reading = settingsReading; settingsReading = undefined
  void nextTick().then(() => {
    if (!viewAlive || revision !== settingsRevision || speechSettingsOpen.value || !listRef.value
      || reading && (reading.character !== activeChar.value || reading.history !== historyOpen.value)) return
    if (!reading || reading.following) void latest()
    else if (reading.anchor?.isConnected && listRef.value.contains(reading.anchor)) {
      listRef.value.scrollTop += reading.anchor.getBoundingClientRect().top - listRef.value.getBoundingClientRect().top - reading.offset
    } else listRef.value.scrollTop = reading.top
  })
}, { flush: 'sync' })
watch(historyOpen, async open => {
  const revision = ++historyRevision
  await nextTick()
  if (!viewAlive || revision !== historyRevision || speechSettingsOpen.value || open !== historyOpen.value) return
  if (open && listRef.value) listRef.value.scrollTop = 0
  else void latest()
})
onBeforeUnmount(() => { viewAlive = false; historyRevision++; settingsRevision++ })
watch(activeChar, () => { historyOpen.value = false; speechSettingsOpen.value = false })
function onEscape(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || document.querySelector('dialog[open]')) return
  event.preventDefault()
  if (speechSettingsOpen.value) speechSettingsOpen.value = false
  else if (historyOpen.value) historyOpen.value = false
  else closeWindow()
}

let interruptibleSince = 0
watch(interruptible, (active, prev) => {
  if (active && !prev) interruptibleSince = Date.now()
  else if (!active) interruptibleSince = 0
}, { immediate: true })
function handleSubmitClick(event: MouseEvent) {
  if (!interruptible.value) { sendChat(); return }
  if (interruptibleSince > 0 && suppressAccidentalStop(event.detail, Date.now() - interruptibleSince)) return
  onStop()
}
</script>
