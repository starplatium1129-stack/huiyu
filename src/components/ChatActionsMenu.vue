<script setup lang="ts">
import { chatRoomMenuText as c } from '@/i18n/chatRoomMenu'
import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from 'reka-ui'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioDropdownMenu from '@/components/ui/StudioDropdownMenu.vue'


defineProps<{ canImport?: boolean; importDisabled?: boolean; compact?: boolean; clearLabel: string; mutationDisabled: boolean }>()
const emit = defineEmits<{
  (e: 'import-card'): void
  (e: 'clear-all'): void
  (e: 'clear-room'): void
  (e: 'replay'): void
  (e: 'toggle-archive'): void
  (e: 'toggle-memory'): void
  (e: 'toggle-profile'): void
  (e: 'toggle-rp'): void
  (e: 'toggle-cards'): void
  (e: 'toggle-lorebooks'): void
}>()
</script>

<template>
  <StudioDropdownMenu :label="c('moreRoomActions')" :side-offset="8">
    <template #trigger>
      <button class="btn btn-ghost chat-more-trigger" type="button" :aria-label="c('moreChatActions')">
        <ArchiveIcon name="menu" />
      </button>
    </template>
    <template #default="{ run }">
      <template v-if="compact">
        <DropdownMenuItem class="chat-more-item" :disabled="mutationDisabled" @select="run(() => emit('clear-room'))">
          <ArchiveIcon name="broom" /><span>{{ clearLabel }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="canImport" class="chat-more-item" :disabled="mutationDisabled" @select="run(() => emit('replay'))">
          <ArchiveIcon name="book" /><span>{{ c('replay') }}</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator class="chat-more-separator" />
      </template>
      <DropdownMenuLabel class="chat-more-label">{{ c('roomAndMemory') }}</DropdownMenuLabel>
      <DropdownMenuItem v-if="canImport" class="chat-more-item" :disabled="importDisabled" @select="run(() => emit('import-card'))">
        <ArchiveIcon name="character" /><span>{{ c('importCardMenu') }}</span>
      </DropdownMenuItem>
      <DropdownMenuItem v-if="canImport" class="chat-more-item" @select="run(() => emit('toggle-cards'))">
        <ArchiveIcon name="character" /><span>{{ c('manageCards') }}</span>
      </DropdownMenuItem>
      <DropdownMenuItem class="chat-more-item" @select="run(() => emit('toggle-lorebooks'))">
        <ArchiveIcon name="folder" /><span>{{ c('manageLorebooks') }}</span>
      </DropdownMenuItem>
      <DropdownMenuItem class="chat-more-item" @select="run(() => emit('toggle-rp'))">
        <ArchiveIcon name="wand" /><span>{{ c('roleplayDirection') }}</span>
      </DropdownMenuItem>
      <DropdownMenuItem class="chat-more-item" @select="run(() => emit('toggle-archive'))">
        <ArchiveIcon name="chat" /><span>{{ c('chatArchive') }}</span>
      </DropdownMenuItem>
      <DropdownMenuItem class="chat-more-item" @select="run(() => emit('toggle-memory'))">
        <ArchiveIcon name="pin" /><span>{{ c('chatMemory') }}</span>
      </DropdownMenuItem>
      <DropdownMenuItem class="chat-more-item" @select="run(() => emit('toggle-profile'))">
        <ArchiveIcon name="character" /><span>{{ c('myProfile') }}</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator class="chat-more-separator" />
      <DropdownMenuItem class="chat-more-item is-danger" @select="run(() => emit('clear-all'))">
        <ArchiveIcon name="broom" /><span>{{ c('clearProfile') }}</span>
      </DropdownMenuItem>
    </template>
  </StudioDropdownMenu>
</template>
