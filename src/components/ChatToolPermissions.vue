<script setup lang="ts">
import { chatRoomToolsText } from '@/i18n/chatRoomTools'

import { computed } from 'vue'
import { ToggleSwitch } from '@/components/chatSettingsControls'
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
    <div class="tool-permission-grid">
      <div v-for="choice in choices" :key="choice.key" class="tool-permission-item">
        <span class="tool-permission-label">{{ choice.label }}</span>
        <ToggleSwitch
          :model-value="permissions[choice.key]"
          :disabled="saving"
          :label="`${choice.label}：${permissions[choice.key] ? chatRoomToolsText('allow') : chatRoomToolsText('off')}`"
          @update:model-value="update(choice.key, $event)"
        />
      </div>
    </div>
    <p class="tool-permission-note">{{ chatRoomToolsText('disclosure') }}</p>
    <p v-if="error" class="tool-permission-error" role="alert">{{ error }}</p>
  </fieldset>
</template>

<style scoped>
.tool-permissions {
  display: grid;
  gap: var(--s-2);
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.tool-permissions legend {
  padding: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  font-weight: 600;
  line-height: 1.4;
}
.tool-permission-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: var(--s-2);
}
.tool-permission-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  min-width: 0;
  padding: var(--s-2) var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-base);
}
.tool-permission-label {
  min-width: 0;
  color: var(--text-primary);
  font-size: var(--fs-label-xs);
  font-weight: 500;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.tool-permission-note {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: 1.5;
}
.tool-permission-error {
  margin: 0;
  color: var(--danger-text);
  font-size: var(--fs-label-xs);
  line-height: 1.45;
}
</style>
