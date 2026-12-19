<script setup lang="ts">
import { createTranslator } from '@/i18n/runtime'
import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from 'reka-ui'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioDropdownMenu from '@/components/ui/StudioDropdownMenu.vue'

const c = createTranslator({
  replay: ['回放 / 成册', 'Replay / story album', '再生 / ストーリーアルバム'],
  moreRoomActions: ['更多房间操作', 'More room actions', 'その他のルーム操作'],
  moreChatActions: ['更多聊天操作', 'More chat actions', 'その他のチャット操作'],
  roomAndMemory: ['房间与记忆', 'Room and memory', 'ルームと記憶'],
  importCardMenu: ['导入角色卡（PNG / JSON）', 'Import character card (PNG / JSON)', 'キャラクターカードを読み込む（PNG / JSON）'],
  manageCards: ['角色卡工作台（新建/编辑/导出）', 'Character cards (create, edit, export)', 'キャラクターカード（作成・編集・書き出し）'],
  manageLorebooks: ['世界书管理', 'Manage lorebooks', '世界観ブックを管理'],
  roleplayDirection: ['RP 预设与导演指令', 'Roleplay presets and direction', 'RP プリセットと演出指示'],
  chatArchive: ['对话归档', 'Chat archive', '会話アーカイブ'],
  chatMemory: ['记忆与前情摘要', 'Memory and recap', '記憶とあらすじ'],
  myProfile: ['我的马甲与档案', 'My personas and profile', '自分のペルソナとプロフィール'],
  clearProfile: ['清空聊天内容与个人档案', 'Clear chat history and profile', 'チャット履歴とプロフィールを消去'],
})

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
