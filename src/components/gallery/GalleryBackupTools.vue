<script setup lang="ts">
import { galleryBackupsText as t } from '@/i18n/galleryBackups'
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from 'reka-ui'
import StudioDropdownMenu from '@/components/ui/StudioDropdownMenu.vue'
import StudioDialog from '@/components/ui/StudioDialog.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useBackup, type BackupSummary } from '@/composables/useBackup'
import { useWorkspaceMigration } from '@/composables/useWorkspaceTransfer'
import { useToast } from '@/composables/useToast'


const route = useRoute(), router = useRouter()
const { show } = useToast()
const backup = useBackup(message => show(message))
const migration = useWorkspaceMigration(message => show(message))
const backupFileEl = ref<HTMLInputElement | null>(null)
const pendingSummary = ref<BackupSummary | null>(null)
let backupFileVersion = 0

const localPanelOpen = ref(false)
const panelOpen = computed({
  get: () => localPanelOpen.value || (route.path === '/gallery' && route.query.panel === 'backup'),
  set: value => {
    localPanelOpen.value = value
    if (route.path === '/gallery' && Boolean(route.query.panel === 'backup') !== value) {
      void router.replace({ query: { ...route.query, panel: value ? 'backup' : undefined }, hash: route.hash })
    }
  },
})

const { backupStale, backupReminder } = backup

const activeProgressText = computed(() => {
  if (backup.portable.progress.value) return backup.portable.progress.value
  if (backup.exportProgress.value) {
    return backup.workspaceProgress.value || t('backingUp', { completed: backup.exportProgress.value.completed, total: backup.exportProgress.value.total })
  }
  if (backup.imageExportProgress.value) {
    return t('exportProgress', { completed: backup.imageExportProgress.value.completed, total: backup.imageExportProgress.value.total })
  }
  if (migration.progress.value) return migration.progress.value
  return ''
})

const restoreDialogOpen = computed({
  get: () => Boolean(backup.pending.value || backup.pendingWorkspace.value),
  set: value => { if (!value) discard() },
})

function pickBackupFile() {
  backupFileEl.value?.click()
}

async function onBackupFilePicked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  const version = ++backupFileVersion
  input.value = ''
  const summary = await backup.loadFile(file)
  if (version !== backupFileVersion) return
  pendingSummary.value = summary
  panelOpen.value = false
}

function discard() {
  if (backup.busy.value) return
  backupFileVersion++
  backup.discard()
  pendingSummary.value = null
}
</script>

