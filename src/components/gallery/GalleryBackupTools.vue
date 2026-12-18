<script setup lang="ts">
import { createTranslator } from '@/i18n/runtime'
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from 'reka-ui'
import StudioDropdownMenu from '@/components/ui/StudioDropdownMenu.vue'
import StudioDialog from '@/components/ui/StudioDialog.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useBackup, type BackupSummary } from '@/composables/useBackup'
import { useWorkspaceMigration } from '@/composables/useWorkspaceTransfer'
import { useToast } from '@/composables/useToast'

const g = createTranslator({
  backup: ['数据与备份', 'Data and backups', 'データとバックアップ'],
  backupReminder: ['数据与备份（{reminder}）', 'Data and backups ({reminder})', 'データとバックアップ（{reminder}）'],
  saveFullBackup: ['保存完整备份包…', 'Save full backup…', '完全バックアップを保存…'],
  restoreFullBackup: ['从完整备份包恢复…', 'Restore from full backup…', '完全バックアップから復元…'],
  switchRestoredWorkspace: ['切换到恢复的工作区', 'Switch to restored workspace', '復元したワークスペースに切り替え'],
  createWorkspaceBackup: ['创建工作区备份', 'Back up workspace', 'ワークスペースをバックアップ'],
  exportJson: ['导出备份 JSON', 'Export backup JSON', 'バックアップ JSON を書き出す'],
  exportArtwork: ['导出作品图片', 'Export artwork images', '作品画像を書き出す'],
  restoreBackup: ['从备份恢复…', 'Restore from backup…', 'バックアップから復元…'],
  storageMaintenance: ['存储维护', 'Storage maintenance', 'ストレージ管理'],
  verifyActivation: ['只读核对激活结果', 'Verify activation (read-only)', '有効化の結果を確認（読み取り専用）'],
  migrateWorkspace: ['迁移至本机工作区', 'Migrate to local workspace', 'ローカルのワークスペースに移行'],
  continueMigration: ['继续已备份的迁移', 'Resume backed-up migration', 'バックアップ済みの移行を再開'],
  enableStandalone: ['启用独立启动界面', 'Enable standalone startup screen', '独立起動画面を有効にする'],
  storageCheck: ['存储体检', 'Check storage health', 'ストレージを診断'],
  cleanUnreferenced: ['清理未引用图片', 'Clean up unreferenced images', '参照されていない画像を整理'],
  contentMaintenance: ['内容维护（角色与场景导出）', 'Content tools (export characters and scenes)', 'コンテンツ管理（キャラクターとシーンの書き出し）'],
  backupDetails: ['数据与备份详情…', 'Data and backup details…', 'データとバックアップの詳細…'],
})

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
    return backup.workspaceProgress.value || `正在备份图片：${backup.exportProgress.value.completed} / ${backup.exportProgress.value.total}`
  }
  if (backup.imageExportProgress.value) {
    return `正在导出原图：${backup.imageExportProgress.value.completed} / ${backup.imageExportProgress.value.total}`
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

    <StudioDropdownMenu :label="g('backup')" :side-offset="8" align="end">
      <template #trigger>
        <button
          class="btn btn-ghost btn-icon gallery-backup-trigger"
          type="button"
          :aria-label="backupStale ? g('backupReminder', { reminder: backupReminder }) : g('backup')"
        >
          <ArchiveIcon name="download" />
          <span v-if="backupStale" class="gallery-backup-dot" aria-hidden="true" />
        </button>
      </template>
      <template #default="{ run }">
        <DropdownMenuLabel class="studio-dropdown-label">
          {{ g('backup') }}<template v-if="backupStale"> · {{ backupReminder }}</template>
        </DropdownMenuLabel>
        <template v-if="backup.desktopActive.value && backup.portable.available">
          <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.portable.run('export'))">
            <ArchiveIcon name="download" /><span>{{ g('saveFullBackup') }}</span>
          </DropdownMenuItem>
          <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.portable.run('import'))">
            <ArchiveIcon name="upload" /><span>{{ g('restoreFullBackup') }}</span>
          </DropdownMenuItem>
          <DropdownMenuItem v-if="backup.portable.candidate.value" class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.portable.activate())">
            <ArchiveIcon name="spark" /><span>{{ g('switchRestoredWorkspace') }}</span>
          </DropdownMenuItem>
        </template>
        <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.exportBackup())">
          <ArchiveIcon name="download" /><span>{{ backup.desktopActive.value ? g('createWorkspaceBackup') : g('exportJson') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.exportImages())">
          <ArchiveIcon name="image" /><span>{{ g('exportArtwork') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(pickBackupFile)">
          <ArchiveIcon name="upload" /><span>{{ g('restoreBackup') }}</span>
        </DropdownMenuItem>

        <DropdownMenuSeparator class="studio-dropdown-separator" />
        <DropdownMenuLabel class="studio-dropdown-label">{{ g('storageMaintenance') }}</DropdownMenuLabel>
        <DropdownMenuItem v-if="migration.recoveryPending.value" class="studio-dropdown-item" :disabled="migration.busy.value" @select="run(() => migration.reconcile())">
          <ArchiveIcon name="refresh" /><span>{{ g('verifyActivation') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="migration.available.value" class="studio-dropdown-item" :disabled="backup.busy.value || migration.busy.value" @select="run(() => migration.migrate())">
          <ArchiveIcon name="upload" /><span>{{ g('migrateWorkspace') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="migration.available.value" class="studio-dropdown-item" :disabled="backup.busy.value || migration.busy.value" @select="run(() => migration.migrate(true))">
          <ArchiveIcon name="refresh" /><span>{{ g('continueMigration') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="migration.bundledAvailable.value" class="studio-dropdown-item" :disabled="backup.busy.value || migration.busy.value || !migration.bundledVerified.value" @select="run(() => migration.enableBundled())">
          <ArchiveIcon name="spark" /><span>{{ g('enableStandalone') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.healthCheck())">
          <ArchiveIcon name="health" /><span>{{ g('storageCheck') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem class="studio-dropdown-item" :disabled="backup.busy.value" @select="run(() => backup.cleanOrphanImages())">
          <ArchiveIcon name="broom" /><span>{{ g('cleanUnreferenced') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem class="studio-dropdown-item" @select="run(() => router.push('/scene-manager'))">
          <ArchiveIcon name="manager" /><span>{{ g('contentMaintenance') }}</span>
        </DropdownMenuItem>

        <DropdownMenuSeparator class="studio-dropdown-separator" />
        <DropdownMenuItem class="studio-dropdown-item" @select="run(() => { panelOpen = true })">
          <ArchiveIcon name="info" /><span>{{ g('backupDetails') }}</span>
        </DropdownMenuItem>
      </template>
    </StudioDropdownMenu>

    <!-- 文件选择器留在临时菜单之外，避免原生选择期间浮层关闭导致回调丢失。 -->
    <input ref="backupFileEl" class="gallery-backup-file-input" hidden type="file" accept="application/json" @change="onBackupFilePicked" />

    <StudioDialog
      v-model:open="panelOpen"
      title="数据与备份"
      size="md"
      close-label="关闭数据与备份"
    >
      <div class="gallery-backup-dialog-body">
        <div v-if="backupStale" class="gallery-backup-note is-warn" role="status">
          <ArchiveIcon name="health" /><span>{{ backupReminder }}</span>
        </div>
        <div v-if="backup.desktopActive.value && backup.portable.available" class="gallery-backup-group">
          <button type="button" class="btn btn-ghost" :disabled="backup.busy.value" @click="backup.portable.run('export')"><ArchiveIcon name="download" />保存完整备份包…</button>
          <button type="button" class="btn btn-ghost" :disabled="backup.busy.value" @click="backup.portable.run('import')"><ArchiveIcon name="upload" />从完整备份包恢复…</button>
          <p v-if="backup.portable.detail.value" class="gallery-backup-note" role="status">{{ backup.portable.detail.value }}</p>
          <button v-if="backup.portable.progress.value" type="button" class="btn btn-ghost" :disabled="backup.portable.cancelling.value" @click="backup.portable.cancel">取消完整备份操作</button>
          <button v-if="backup.portable.candidate.value" type="button" class="btn btn-primary" :disabled="backup.busy.value" @click="backup.portable.activate">切换到恢复的工作区</button>
        </div>
        <div class="gallery-backup-group">
          <button class="btn btn-primary" type="button" :disabled="backup.busy.value" @click="backup.exportBackup()">
            <ArchiveIcon name="download" />{{ backup.desktopActive.value ? '创建工作区备份' : '导出备份 JSON' }}
          </button>
          <div v-if="backup.exportProgress.value" class="gallery-backup-note" role="status" aria-live="polite">
            {{ backup.workspaceProgress.value || `正在备份图片：${backup.exportProgress.value.completed} / ${backup.exportProgress.value.total}` }}
          </div>
          <button v-if="backup.exportProgress.value" class="btn btn-ghost" type="button" @click="backup.cancelExport()">取消当前备份操作</button>
          <button class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="backup.exportImages()">
            <ArchiveIcon name="image" />导出作品图片
          </button>
          <div v-if="backup.imageExportProgress.value" class="gallery-backup-note" role="status" aria-live="polite">
            正在导出原图：{{ backup.imageExportProgress.value.completed }} / {{ backup.imageExportProgress.value.total }}{{ backup.desktopActive.value && backup.nativeImageExport ? '（已完成文件会保留）' : '（已开始的下载无法撤销）' }}
          </div>
          <button v-if="backup.imageExportProgress.value" class="btn btn-ghost" type="button" @click="backup.cancelExport()">停止后续图片导出</button>
          <button class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="pickBackupFile">
            <ArchiveIcon name="upload" />从备份恢复
          </button>
        </div>
        <div class="gallery-backup-group">
          <template v-if="migration.recoveryPending.value">
            <p class="gallery-backup-note is-warn" role="status">迁移激活结果未确认，原资料保持只读。核对只读取本机身份；若无匹配记录，请保留备份并联系维护人员。</p>
            <button class="btn btn-ghost" type="button" :disabled="migration.busy.value" @click="migration.reconcile()">只读核对激活结果</button>
          </template>
          <button v-if="migration.available.value" class="btn btn-ghost" type="button" :disabled="backup.busy.value || migration.busy.value" @click="migration.migrate()"><ArchiveIcon name="upload" />迁移至本机工作区</button>
          <button v-if="migration.available.value" class="btn btn-ghost" type="button" :disabled="backup.busy.value || migration.busy.value" @click="migration.migrate(true)"><ArchiveIcon name="refresh" />继续已备份的迁移</button>
          <div v-if="migration.progress.value" class="gallery-backup-note" role="status" aria-live="polite">{{ migration.progress.value }}</div>
          <button v-if="migration.busy.value" class="btn btn-ghost" type="button" :disabled="!migration.canCancel.value" @click="migration.cancel()">取消迁移</button>
          <button class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="backup.healthCheck()"><ArchiveIcon name="health" />存储体检</button>
          <button class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="backup.cleanOrphanImages()"><ArchiveIcon name="broom" />清理未引用图片</button>
        </div>
        <p class="gallery-backup-scope">角色与场景 → <RouterLink to="/scene-manager" @click="panelOpen = false">内容维护</RouterLink></p>
      </div>
    </StudioDialog>

    <StudioDialog
      v-model:open="restoreDialogOpen"
      title="从备份恢复"
      :subtitle="backup.pendingWorkspace.value ? '先创建并核验独立恢复副本，当前工作区继续保留。' : '选择恢复方式。覆盖会替换现有数据，合并会按 id 保留较新的记录。'"
      size="md"
      :closedby="backup.busy.value ? 'none' : 'any'"
      :show-close="!backup.busy.value"
      close-label="取消恢复"
    >
      <div class="gallery-restore-summary">
        <strong>{{ backup.pendingName.value }}</strong>
        <span v-if="backup.pendingWorkspace.value">{{ backup.pendingWorkspace.value.mediaCount }} 个原始媒体 · 备份于 {{ backup.pendingWorkspace.value.createdAt }}</span>
        <span v-else>
          {{ pendingSummary?.history ?? 0 }} 条历史 ·
          {{ pendingSummary?.projects ?? 0 }} 个项目 ·
          {{ pendingSummary?.images ?? 0 }} 张图片 ·
          {{ pendingSummary?.missingImages ? `缺 ${pendingSummary.missingImages} 张原图 · ` : '' }}
          数据版本 v{{ backup.pending.value?.schemaVersion ?? '1.0' }}
        </span>
        <small v-if="pendingSummary?.missingImages" class="gallery-restore-warning">
          缺少的原图不会被伪造关联；对应记录仍会保留并以无图状态恢复。
        </small>
        <p v-if="backup.pendingWorkspace.value && backup.workspaceProgress.value" class="gallery-backup-note" role="status" aria-live="polite">{{ backup.workspaceProgress.value }}</p>
      </div>
      <template #footer>
        <button v-if="backup.pendingWorkspace.value && backup.busy.value" class="btn btn-ghost" type="button" @click="backup.cancelExport()">取消副本校验</button>
        <button class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="discard">取消</button>
        <button v-if="backup.pendingWorkspace.value" class="btn btn-primary" type="button" :disabled="backup.busy.value" @click="backup.restore('merge')">验证恢复副本</button>
        <template v-else>
          <button class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="backup.restore('merge')">合并恢复</button>
          <button class="btn btn-danger" type="button" :disabled="backup.busy.value" @click="backup.restore('replace')">覆盖本地</button>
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
