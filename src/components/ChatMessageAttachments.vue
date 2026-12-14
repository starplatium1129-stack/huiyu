<script lang="ts">
import { defineAsyncComponent } from 'vue'

const CompanionChatImages = defineAsyncComponent(() => import('./CompanionChatImages.vue'))
const CompanionDrawingDraftCard = defineAsyncComponent(() => import('./CompanionDrawingDraftCard.vue'))
const CompanionDrawingBatchCard = defineAsyncComponent(() => import('./CompanionDrawingBatchCard.vue'))
const ChatToolTrace = defineAsyncComponent(() => import('./ChatToolTrace.vue'))
</script>

<script setup lang="ts">
import type { ChatMessage } from '@/composables/chat/chatStorageState'

defineProps<{ message: ChatMessage }>()
</script>

<template>
  <ChatToolTrace v-if="message.toolTrace?.length" :entries="message.toolTrace" />
  <CompanionDrawingBatchCard v-if="message.drawingBatchId" :key="message.drawingBatchId"
    :batch-id="message.drawingBatchId" :saved-images="message.images" />
  <CompanionChatImages v-else-if="message.images?.length" :images="message.images" />
  <CompanionDrawingDraftCard v-for="drawing in message.drawingDrafts || []" :key="drawing.path" :draft="drawing" />
</template>
