<script setup lang="ts">
import { computed, onDeactivated, reactive, ref } from 'vue'
import { useEventListener } from '@vueuse/core'
import MeasuredVirtualRows from './ui/MeasuredVirtualRows.vue'
import ChatMessageRow from './ChatMessageRow.vue'
import type { ChatMessage } from '@/types/chatState'

const props = defineProps<{ messages: ChatMessage[]; anchor: string; following: boolean }>()
const history = ref<{ $el: HTMLElement } | null>(null)
const browserFind = ref(false)
// Native find cannot see unmounted text. Materialize just the current, bounded
// history page on the browser's Find shortcut; do not intercept the shortcut.
useEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f'
    && history.value?.$el.getClientRects().length) browserFind.value = true
}, { capture: true, passive: true })
onDeactivated(() => { browserFind.value = false })
const drafts = reactive(new Set<string>())
const keyOf = (message: ChatMessage) => message.replyId || message.mid
const keep = computed(() => [props.anchor, ...drafts].filter(Boolean))
function keepDraft(message: ChatMessage, open: boolean) {
  if (open) drafts.add(keyOf(message))
  else drafts.delete(keyOf(message))
}
</script>

<template>
  <MeasuredVirtualRows ref="history" class="room-history-rows" :items="messages" :item-key="keyOf" :estimate="85" :threshold="browserFind ? Infinity : 24"
    :keep-keys="keep" :follow-end="following" v-slot="{ item, index }">
    <slot :row="ChatMessageRow" :message="item" :keep-draft="(open: boolean) => keepDraft(item, open)"
      :same-speaker="index > 0 && messages[index - 1]?.role === item.role"
      :shared-avatar="item.role === 'assistant' && messages[index + 1]?.role === 'assistant'" />
  </MeasuredVirtualRows>
</template>