<template>
  <div class="gallery-backup-tools">
    <button
      v-if="activeProgressText"
      class="btn btn-ghost btn-sm gallery-backup-progress"
      type="button"
      role="status"
      @click="panelOpen = true"
    >
      <ArchiveIcon name="refresh" class="spin" />
      <span>{{ activeProgressText }}</span>
    </button>

    <StudioDropdownMenu :label="t('backup')" :side-offset="8" align="end">
      <template #trigger>
        <button
          class="btn btn-ghost btn-icon gallery-backup-trigger"
          type="button"
          :aria-label="backupStale ? t('backupReminder', { reminder: backupReminder }) : t('backup')"
        >
          <ArchiveIcon name="download" />
          <span v-if="backupStale" class="gallery-backup-dot" aria-hidden="true" />
        </button>
      </template>
      <template #default="{ run }">
        <DropdownMenuLabel class="studio-dropdown-label">
          {{ t('backup') }}<template v-if="backupStale"> · {{ backupReminder }}</template>
        </DropdownMenuLabel>
        <template v-if="backup.desktopActive.value && backup.portable.available">
          <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.portable.run('export'))">
            <ArchiveIcon name="download" /><span>{{ t('saveFullBackup') }}</span>
          </DropdownMenuItem>
          <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.portable.run('import'))">
            <ArchiveIcon name="upload" /><span>{{ t('restoreFullBackup') }}</span>
          </DropdownMenuItem>
          <DropdownMenuItem v-if="backup.portable.candidate.value" class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.portable.activate())">
            <ArchiveIcon name="spark" /><span>{{ t('switchRestoredWorkspace') }}</span>
          </DropdownMenuItem>
        </template>
        <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.exportBackup())">
          <ArchiveIcon name="download" /><span>{{ backup.desktopActive.value ? t('createWorkspaceBackup') : t('exportJson') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.exportImages())">
          <ArchiveIcon name="image" /><span>{{ t('exportArtwork') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(pickBackupFile)">
          <ArchiveIcon name="upload" /><span>{{ t('restoreBackup') }}</span>
        </DropdownMenuItem>

        <DropdownMenuSeparator class="studio-dropdown-separator" />
        <DropdownMenuLabel class="studio-dropdown-label">{{ t('storageMaintenance') }}</DropdownMenuLabel>
        <DropdownMenuItem v-if="migration.recoveryPending.value" class="studio-dropdown-item" :disabled="migration.busy.value" @select="run(() => migration.reconcile())">
          <ArchiveIcon name="refresh" /><span>{{ t('verifyActivation') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="migration.available.value" class="studio-dropdown-item" :disabled="backup.busy.value || migration.busy.value" @select="run(() => migration.migrate())">
          <ArchiveIcon name="upload" /><span>{{ t('migrateWorkspace') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="migration.available.value" class="studio-dropdown-item" :disabled="backup.busy.value || migration.busy.value" @select="run(() => migration.migrate(true))">
          <ArchiveIcon name="refresh" /><span>{{ t('continueMigration') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="migration.bundledAvailable.value" class="studio-dropdown-item" :disabled="backup.busy.value || migration.busy.value || !migration.bundledVerified.value" @select="run(() => migration.enableBundled())">
          <ArchiveIcon name="spark" /><span>{{ t('enableStandalone') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.healthCheck())">
          <ArchiveIcon name="health" /><span>{{ t('storageCheck') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.cleanOrphanImages())">
          <ArchiveIcon name="broom" /><span>{{ t('cleanUnreferenced') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem class="studio-dropdown-item" @select="run(() => router.push('/scene-manager'))">
          <ArchiveIcon name="manager" /><span>{{ t('contentMaintenance') }}</span>
        </DropdownMenuItem>

        <DropdownMenuSeparator class="studio-dropdown-separator" />
        <DropdownMenuItem class="studio-dropdown-item" @select="run(() => { panelOpen = true })">
          <ArchiveIcon name="info" /><span>{{ t('backupDetails') }}</span>
        </DropdownMenuItem>
      </template>
    </StudioDropdownMenu>

    <!-- 文件选择器留在临时菜单之外，避免原生选择期间浮层关闭导致回调丢失。 -->
    <input ref="backupFileEl" class="gallery-backup-file-input" hidden type="file" accept="application/json" @change="onBackupFilePicked" />

    <StudioDialog
      v-model:open="panelOpen"
      :title="t('backup')"
      size="md"
      :close-label="t('close')"
    >
      <div class="gallery-backup-dialog-body">
        <div v-if="backupStale" class="gallery-backup-note is-warn" role="status">
          <ArchiveIcon name="health" /><span>{{ backupReminder }}</span>
        </div>
        <div v-if="backup.desktopActive.value && backup.portable.available" class="gallery-backup-group">
          <button type="button" class="btn btn-ghost" :disabled="backup.busy.value" @click="backup.portable.run('export')"><ArchiveIcon name="download" />{{ t('saveFullBackup') }}</button>
          <button type="button" class="btn btn-ghost" :disabled="backup.busy.value" @click="backup.portable.run('import')"><ArchiveIcon name="upload" />{{ t('restoreFullBackup') }}</button>
          <p v-if="backup.portable.detail.value" class="gallery-backup-note" role="status">{{ backup.portable.detail.value }}</p>
          <button v-if="backup.portable.progress.value" type="button" class="btn btn-ghost" :disabled="backup.portable.cancelling.value" @click="backup.portable.cancel">{{ t('cancelFull') }}</button>
          <button v-if="backup.portable.candidate.value" type="button" class="btn btn-primary" :disabled="backup.busy.value" @click="backup.portable.activate">{{ t('switchRestoredWorkspace') }}</button>
        </div>
        <div class="gallery-backup-group">
          <button class="btn btn-primary" type="button" :disabled="backup.busy.value" @click="backup.exportBackup()">
            <ArchiveIcon name="download" />{{ backup.desktopActive.value ? t('createWorkspaceBackup') : t('exportJson') }}
          </button>
          <div v-if="backup.exportProgress.value" class="gallery-backup-note" role="status" aria-live="polite">
            {{ backup.workspaceProgress.value || t('backingUp', { completed: backup.exportProgress.value.completed, total: backup.exportProgress.value.total }) }}
          </div>
          <button v-if="backup.exportProgress.value" class="btn btn-ghost" type="button" @click="backup.cancelExport()">{{ t('cancelBackup') }}</button>
          <button class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="backup.exportImages()">
            <ArchiveIcon name="image" />{{ t('exportArtwork') }}
          </button>
          <div v-if="backup.imageExportProgress.value" class="gallery-backup-note" role="status" aria-live="polite">
            {{ t('exportWithNote', { completed: backup.imageExportProgress.value.completed, total: backup.imageExportProgress.value.total, value3: backup.desktopActive.value && backup.nativeImageExport ? t('keepFiles') : t('keepDownloads') }) }}
          </div>
          <button v-if="backup.imageExportProgress.value" class="btn btn-ghost" type="button" @click="backup.cancelExport()">{{ t('stopExport') }}</button>
          <button class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="pickBackupFile">
            <ArchiveIcon name="upload" />{{ t('restoreTitle') }}
          </button>
        </div>
        <div class="gallery-backup-group">
          <template v-if="migration.recoveryPending.value">
            <p class="gallery-backup-note is-warn" role="status">{{ t('activationUnknown') }}</p>
            <button class="btn btn-ghost" type="button" :disabled="migration.busy.value" @click="migration.reconcile()">{{ t('verifyActivation') }}</button>
          </template>
          <button v-if="migration.available.value" class="btn btn-ghost" type="button" :disabled="backup.busy.value || migration.busy.value" @click="migration.migrate()"><ArchiveIcon name="upload" />{{ t('migrateWorkspace') }}</button>
          <button v-if="migration.available.value" class="btn btn-ghost" type="button" :disabled="backup.busy.value || migration.busy.value" @click="migration.migrate(true)"><ArchiveIcon name="refresh" />{{ t('continueMigration') }}</button>
          <div v-if="migration.progress.value" class="gallery-backup-note" role="status" aria-live="polite">{{ migration.progress.value }}</div>
          <button v-if="migration.busy.value" class="btn btn-ghost" type="button" :disabled="!migration.canCancel.value" @click="migration.cancel()">{{ t('cancelMigration') }}</button>
          <button class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="backup.healthCheck()"><ArchiveIcon name="health" />{{ t('storageCheck') }}</button>
          <button class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="backup.cleanOrphanImages()"><ArchiveIcon name="broom" />{{ t('cleanUnreferenced') }}</button>
        </div>
        <p class="gallery-backup-scope">{{ t('charactersScenes') }} <RouterLink to="/scene-manager" @click="panelOpen = false">{{ t('manager') }}</RouterLink></p>
      </div>
    </StudioDialog>

    <StudioDialog
      v-model:open="restoreDialogOpen"
      :title="t('restoreTitle')"
      :subtitle="backup.pendingWorkspace.value ? t('restoreCopyHint') : t('restoreHint')"
      size="md"
      :closedby="backup.busy.value ? 'none' : 'any'"
      :show-close="!backup.busy.value"
      :close-label="t('cancelRestore')"
    >
      <div class="gallery-restore-summary">
        <strong>{{ backup.pendingName.value }}</strong>
        <span v-if="backup.pendingWorkspace.value">{{ t('backupInfo', { mediaCount: backup.pendingWorkspace.value.mediaCount, createdAt: backup.pendingWorkspace.value.createdAt }) }}</span>
        <span v-else>
          {{ t('restoreSummary', { value1: pendingSummary?.history ?? 0, value2: pendingSummary?.projects ?? 0, value3: pendingSummary?.images ?? 0, value4: pendingSummary?.missingImages ? t('missingOriginals', { missingImages: pendingSummary.missingImages }) : '', value5: backup.pending.value?.schemaVersion ?? '1.0' }) }}
        </span>
        <small v-if="pendingSummary?.missingImages" class="gallery-restore-warning">
          {{ t('missingHint') }}
        </small>
        <p v-if="backup.pendingWorkspace.value && backup.workspaceProgress.value" class="gallery-backup-note" role="status" aria-live="polite">{{ backup.workspaceProgress.value }}</p>
      </div>
      <template #footer>
        <button v-if="backup.pendingWorkspace.value && backup.busy.value" class="btn btn-ghost" type="button" @click="backup.cancelExport()">{{ t('cancelVerify') }}</button>
        <button class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="discard">{{ t('cancel') }}</button>
        <button v-if="backup.pendingWorkspace.value" class="btn btn-primary" type="button" :disabled="backup.busy.value" @click="backup.restore('merge')">{{ t('verifyCopy') }}</button>
        <template v-else>
          <button class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="backup.restore('merge')">{{ t('merge') }}</button>
          <button class="btn btn-danger" type="button" :disabled="backup.busy.value" @click="backup.restore('replace')">{{ t('overwrite') }}</button>
        </template>
      </template>
    </StudioDialog>
  </div>
</template>

<style scoped>
@reference "../../assets/css/tailwind.css";
.gallery-backup-tools { display:inline-flex; align-items:center; gap:var(--s-2); }
.gallery-backup-trigger { position:relative; width:var(--control-height); height:var(--control-height); padding:0; }
.gallery-backup-dot {
  position:absolute; top:6px; right:6px; width:6px; height:6px; border-radius:50%;
  background:var(--warning);
  box-shadow:0 0 0 1.5px var(--bg-surface);
}
.gallery-backup-progress { max-width:260px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.gallery-backup-dialog-body { display:grid; gap:var(--s-3); }
.gallery-backup-group { display:grid; gap:var(--s-2); padding-top:var(--s-2); border-top:1px solid var(--border-soft); }
.gallery-backup-group:first-child { padding-top:0; border-top:0; }
.gallery-backup-group .btn { justify-content:flex-start; }
.gallery-backup-note {
  overflow-wrap:anywhere; display:flex; align-items:center; gap:var(--s-2); margin:0; padding:var(--s-2) var(--s-3);
  border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-base);
  color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:var(--lh-body);
}
.gallery-backup-note.is-warn {
  border-color:color-mix(in srgb,var(--warning) 45%,transparent);
  background:color-mix(in srgb,var(--warning) 10%,transparent);
  color:var(--warning-text);
}
.gallery-backup-scope { margin:0; color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-body); }
.gallery-backup-scope a { color:var(--accent); text-decoration:underline; }
.gallery-restore-summary {
  display:grid; gap:var(--s-2); padding:var(--s-3);
  border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-base);
  color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:var(--lh-body);
}
.gallery-restore-summary strong { color:var(--text-primary); overflow-wrap:anywhere; }
.gallery-restore-warning { color:var(--warning-text); font-size:var(--fs-label-xs); }
</style>
