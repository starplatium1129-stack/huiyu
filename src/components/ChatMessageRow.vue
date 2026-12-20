<template>
  <div class="message" :class="[message.role, { streaming, speaking: playing }]" :data-mid="message.mid" :data-has-copy="Boolean(message.content) || undefined">
    <div v-if="message.role === 'assistant'" class="message-avatar" :data-chibi="chibi || undefined" aria-hidden="true">
      <RuntimeImage :src="avatar" alt=""><template #fallback><ArchiveIcon name="character" /></template></RuntimeImage>
    </div>
    <div class="message-body">
      <form v-if="editing" class="message-edit-form" @submit.prevent="submitEdit">
        <label class="sr-only" :for="`edit-msg-${message.mid}`">{{ chatRoomMessageRowText('edit') }}</label>
        <textarea
          :id="`edit-msg-${message.mid}`"
          ref="editInputRef"
          v-model="editDraft"
          class="textarea message-edit-textarea"
          maxlength="16000"
          rows="3"
          @keydown.esc.stop="closeEdit"
          @keydown.ctrl.enter.prevent="submitEdit"
          @keydown.meta.enter.prevent="submitEdit"
        ></textarea>
        <div class="message-edit-actions">
          <span class="message-edit-hint">{{ chatRoomMessageRowText('shortcuts') }}</span>
          <button type="button" class="btn btn-ghost btn-sm" @click="closeEdit">{{ chatRoomMessageRowText('cancel') }}</button>
          <button type="submit" class="btn btn-primary btn-sm" :disabled="!editDraft.trim() || storyDisabled">{{ chatRoomMessageRowText('save') }}</button>
        </div>
      </form>
      <div v-else ref="bubbleList" class="message-bubbles">
        <div v-for="(text, index) in bubbles" :key="index" class="message-bubble"
          v-content-motion:up="(index === 0 ? arrival : streaming) ? `${message.mid}:${index}` : false">
          <ChatMessageText v-if="text" :text="text" :streaming="streaming" :regex-rules="regexRules" />
          <template v-if="index === bubbles.length - 1">
            <ChatMessageAttachments :message="message" />
            <ChatTurnIndicator v-if="!message.content && !message.drawingBatchId && streaming"
              :label="activity || chatRoomMessageRowText('replying')" animated />
          </template>
        </div>
      </div>
      <span v-if="message.stopped || playing" class="message-note">{{ message.stopped ? chatRoomMessageRowText('stopped') : chatRoomMessageRowText('playing') }}</span>
      <span v-if="message.matchedLore?.length" class="message-note">{{ chatRoomMessageRowText('matches', { value: message.matchedLore.join(' · ') }) }}</span>
      <ChatReplyVariants v-if="message.variants?.length" :message="message" :disabled="storyDisabled" @select="emit('select-variant', $event)" />
    </div>
    <ChatMessageActions :can-quote="!editing && Boolean(message.content)" @quote="quoteVisibleText"
      :can-copy="Boolean(message.content)" :can-remember="Boolean(message.mid && message.content.trim())"
      :remembered="remembered" :can-play="message.role === 'assistant' && Boolean(message.mid && hasAudio(message.mid))"
      :playing="playing" :memories="message.recalledMemories" :matched-lore="message.matchedLore"
      :can-regenerate="canRegenerate" :can-continue="canContinue" :can-edit="canEdit && Boolean(message.content)"
      :can-illustrate="canIllustrate && Boolean(message.content)" :illustrating="illustrating"
      :can-delete="canDelete" :can-truncate="canTruncate" :reply-missing="message.role === 'user'"
      :can-fork="Boolean(message.content)" :story-disabled="storyDisabled"
      @copy="emit('copy', message.content)" @remember="emit('remember', message)" @play="message.mid && emit('play', message.mid)"
      @regenerate="emit('regenerate')" @continue="emit('continue')" @edit="startEdit" @illustrate="emit('illustrate', message)"
      @delete="requestDelete" @truncate="requestTruncate" @fork="emit('fork')" />
  </div>
</template>

<script lang="ts">
import { chatRoomMessageRowText } from '@/i18n/chatRoomMessageRow'

import { defineAsyncComponent } from 'vue'

const ChatReplyVariants = defineAsyncComponent(() => import('@/components/ChatReplyVariants.vue'))
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import ChatMessageText from '@/components/ChatMessageText.vue'
import ChatMessageAttachments from '@/components/ChatMessageAttachments.vue'
import ChatTurnIndicator from '@/components/ChatTurnIndicator.vue'
import ChatMessageActions from '@/components/ChatMessageActions.vue'
import type { ChatMessage } from '@/composables/chat/chatStorageState'
import { chatMessageBubbles } from '@/composables/chat/chatWindowHelpers'
import type { ChatRegexRule } from '@/utils/chatRpSettings'
import { confirmAction } from '@/composables/useConfirm'
import { focusPortalTrigger } from '@/composables/useModalPortalHost'

