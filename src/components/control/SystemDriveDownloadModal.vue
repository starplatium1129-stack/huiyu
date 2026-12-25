<template>
  <StudioDialog
    v-model:open="open"
    :title="t('systemDriveTitle')"
    size="sm"
    closedby="closerequest"
  >
    <div class="system-drive-modal-body">
      <p>{{ t('systemDriveBody') }}</p>
      <div v-if="displayPath" class="system-drive-path-box">
        <span>{{ t('currentPathLabel') }}</span>
        <code>{{ displayPath }}</code>
      </div>
    </div>
    <template #footer>
      <button class="btn btn-quiet btn-sm" type="button" @click="open = false">
        {{ t('cancelAction') }}
      </button>
      <button class="btn btn-ghost btn-sm" type="button" @click="onContinue">
        {{ t('continueOnCDrive') }}
      </button>
      <button class="btn btn-primary btn-sm" type="button" autofocus @click="onSwitch">
        {{ t('switchDriveAction') }}
      </button>
    </template>
  </StudioDialog>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import StudioDialog from '@/components/ui/StudioDialog.vue'
import { downloadSourceText as t } from '@/i18n/downloadSource'
import { stripWindowsVerbatimPrefix } from '@/utils/localSetupPreparation'

const props = defineProps<{
  workspacePath: string
}>()
const displayPath = computed(() => stripWindowsVerbatimPrefix(props.workspacePath))

const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{
  'switch-workspace': []
  continue: []
}>()

function onSwitch() {
  open.value = false
  emit('switch-workspace')
}

function onContinue() {
  open.value = false
  emit('continue')
}
</script>

<style scoped>
.system-drive-modal-body {
  display: grid;
  gap: var(--s-3);
  color: var(--text-secondary);
  font-size: var(--fs-label);
  line-height: var(--lh-body);
}
.system-drive-modal-body p {
  margin: 0;
}
.system-drive-path-box {
  display: grid;
  gap: var(--s-1);
  padding: var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-deep);
}
.system-drive-path-box span {
  font-size: var(--fs-label-xs);
  color: var(--text-muted);
}
.system-drive-path-box code {
  font-size: var(--fs-label-xs);
  color: var(--text-primary);
  overflow-wrap: anywhere;
}
</style>
