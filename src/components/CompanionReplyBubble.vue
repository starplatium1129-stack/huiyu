<template>
  <div v-if="visible && text && !dialogueVisible" class="companion-float-reminder companion-reply-preview" data-companion-interactive @pointerenter="hold" @pointerleave="release" @focusin="hold" @focusout="release">
    <span>{{ name }}</span><p>{{ text }}</p>
    <div class="reply-actions">
      <button type="button" :aria-label="companionFloatText('expandFullReply')" @click="$emit('open')"><ArchiveIcon name="chat" /><span>{{ companionFloatText('expand') }}</span></button>
      <button type="button" :aria-label="companionFloatText('collapseBubble')" @click="dismiss"><ArchiveIcon name="close" /></button>
    </div>
  </div>
</template>
<script setup lang="ts">
import { companionFloatText } from '@/i18n/companionFloat'
import { ref, watch, onBeforeUnmount } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useCompanionDialogueVisibility } from '@/composables/chat/useCompanionDialogueSurface'
const props = defineProps<{ text: string; name: string }>()
defineEmits<{ open: [] }>()
const visible = ref(false)
const dialogueVisible = useCompanionDialogueVisibility()
let timer = 0
function hold() { window.clearTimeout(timer) }
function dismiss() { hold(); visible.value = false }
function release() {
  hold()
  timer = window.setTimeout(() => { if (window.getSelection()?.toString()) release(); else visible.value = false }, 12000)
}
watch(() => props.text, () => { visible.value = Boolean(props.text); release() }, { immediate: true })
onBeforeUnmount(hold)
</script>
