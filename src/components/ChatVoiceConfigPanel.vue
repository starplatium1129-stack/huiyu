<template>
  <section class="chat-voice-panel room-tool-panel" aria-labelledby="chatVoicePanelTitle">
    <header class="room-tool-heading">
      <div>
        <h2 id="chatVoicePanelTitle">{{ chatRoomVoiceText('title', { characterName }) }}</h2>
      </div>
      <div class="chat-voice-panel-head-actions">
        <RouterLink class="btn btn-quiet btn-sm" to="/control?section=control-voice" @click="emit('close')">{{ chatRoomVoiceText('advanced') }}</RouterLink>
        <button type="button" class="btn btn-quiet btn-icon" :aria-label="chatRoomVoiceText('close')" @click="emit('close')">
          <ArchiveIcon name="close" />
        </button>
      </div>
    </header>
    <div class="room-tool-body">
      <ControlVoicePanel :default-target-char="voiceTargetId" @changed="emit('changed')" />
    </div>
  </section>
</template>

<script setup lang="ts">
import { chatRoomVoiceText } from '@/i18n/chatRoomVoice'

import { computed } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ControlVoicePanel from '@/components/control/ControlVoicePanel.vue'

const props = defineProps<{
  characterId: string
  characterName: string
  characterVoice?: string
}>()

const emit = defineEmits<{
  close: []
  changed: []
}>()

const voiceTargetId = computed(() => props.characterVoice?.trim() || props.characterId)
</script>

<style scoped>
.chat-voice-panel-head-actions {
  display: flex;
  align-items: center;
  gap: var(--s-2);
}
</style>