const props = defineProps<{
  message: ChatMessage
  avatar?: string | null
  chibi: boolean
  streaming: boolean
  arrival?: boolean
  activity?: string
  playing: boolean
  remembered: boolean
  hasAudio: (mid: string) => boolean
  canRegenerate?: boolean
  canContinue?: boolean
  canEdit?: boolean
  canIllustrate?: boolean
  illustrating?: boolean
  canDelete?: boolean
  canTruncate?: boolean
  disableBubbleSplit?: boolean
  regexRules?: readonly ChatRegexRule[]
  storyDisabled?: boolean
}>()
const bubbles = computed(() => chatMessageBubbles(props.message, props.disableBubbleSplit))
const emit = defineEmits<{
  editing: [open: boolean]
  quote: [text: string]
  copy: [text: string]
  remember: [message: ChatMessage]
  play: [mid: string]
  regenerate: []
  continue: []
  edit: [mid: string, content: string]
  illustrate: [message: ChatMessage]
  delete: []
  truncate: []
  fork: []
  'select-variant': [mid: string]
}>()

const bubbleList = ref<HTMLElement>()
function quoteVisibleText() {
  // Quote the displayed text after RP filtering, never hidden reasoning,
  // attachment URLs, tool metadata or a link's underlying destination.
  const blocks = bubbleList.value?.querySelectorAll('.chat-message-rich > :is(p, pre, blockquote)')
  if (blocks) emit('quote', Array.from(blocks, block => block.textContent).join(' ').replace(/\s+/g, ' ').trim())
}

const editing = ref(false)
watch(editing, open => emit('editing', open), { flush: 'sync' })
onBeforeUnmount(() => { if (editing.value) emit('editing', false) })
const editDraft = ref('')
const editInputRef = ref<HTMLTextAreaElement>()
let editOrigin: { trigger: HTMLElement; list: HTMLElement; offset: number } | undefined

function startEdit() {
  if (props.storyDisabled || !props.message.content) return
  // The dropdown returns focus to this row's launcher before running the action.
  const trigger = document.activeElement
  const list = trigger?.closest<HTMLElement>('[role="log"]')
  if (trigger instanceof HTMLElement && list) {
    editOrigin = { trigger, list, offset: trigger.getBoundingClientRect().top - list.getBoundingClientRect().top }
  }
  editDraft.value = props.message.content
  editing.value = true
  void nextTick(() => {
    editInputRef.value?.focus()
  })
}

function closeEdit() {
  editing.value = false
  editDraft.value = ''
  if (!editOrigin) return
  const { trigger, list, offset } = editOrigin
  editOrigin = undefined
  focusPortalTrigger(trigger, true)
  // A long textarea can move the launcher out of view. Anchor the restored
  // bubble, not the removed form, without overriding a newer focus change.
  void nextTick(() => {
    if (document.activeElement !== trigger || !list.contains(trigger)) return
    const rect = trigger.getBoundingClientRect()
    const target = Math.max(0, Math.min(offset, list.clientHeight - rect.height))
    const delta = rect.top - list.getBoundingClientRect().top - target
    if (Math.abs(delta) >= 1) list.scrollBy({ top: delta, behavior: 'instant' })
  })
}

function submitEdit() {
  const trimmed = editDraft.value.trim()
  if (!trimmed || props.storyDisabled) return
  closeEdit()
  if (trimmed !== props.message.content.trim()) {
    emit('edit', props.message.mid, trimmed)
  }
}

async function requestDelete() {
  if (props.storyDisabled) return
  const ok = await confirmAction({
    title: chatRoomMessageRowText('deleteTitle'),
    message: chatRoomMessageRowText('deleteHint'),
    confirmLabel: chatRoomMessageRowText('deleteAction'),
    danger: true,
  })
  if (ok) emit('delete')
}

async function requestTruncate() {
  if (props.storyDisabled) return
  const ok = await confirmAction({
    title: chatRoomMessageRowText('rewindTitle'),
    message: chatRoomMessageRowText('rewindHint'),
    confirmLabel: chatRoomMessageRowText('confirmRewind'),
    danger: true,
  })
  if (ok) emit('truncate')
}
</script>

<style scoped>
.message-edit-form { display:grid; gap:var(--s-2); width:min(560px, 100%); padding:var(--s-2); border:1px solid var(--accent); border-radius:var(--r-lg); background:var(--bg-surface); }
.message-edit-textarea { width:100%; height:auto; min-block-size:3lh; max-block-size:16lh; font:400 var(--fs-body-sm)/var(--lh-body) var(--font-sans); }
@supports (field-sizing:content) { .message-edit-textarea { field-sizing:content; resize:none; } }
.message-edit-actions { display:flex; align-items:center; justify-content:flex-end; flex-wrap:wrap; gap:var(--s-2); }
.message-edit-hint { margin-right:auto; color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-label) var(--font-sans); }
</style>
