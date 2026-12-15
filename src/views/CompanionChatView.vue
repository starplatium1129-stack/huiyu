<template>
  <article ref="surfaceRef" class="companion-dialogue-window" :data-character="activeChar" :data-desktop="Boolean(bridge) || undefined"
    :data-dock-side="docked ? dockSide : undefined" @keydown.esc="onEscape"
    @dragover.prevent @drop="attachments.onImageDrop" @paste="attachments.onImagePaste">
    <section class="companion-dialogue" aria-label="角色对白">
      <header class="companion-dialogue-heading" @pointerdown="startWindowDrag">
        <div class="companion-dialogue-identity">
          <CompanionCharacterPicker :model-value="activeChar" @update:model-value="switchCharacter" />
        </div>
        <div class="companion-dialogue-controls">
          <CompanionImportRecoveryDialog :recovery="attachments.importRecovery" :character-id="activeChar" compact />
          <StudioTooltip :content="historyOpen ? '回到最近消息' : '回看对话'">
            <button type="button" :aria-label="historyOpen ? '回到最近消息' : '回看对话'"
              :aria-expanded="historyOpen" aria-controls="companion-dialogue-history"
              @click="historyOpen = !historyOpen; speechSettingsOpen = false"><ArchiveIcon name="chat" /></button>
          </StudioTooltip>
          <StudioTooltip content="对白设置">
            <button ref="speechSettingsTrigger" type="button" aria-label="对白设置" :aria-expanded="speechSettingsOpen"
              aria-controls="companion-dialogue-preferences" @click="speechSettingsOpen = !speechSettingsOpen"><ArchiveIcon name="gear" /></button>
          </StudioTooltip>
          <StudioTooltip v-if="bridge?.setChatDocked" anchor :content="docking ? '正在调整贴靠…' : docked ? '解除贴靠' : '贴靠桌宠'">
            <button type="button" :disabled="docking" :aria-pressed="docked" :aria-label="docked ? '解除贴靠' : '贴靠桌宠'"
              @click="toggleDock"><ArchiveIcon name="pin" /></button>
          </StudioTooltip>
          <StudioTooltip content="收起对白（Esc）">
            <button type="button" aria-label="收起对白" @click="closeWindow"><ArchiveIcon name="close" /></button>
          </StudioTooltip>
        </div>
      </header>
      <ChatStoryPicker v-if="storyBranches.length > 1" :branch-id="branchId" :branches="storyBranches" :disabled="!bridge || replyPending || storyBusy || attachments.sendingImage.value"
        @select="handleStoryAction({ kind: 'switch-branch', branchId: $event })" />

      <section v-if="speechSettingsOpen" ref="speechSettingsPanel" tabindex="-1" id="companion-dialogue-preferences" class="companion-dialogue-preferences" aria-label="对白设置">
        <div class="companion-dialogue-preference-actions">
          <button type="button" @click="openFullRoom"><ArchiveIcon name="gear" />聊天连接与记忆</button>
          <AppearanceButton compact />
        </div>
        <Suspense>
          <SpeechInputSettings :data-character="activeChar" @save="onSpeechSettingsSaved" @close="speechSettingsOpen = false" />
          <template #fallback><p role="status">正在读取语音设置…</p></template>
        </Suspense>
      </section>

      <section v-show="!speechSettingsOpen" :inert="speechSettingsOpen || undefined" :aria-hidden="speechSettingsOpen || undefined" id="companion-dialogue-history" class="companion-dialogue-history" aria-label="最近对话">
        <div ref="listRef" v-content-motion:up="activeChar" class="companion-dialogue-history-list" :class="{ 'is-following': !showLatest }"
          :aria-busy="replyPending" role="log" tabindex="0" aria-label="对话记录" aria-live="off" @scroll.capture="speechSettingsOpen && $event.stopImmediatePropagation()">
          <div v-if="!displayedMessages.length" class="companion-dialogue-message" data-role="assistant">
            <div class="companion-dialogue-avatar" :data-chibi="Boolean(chibiAvatars[activeChar]) || undefined" aria-hidden="true"><RuntimeImage :src="avatar" alt=""><template #fallback>{{ currentCharacter.name.slice(0, 1) }}</template></RuntimeImage></div>
            <div class="companion-dialogue-bubble"><p class="companion-dialogue-line">{{ currentCharacter.greeting }}</p></div>
          </div>
          <div v-for="{ message: msg, bubbles } in displayedMessages" :key="msg.replyId || msg.mid" class="companion-dialogue-message" :data-role="msg.role" :data-message-id="msg.mid"
            role="group" :aria-label="msg.role === 'user' ? '你的消息' : `${currentCharacter.name}的回复`">
            <div v-if="msg.role === 'assistant'" class="companion-dialogue-avatar" :data-chibi="Boolean(chibiAvatars[activeChar]) || undefined" aria-hidden="true"><RuntimeImage :src="avatar" alt=""><template #fallback>{{ currentCharacter.name.slice(0, 1) }}</template></RuntimeImage></div>
            <div class="companion-dialogue-bubbles">
              <div v-for="(text, index) in bubbles" :key="index" class="companion-dialogue-bubble"
                v-content-motion:up="(index === 0 ? arrivingMessages.has(msg.mid) : liveState.busy && msg.mid === latestReply?.mid) ? `${msg.mid}:${index}` : false">
                <div v-if="index === 0" class="companion-dialogue-speaker">
                  <span aria-hidden="true">{{ msg.role === 'user' ? '你' : currentCharacter.name }}</span>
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
                    class="companion-dialogue-waiting" :label="liveState.toolActivity || (liveState.thinking ? '思考中…' : '正在回复…')" animated />
                  <small v-if="msg.stopped">回复已停止</small>
                  <ChatReplyVariants :message="msg" :disabled="!bridge || replyPending || storyBusy || attachments.sendingImage.value"
                    @select="handleStoryAction({ kind: 'select-variant', messageId: msg.mid, variantId: $event })" />
                </template>
              </div>
            </div>
          </div>
        </div>
        <button v-if="showLatest" class="companion-dialogue-latest" type="button" @click="listRef?.focus({ preventScroll: true }); latest()">回到最新消息<ArchiveIcon name="chevron-down" /></button>
        <div v-if="liveState.speaking || speechSessionActive || quietHint" class="companion-dialogue-presence" role="status">
          <span v-if="liveState.speaking"><ArchiveIcon name="sound" />正在说话</span>
          <span v-if="quietHint"><ArchiveIcon name="moon" />安静时段</span>
          <button v-if="speechSessionActive" type="button" @click="onSpeechSessionEnd">结束连续对话<ArchiveIcon name="close" /></button>
        </div>
      </section>
    </section>

    <div v-if="!liveState.chatReady" class="companion-dialogue-connection" role="status">
      <span>聊天还未连接</span><button type="button" @click="openFullRoom">连接设置<ArchiveIcon name="chevron-down" /></button>
    </div>
    <section v-if="selectedImage" class="companion-dialogue-attachment" aria-label="待发送的图片">
      <img :src="selectedImage.previewUrl" :alt="`待发送：${selectedImage.name}`" />
      <div><strong>{{ selectedImage.name }}</strong></div>
      <button type="button" aria-label="移除待发送的图片" @click="attachments.cancelImageInput"><ArchiveIcon name="close" /></button>
      <button class="companion-dialogue-image-generate" type="button" :disabled="!attachments.canGenerateImage.value"
        @click="attachments.sendPendingImage('generate-from-image')"><ArchiveIcon name="palette" />反推并生成</button>
    </section>
    <input ref="imageInputRef" class="sr-only" type="file" tabindex="-1" aria-hidden="true" accept="image/png,image/jpeg,image/webp" @change="attachments.onImageInputChange" />
    <ConversationComposer class="companion-dialogue-composer" density="compact" :has-tools="Boolean(bridge) || speechReady">
      <template #tools>
      <StudioTooltip v-if="bridge" anchor :content="attachments.preparingImage.value ? '正在准备图片…' : liveState.textOnly ? '添加图片用于反推并生成' : '发送图片，也可粘贴或拖入图片'">
        <button class="companion-dialogue-microphone" type="button" aria-label="添加图片" :disabled="attachments.preparingImage.value"
          @click="attachments.pickImage"><ArchiveIcon name="image" /></button>
      </StudioTooltip>
      <StudioTooltip v-if="bridge && !liveState.textOnly" anchor :content="!liveState.chatReady ? '请先连接聊天模型' : attachments.capturingScreen.value ? '可按停止取消看屏' : replyPending || attachments.sendingImage.value ? '请等待当前回复或图片发送完成' : '确认后截取一次主屏幕，交给当前模型识别'">
        <button class="companion-dialogue-microphone companion-dialogue-screen" type="button" aria-label="看屏幕"
          :aria-busy="attachments.capturingScreen.value" :disabled="!liveState.chatReady || replyPending || attachments.sendingImage.value"
          @click="attachments.onCaptureAndInspectScreen">
          <ArchiveIcon name="eye" />{{ attachments.capturingScreen.value ? '看屏中…' : '看屏幕' }}
        </button>
      </StudioTooltip>
      <StudioTooltip v-if="speechReady" anchor :content="speechError || (replyPending ? '请等待当前回复完成' : speechSettingsOpen ? '关闭对白设置后可按住说话' : speechButtonText)">
        <button class="companion-dialogue-microphone" type="button" :data-state="speechState"
          :aria-label="speechButtonText" :disabled="speechButtonDisabled"
          @pointerdown.prevent="speechHold.pointerDown" @pointerup="speechHold.pointerUp" @pointercancel="speechHold.pointerCancel" @lostpointercapture="speechHold.pointerCancel"
          @keydown.space.prevent="speechHold.keyDown" @keydown.enter.prevent="speechHold.keyDown" @keyup="speechHold.keyUp"
          @blur="speechHold.cancelHeld"><ArchiveIcon name="sound" /></button>
      </StudioTooltip>
      </template>
      <label class="sr-only" for="dialogue-chat-input">桌宠聊天输入</label>
      <textarea id="dialogue-chat-input" ref="inputRef" v-model="inputText" rows="1" maxlength="16000" class="companion-dialogue-input"
        :placeholder="`对${currentCharacter.name}说…`"
        @input="onInput" @keydown.enter.exact="submitChatOnEnter($event, sendChat)"></textarea>
      <template #commit>
        <StudioTooltip anchor :content="attachments.capturingScreen.value ? '取消看屏' : interruptible ? '停止回复或语音' : !bridge ? '请在桌面客户端中发送消息' : !liveState.chatReady ? '请先连接聊天模型' : selectedImage && liveState.textOnly ? '当前模型支持文字聊天，移除图片即可发文字' : selectedImage ? '发送图片' : !inputText.trim() ? '先写一条消息' : '发送 · Enter（Shift+Enter 换行）'">
          <button id="dialogue-chat-submit" class="companion-dialogue-send" type="button" :aria-label="attachments.capturingScreen.value ? '取消看屏' : interruptible ? '停止回复或语音' : selectedImage ? '发送图片' : '发送消息'"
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
    <p v-else-if="attachments.preparingImage.value" class="companion-dialogue-feedback" role="status">正在准备图片…</p>
    <p class="sr-only" role="status" aria-live="polite">{{ !replyPending ? latestReply?.content : '' }}</p>
  </article>
</template>

<script setup lang="ts">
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
