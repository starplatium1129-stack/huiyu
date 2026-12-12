<script setup lang="ts">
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
  <StudioDropdownMenu label="更多房间操作" :side-offset="8">
    <template #trigger>
      <button class="btn btn-ghost chat-more-trigger" type="button" aria-label="更多聊天操作">
        <ArchiveIcon name="menu" />
      </button>
    </template>
    <template #default="{ run }">
      <template v-if="compact">
        <DropdownMenuItem class="chat-more-item" :disabled="mutationDisabled" @select="run(() => emit('clear-room'))">
          <ArchiveIcon name="broom" /><span>{{ clearLabel }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="canImport" class="chat-more-item" :disabled="mutationDisabled" @select="run(() => emit('replay'))">
          <ArchiveIcon name="book" /><span>回放 / 成册</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator class="chat-more-separator" />
      </template>
      <DropdownMenuLabel class="chat-more-label">房间与记忆</DropdownMenuLabel>
      <DropdownMenuItem v-if="canImport" class="chat-more-item" :disabled="importDisabled" @select="run(() => emit('import-card'))">
        <ArchiveIcon name="character" /><span>导入角色卡（PNG / JSON）</span>
      </DropdownMenuItem>
      <DropdownMenuItem v-if="canImport" class="chat-more-item" @select="run(() => emit('toggle-cards'))">
        <ArchiveIcon name="character" /><span>角色卡工作台（新建/编辑/导出）</span>
      </DropdownMenuItem>
      <DropdownMenuItem class="chat-more-item" @select="run(() => emit('toggle-lorebooks'))">
        <ArchiveIcon name="folder" /><span>世界书管理</span>
      </DropdownMenuItem>
      <DropdownMenuItem class="chat-more-item" @select="run(() => emit('toggle-rp'))">
        <ArchiveIcon name="wand" /><span>RP 预设与导演指令</span>
      </DropdownMenuItem>
      <DropdownMenuItem class="chat-more-item" @select="run(() => emit('toggle-archive'))">
        <ArchiveIcon name="chat" /><span>对话归档</span>
      </DropdownMenuItem>
      <DropdownMenuItem class="chat-more-item" @select="run(() => emit('toggle-memory'))">
        <ArchiveIcon name="pin" /><span>记忆与前情摘要</span>
      </DropdownMenuItem>
      <DropdownMenuItem class="chat-more-item" @select="run(() => emit('toggle-profile'))">
        <ArchiveIcon name="character" /><span>我的马甲与档案</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator class="chat-more-separator" />
      <DropdownMenuItem class="chat-more-item is-danger" @select="run(() => emit('clear-all'))">
        <ArchiveIcon name="broom" /><span>清空聊天内容与个人档案</span>
      </DropdownMenuItem>
    </template>
  </StudioDropdownMenu>
</template>
