<script setup lang="ts">
import { chatRoomToolsText } from '@/i18n/chatRoomTools'

import { computed } from 'vue'
import { useCompanionToolPermissions, type CompanionToolPermissions } from '@/composables/chat/executeCompanionTool'
const { permissions, saving, error, update } = useCompanionToolPermissions()
const choices = computed<Array<{ key: keyof CompanionToolPermissions; label: string }>>(() => [
  { key: 'readFiles', label: chatRoomToolsText('readFiles') }, { key: 'writeFiles', label: chatRoomToolsText('writeFiles') },
  { key: 'captureScreen', label: chatRoomToolsText('screen') }, { key: 'commands', label: chatRoomToolsText('commands') },
])
</script>

<template>
  <fieldset class="tool-permissions">
    <legend>{{ chatRoomToolsText('permissions') }}</legend>
    <div class="tool-permission-options">
      <button v-for="choice in choices" :key="choice.key" class="btn btn-ghost btn-sm" type="button"
        :aria-pressed="permissions[choice.key]" :disabled="saving" @click="update(choice.key, !permissions[choice.key])">
        {{ choice.label }}：{{ permissions[choice.key] ? chatRoomToolsText('allow') : chatRoomToolsText('off') }}
      </button>
    </div>
    <p>{{ chatRoomToolsText('disclosure') }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
  </fieldset>
</template>

<style scoped>
.tool-permissions { min-width:0; margin:0; padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); }
.tool-permissions legend, .tool-permissions p { color:var(--text-secondary); font-size:var(--fs-body-sm); }
.tool-permissions p { margin:var(--s-2) 0 0; }
.tool-permission-options { display:flex; flex-wrap:wrap; gap:var(--s-2); }
</style>
