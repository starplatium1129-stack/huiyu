<script setup lang="ts">
import { chatRoomMessageRowText } from '@/i18n/chatRoomMessageRow'

import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from 'reka-ui'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioDropdownMenu from '@/components/ui/StudioDropdownMenu.vue'

defineProps<{ canQuote?: boolean; canCopy: boolean; canRemember: boolean; remembered: boolean; canPlay: boolean; playing: boolean; memories?: string[]; matchedLore?: string[];
  canRegenerate?: boolean; canContinue?: boolean; canEdit?: boolean; canIllustrate?: boolean; illustrating?: boolean; canDelete?: boolean; canTruncate?: boolean; canFork?: boolean; storyDisabled?: boolean; replyMissing?: boolean }>()
const emit = defineEmits<{ quote: []; copy: []; remember: []; play: []; regenerate: []; continue: []; edit: []; illustrate: []; delete: []; truncate: []; fork: [] }>()
</script>

<template>
  <StudioDropdownMenu :label="chatRoomMessageRowText('actionActions')" :side-offset="6">
    <template #trigger>
      <button class="message-actions-trigger" type="button" :aria-label="chatRoomMessageRowText('actionActions')"><ArchiveIcon name="chevron-down" /></button>
    </template>
    <template #default="{ run }">
      <DropdownMenuItem v-if="canQuote" class="chat-more-item" @select="run(() => emit('quote'))"><ArchiveIcon name="history-back" /><span>{{ chatRoomMessageRowText('actionQuote') }}</span></DropdownMenuItem>
      <DropdownMenuItem v-if="canCopy" class="chat-more-item" @select="run(() => emit('copy'))"><ArchiveIcon name="copy" /><span>{{ chatRoomMessageRowText('actionCopy') }}</span></DropdownMenuItem>
      <DropdownMenuItem v-if="canRemember" class="chat-more-item" :disabled="remembered" @select="run(() => emit('remember'))">
        <ArchiveIcon :name="remembered ? 'success' : 'pin'" /><span>{{ remembered ? chatRoomMessageRowText('actionRemembered') : chatRoomMessageRowText('actionRemember') }}</span>
      </DropdownMenuItem>
      <DropdownMenuItem v-if="canPlay" class="chat-more-item" @select="run(() => emit('play'))"><ArchiveIcon name="sound" /><span>{{ playing ? chatRoomMessageRowText('actionReplay') : chatRoomMessageRowText('actionPlay') }}</span></DropdownMenuItem>
      <template v-if="canRegenerate || canContinue || canEdit || canIllustrate || canFork">
        <DropdownMenuSeparator class="chat-more-separator" />
        <DropdownMenuItem v-if="canRegenerate" class="chat-more-item" :disabled="storyDisabled" @select="run(() => emit('regenerate'))">
          <ArchiveIcon name="refresh" /><span>{{ replyMissing ? chatRoomMessageRowText('actionGenerate') : chatRoomMessageRowText('actionRegenerate') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="canContinue" class="chat-more-item" :disabled="storyDisabled" @select="run(() => emit('continue'))">
          <ArchiveIcon name="wand" /><span>{{ chatRoomMessageRowText('actionContinueReply') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="canIllustrate" class="chat-more-item" :disabled="storyDisabled || illustrating" @select="run(() => emit('illustrate'))">
          <ArchiveIcon name="palette" /><span>{{ illustrating ? chatRoomMessageRowText('actionDrawing') : chatRoomMessageRowText('actionIllustrate') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="canEdit" class="chat-more-item" :disabled="storyDisabled" @select="run(() => emit('edit'))">
          <ArchiveIcon name="inpaint" /><span>{{ chatRoomMessageRowText('actionEdit') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="canFork" class="chat-more-item" :disabled="storyDisabled" @select="run(() => emit('fork'))">
          <ArchiveIcon name="chat" /><span>{{ chatRoomMessageRowText('actionFork') }}</span>
        </DropdownMenuItem>
      </template>
      <template v-if="canDelete || canTruncate">
        <DropdownMenuSeparator class="chat-more-separator" />
        <DropdownMenuItem v-if="canTruncate" class="chat-more-item is-danger" :disabled="storyDisabled" @select="run(() => emit('truncate'))">
          <ArchiveIcon name="broom" /><span>{{ chatRoomMessageRowText('actionRewind') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="canDelete" class="chat-more-item is-danger" :disabled="storyDisabled" @select="run(() => emit('delete'))">
          <ArchiveIcon name="trash" /><span>{{ chatRoomMessageRowText('actionRemove') }}</span>
        </DropdownMenuItem>
      </template>
      <template v-if="memories?.length">
        <DropdownMenuSeparator class="chat-more-separator" />
        <DropdownMenuLabel class="chat-more-label">{{ chatRoomMessageRowText('actionMemories') }}</DropdownMenuLabel>
        <p v-for="memory in memories" :key="memory" class="message-action-memory">{{ memory }}</p>
      </template>
      <template v-if="matchedLore?.length">
        <DropdownMenuSeparator class="chat-more-separator" />
        <DropdownMenuLabel class="chat-more-label">{{ chatRoomMessageRowText('actionLore') }}</DropdownMenuLabel>
        <p v-for="title in matchedLore" :key="title" class="message-action-memory">{{ title }}</p>
      </template>
    </template>
  </StudioDropdownMenu>
</template>

<style>
.message-actions-trigger { display:grid; place-items:center; flex:none; width:var(--control-height-sm); height:var(--control-height-sm); padding:0; border:0; border-radius:var(--r-sm); background:transparent; color:var(--text-secondary); cursor:pointer; }
.message-actions-trigger .archive-icon { width:16px; height:16px; }
.message-actions-trigger:is(:hover,[data-state='open']) { background:var(--bg-hover); color:var(--text-primary); }
.message-actions-trigger:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.message-action-memory { margin:var(--s-1) var(--s-3); color:var(--text-secondary); font:400 var(--fs-label)/var(--lh-body) var(--font-sans); overflow-wrap:anywhere; }
</style>
