<script setup lang="ts">
import { desktopShellText as t, type DesktopShellMessageKey } from '@/i18n/desktopShell'
import { onMounted, ref } from 'vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useDesktopDiagnostics } from '@/composables/useDesktopDiagnostics'
import { openReleaseNotes } from '@/composables/useReleaseNotes'
import { getDesktopRecovery } from '@/platform/desktop/hostApi'
import { getDesktopUpdater } from '@/platform/desktop/updater'

const recovery = getDesktopRecovery()
const updater = getDesktopUpdater()
const { exporting, exportDiagnostics } = useDesktopDiagnostics()
const isolation = ref<boolean>()
const clipboard = ref<boolean>()
const pending = ref(false)
const feedbackKey = ref<DesktopShellMessageKey | ''>('')
const version = ref('')

onMounted(async () => {
  if (!recovery) return
  const state = await Promise.allSettled([
    recovery.getRendererIsolation(),
    recovery.getClipboardAwareness(),
    updater?.current() ?? Promise.resolve(''),
  ] as const)
  if (state[0].status === 'fulfilled') isolation.value = state[0].value
  if (state[1].status === 'fulfilled') clipboard.value = state[1].value
  if (state[2].status === 'fulfilled') version.value = state[2].value
  if (isolation.value === undefined || clipboard.value === undefined) feedbackKey.value = 'partialPrefsUnavailable'
})

async function save(part: 'isolation' | 'clipboard', value: boolean) {
  if (!recovery || pending.value) return
  pending.value = true
  try {
    if (part === 'isolation') {
      await recovery.setRendererIsolation(value)
      isolation.value = value
      feedbackKey.value = 'isolationRestartNotice'
    } else {
      await recovery.setClipboardAwareness(value)
      clipboard.value = value
      feedbackKey.value = value ? 'clipboardEnabledNotice' : 'clipboardDisabledNotice'
    }
  } catch {
    feedbackKey.value = 'recoverySaveFailed'
  } finally {
    pending.value = false
  }
}

function checkUpdates() { window.dispatchEvent(new Event('aics:check-desktop-updates')) }
function openWhatsNew() {
  openReleaseNotes({ version: version.value || undefined })
}
</script>

<template>
  <div v-if="recovery" class="desktop-recovery-preferences">
    <div class="desktop-recovery-toggles">
      <div class="desktop-recovery-toggle">
        <ToggleSwitch :model-value="isolation === true" :disabled="isolation === undefined || pending"
          @update:model-value="save('isolation', $event)">
          <span class="desktop-recovery-label">
            <span>{{ t('live2dIsolatedRender') }}</span>
            <span class="desktop-recovery-badge">{{ t('experimentalRestartBadge') }}</span>
          </span>
        </ToggleSwitch>
      </div>
      <div class="desktop-recovery-toggle">
        <ToggleSwitch :model-value="clipboard === true" :disabled="clipboard === undefined || pending"
          @update:model-value="save('clipboard', $event)">{{ t('clipboardAwareness') }}</ToggleSwitch>
      </div>
    </div>
    <p v-if="feedbackKey" class="desktop-recovery-note" role="status">{{ t(feedbackKey) }}</p>
    <div class="desktop-recovery-actions">
      <button class="btn btn-ghost btn-sm" type="button" @click="checkUpdates"><ArchiveIcon name="refresh" />{{ t('checkForUpdates') }}</button>
      <button class="btn btn-ghost btn-sm" type="button" @click="openWhatsNew"><ArchiveIcon name="spark" />{{ t('viewReleaseNotes') }}</button>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="exporting" @click="exportDiagnostics">
        {{ exporting ? t('exportingDiagnostics') : t('exportDiagnostics') }}
      </button>
      <button v-if="version" type="button" class="desktop-recovery-version" @click="openWhatsNew">v{{ version }}</button>
    </div>
  </div>
</template>

<style scoped>
.desktop-recovery-preferences {
  container-type: inline-size;
  display: grid;
  gap: var(--s-3);
  padding-block-start: var(--s-4);
  border-block-start: 1px solid var(--border-soft);
}
.desktop-recovery-toggles {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--s-3);
}
.desktop-recovery-toggle {
  padding: var(--s-2) 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}
.desktop-recovery-label { display: inline-flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
.desktop-recovery-badge {
  padding: 1px var(--s-2);
  border-radius: var(--r-pill);
  border: 1px solid var(--border-soft);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
}
.desktop-recovery-note { margin: 0; color: var(--text-secondary); font-size: var(--fs-label-xs); }
.desktop-recovery-actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
.desktop-recovery-version {
  margin-inline-start: auto;
  padding: 2px var(--s-2);
  border-radius: var(--r-pill);
  border: 1px solid var(--border-soft);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: var(--fs-label-xs);
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: border-color var(--motion-hover) var(--ease-out), color var(--motion-hover) var(--ease-out);
}
.desktop-recovery-version:hover {
  border-color: var(--border-strong);
  color: var(--text-primary);
}
.desktop-recovery-version:focus-visible {
  outline: none;
  box-shadow: var(--focus-shadow);
}
@container (max-width: 560px) {
  .desktop-recovery-toggles { grid-template-columns: minmax(0, 1fr); }
}
</style>
