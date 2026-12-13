<template>
  <DefineDataToolsBody>
    <div v-if="backupStale" class="utility-note" role="status">
      <ArchiveIcon name="health" /> {{ backupReminder }}
    </div>
    <div class="utility-label tw:text-muted">本地数据</div>
    <div v-if="backup.desktopActive.value && backup.portable.available" class="utility-actions tw:grid tw:gap-s-1">
      <button type="button" class="btn btn-ghost wide" :disabled="backup.busy.value" @click="backup.portable.run('export')"><ArchiveIcon name="download" />保存完整备份包…</button>
      <button type="button" class="btn btn-ghost wide" :disabled="backup.busy.value" @click="backup.portable.run('import')"><ArchiveIcon name="upload" />从完整备份包恢复…</button>
      <p v-if="backup.portable.detail.value" class="portable-backup-note" role="status">{{ backup.portable.detail.value }}</p>
      <button v-if="backup.portable.progress.value" type="button" class="btn btn-ghost wide" :disabled="backup.portable.cancelling.value" @click="backup.portable.cancel">取消完整备份操作</button>
      <button v-if="backup.portable.candidate.value" type="button" class="btn btn-primary wide" :disabled="backup.busy.value" @click="backup.portable.activate">切换到恢复的工作区</button>
    </div>
    <div class="utility-actions tw:grid tw:gap-s-1">
      <StudioTooltip anchor :content="backup.desktopActive.value ? '完整备份保存在本机工作区，并下载恢复凭证' : '导出 JSON 恢复文件（含全部图片数据），用于日后「从备份恢复」'">
        <button class="btn btn-ghost wide" type="button" :disabled="backup.busy.value" @click="backup.exportBackup()">
          <ArchiveIcon name="download" /> {{ backup.desktopActive.value ? '创建工作区备份' : '导出备份 JSON' }}
        </button>
      </StudioTooltip>
      <div v-if="backup.exportProgress.value" class="utility-note wide" role="status" aria-live="polite">
        {{ backup.workspaceProgress.value || `正在备份图片：${backup.exportProgress.value.completed} / ${backup.exportProgress.value.total}` }}
      </div>
      <button v-if="backup.exportProgress.value" class="btn btn-ghost wide" type="button" @click="backup.cancelExport()">取消当前备份操作</button>
      <StudioTooltip anchor :content="backup.desktopActive.value ? backup.nativeImageExport ? '选择目录，将作品原图保存到新的独立文件夹' : '将当前作品记录引用的本机原图逐张下载为独立图片文件' : '逐张下载已保存的全部原图（包含未入册与回收站图片）'">
        <button class="btn btn-ghost wide" type="button" :disabled="backup.busy.value" @click="backup.exportImages()">
          <ArchiveIcon name="image" /> 导出作品图片
        </button>
      </StudioTooltip>
      <div v-if="backup.imageExportProgress.value" class="utility-note wide" role="status" aria-live="polite">
        正在导出原图：{{ backup.imageExportProgress.value.completed }} / {{ backup.imageExportProgress.value.total }}{{ backup.desktopActive.value && backup.nativeImageExport ? '（已完成文件会保留）' : '（已开始的下载无法撤销）' }}
      </div>
      <button v-if="backup.imageExportProgress.value" class="btn btn-ghost wide" type="button" @click="backup.cancelExport()">停止后续图片导出</button>
      <button class="btn btn-ghost wide" type="button" :disabled="backup.busy.value" @click="pickBackupFile">
        <ArchiveIcon name="upload" /> 从备份恢复
      </button>
    </div>
    <div class="utility-divider tw:h-[1px]"></div>
    <p class="backup-scope">角色与场景 → <RouterLink to="/scene-manager">内容维护</RouterLink></p>
    <div v-if="getBlueprint" class="utility-label tw:text-muted">创作蓝图</div>
    <div v-if="getBlueprint" class="utility-actions tw:grid tw:gap-s-1">
      <StudioTooltip content="将当前工作台的所有场景、故事、提示词与出图参数导出为独立蓝图配置文件">
        <button class="btn btn-ghost wide" type="button" @click="exportBlueprint">
          <ArchiveIcon name="spark" /> 导出当前蓝图 JSON
        </button>
      </StudioTooltip>
      <StudioTooltip content="从蓝图配置文件导入并回填工作台设置">
        <button class="btn btn-ghost wide" type="button" @click="pickBlueprintFile">
          <ArchiveIcon name="upload" /> 导入蓝图配置
        </button>
      </StudioTooltip>
    </div>
    <div class="utility-divider tw:h-[1px]"></div>
    <div class="utility-label tw:text-muted">存储维护</div>
    <div class="utility-actions tw:grid tw:gap-s-1">
      <template v-if="migration.recoveryPending.value">
        <p class="utility-note wide" role="status">迁移激活结果未确认，原资料保持只读。核对只读取本机身份；若无匹配记录，请保留备份并联系维护人员。</p>
        <button class="btn btn-ghost wide" type="button" data-migration-control :disabled="migration.busy.value" @click="migration.reconcile()">只读核对激活结果</button>
      </template>
      <button v-if="migration.available.value" class="btn btn-ghost wide" type="button" :disabled="backup.busy.value || migration.busy.value" @click="migration.migrate()"><ArchiveIcon name="upload" /> 迁移至本机工作区</button>
      <button v-if="migration.available.value" class="btn btn-ghost wide" type="button" :disabled="backup.busy.value || migration.busy.value" @click="migration.migrate(true)"><ArchiveIcon name="refresh" /> 继续已备份的迁移</button>
      <StudioTooltip v-if="migration.bundledAvailable.value" anchor :content="migration.bundledVerified.value ? '完成备份核对后，下次启动使用程序内置界面' : '此版本尚未完成桌面启动验收，继续使用当前入口'">
        <button class="btn btn-ghost wide" type="button" :disabled="backup.busy.value || migration.busy.value || !migration.bundledVerified.value" @click="migration.enableBundled()"><ArchiveIcon name="spark" /> 启用独立启动界面</button>
      </StudioTooltip>
      <div v-if="migration.progress.value" class="utility-note wide" role="status" aria-live="polite">{{ migration.progress.value }}</div>
      <button v-if="migration.busy.value" class="btn btn-ghost wide" type="button" data-migration-control :disabled="!migration.canCancel.value" @click="migration.cancel()">取消迁移</button>
      <button class="btn btn-ghost wide" type="button" :disabled="backup.busy.value" @click="backup.healthCheck()"><ArchiveIcon name="health" /> 存储体检</button>
      <button class="btn btn-ghost wide" type="button" :disabled="backup.busy.value" @click="cleanOrphanImages"><ArchiveIcon name="broom" /> 清理未引用图片</button>
    </div>
  </DefineDataToolsBody>

  <StudioDialog
    v-if="dialogMode"
    v-model:open="utilityOpen"
    :title="launcherLabel || '数据工具'"
    size="sm"
  >
    <DataToolsBody />
  </StudioDialog>
  <div v-else class="utility-menu">
  <StudioPopover v-model:open="utilityOpen" :label="launcherLabel || '数据工具'" content-class="studio-data-tools"
    @close-auto-focus="onMenuCloseAutoFocus">
    <template #trigger>
      <button type="button" data-migration-control data-control-motion @focus="utilityTrigger = $event.currentTarget as HTMLButtonElement"
        :class="launcherLabel ? 'btn btn-ghost btn-sm' : 'utility-trigger'"
        :aria-label="launcherLabel || (backupStale ? `数据工具（${backupReminder}）` : '数据工具')"
      >
        <template v-if="launcherLabel"><ArchiveIcon name="download" /><span class="studio-control-label">{{ launcherLabel }}</span></template>
        <span v-else class="utility-trigger-dots tw:inline-flex tw:items-center tw:justify-center tw:mt-[-2px]" aria-hidden="true">···</span>
        <span v-if="backupStale && !launcherLabel" class="utility-dot tw:absolute tw:top-[3px] tw:right-[3px] tw:w-[6px] tw:h-[6px]" aria-hidden="true"></span>
      </button>
    </template>
    <div class="utility-heading tw:flex tw:items-center tw:justify-between tw:gap-s-3 tw:mb-s-3 tw:text-primary tw:font-semibold">{{ launcherLabel || '数据工具' }}<button type="button" data-migration-control class="btn btn-ghost btn-icon" :aria-label="`关闭${launcherLabel || '数据工具'}`" @click="utilityOpen = false"><ArchiveIcon name="close" /></button></div>
    <DataToolsBody />
  </StudioPopover>
  </div>
  <!-- File pickers stay mounted when the anchored panel closes during native selection. -->
  <input ref="backupFileEl" class="pb-backup-file-input" hidden type="file" accept="application/json" @change="onBackupFilePicked" />
  <input ref="blueprintFileEl" class="pb-blueprint-file-input" hidden type="file" accept="application/json" @change="onBlueprintFilePicked" />

  <Teleport to="body">
    <FluidTransition>
    <div v-if="backup.pending.value || backup.pendingWorkspace.value" class="pb-backup-overlay open" @click.self="discard">
      <div
        ref="backupCardEl"
        class="pb-backup-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="backup-restore-title"
      >
        <h3 id="backup-restore-title">从备份恢复</h3>
        <div class="pb-backup-body" role="region" aria-label="备份文件与恢复说明" tabindex="0">
        <p v-if="backup.pendingWorkspace.value">先创建并核验独立恢复副本，当前工作区继续保留。</p>
        <p v-else>选择恢复方式。覆盖会替换现有数据，合并会按 id 保留较新的记录。</p>
        <div class="pb-backup-summary">
          <strong>{{ backup.pendingName.value }}</strong>
          <span v-if="backup.pendingWorkspace.value">{{ backup.pendingWorkspace.value.mediaCount }} 个原始媒体 · 备份于 {{ backup.pendingWorkspace.value.createdAt }}</span>
          <span v-else>
            {{ pendingSummary?.history ?? 0 }} 条历史 ·
            {{ pendingSummary?.projects ?? 0 }} 个项目 ·
            {{ pendingSummary?.images ?? 0 }} 张图片 ·
            {{ pendingSummary?.missingImages ? `缺 ${pendingSummary.missingImages} 张原图 · ` : '' }}
            数据版本 v{{ backup.pending.value?.schemaVersion ?? '1.0' }}
          </span>
          <small v-if="pendingSummary?.missingImages" class="pb-backup-warning">
            缺少的原图不会被伪造关联；对应记录仍会保留并以无图状态恢复。
          </small>
        </div>
        <p v-if="backup.pendingWorkspace.value && backup.workspaceProgress.value" class="utility-note" role="status" aria-live="polite">{{ backup.workspaceProgress.value }}</p>
        </div>
        <div class="pb-backup-actions">
          <button v-if="backup.pendingWorkspace.value && backup.busy.value" class="btn btn-ghost" type="button" @click="backup.cancelExport()">取消副本校验</button>
          <button ref="backupCancelEl" class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="discard">取消</button>
          <button v-if="backup.pendingWorkspace.value" class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="backup.restore('merge')">验证恢复副本</button>
          <template v-else><button class="btn btn-ghost" type="button" :disabled="backup.busy.value" @click="backup.restore('merge')">合并恢复</button>
          <button class="btn btn-danger" type="button" :disabled="backup.busy.value" @click="backup.restore('replace')">覆盖本地</button></template>
        </div>
      </div>
    </div>
    </FluidTransition>
  </Teleport>
</template>

<script setup lang="ts">
import FluidTransition from '@/components/visual/FluidTransition.vue'
import StudioDialog from '@/components/ui/StudioDialog.vue'
import StudioPopover from '@/components/ui/StudioPopover.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import { exportDirectorBlueprint } from '@/utils/artworkDownload'
import { createReusableTemplate } from '@vueuse/core'
import { ref, watch, onActivated, onDeactivated, onScopeDispose } from 'vue'
import { useBackup, type BackupSummary } from '@/composables/useBackup'
import { useWorkspaceMigration } from '@/composables/useWorkspaceTransfer'
import { useConfirmState } from '@/composables/useConfirm'
import { useFocusTrap } from '@/composables/useFocusTrap'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'

const props = defineProps<{
  getBlueprint?: () => Record<string, unknown>
  launcherLabel?: string
  dialogMode?: boolean
}>()

const emit = defineEmits<{
  flash: [message: string]
  loadBlueprint: [data: Record<string, unknown>, signal: AbortSignal]
}>()

const [DefineDataToolsBody, DataToolsBody] = createReusableTemplate()
const backup = useBackup((message) => emit('flash', message))
const migration = useWorkspaceMigration(message => emit('flash', message))
const backupCardEl = ref<HTMLElement | null>(null)
const backupCancelEl = ref<HTMLButtonElement | null>(null)
const backupFileEl = ref<HTMLInputElement | null>(null)
const blueprintFileEl = ref<HTMLInputElement | null>(null)
const utilityOpen = defineModel<boolean>('open', { default: false })
const utilityTrigger = ref<HTMLButtonElement | null>(null)
const confirmation = useConfirmState()
const pendingSummary = ref<BackupSummary | null>(null)
let backupFileVersion = 0
let blueprintRead: AbortController | null = null
let blueprintViewActive = true
function stopBlueprintRead() { blueprintViewActive = false; blueprintRead?.abort(); blueprintRead = null }
onActivated(() => { blueprintViewActive = true })
onDeactivated(stopBlueprintRead)
onScopeDispose(stopBlueprintRead)

const { backupStale, backupReminder } = backup

const { returnFocus } = useFocusTrap(backupCardEl, () => backup.pending.value !== null || backup.pendingWorkspace.value !== null, {
  initialFocus: backupCancelEl,
  onEscape: () => { if (!backup.busy.value) discard() },
})
watch(() => backup.pending.value || backup.pendingWorkspace.value, pending => {
  if (pending) {
    returnFocus.value = utilityTrigger.value
      || (document.getElementById('director-utility-menu-trigger') as HTMLButtonElement | null)
  }
}, { flush:'post' })

function pickBackupFile() {
  backupFileEl.value?.click()
}

function pickBlueprintFile() {
  blueprintFileEl.value?.click()
}

function onMenuCloseAutoFocus(event: Event) {
  // A restore preview or confirmation owns focus while it is open.
  if (backup.pending.value || backup.pendingWorkspace.value || confirmation.value.visible) event.preventDefault()
}

function cleanOrphanImages() {
  utilityOpen.value = false
  utilityTrigger.value?.focus()
  void backup.cleanOrphanImages()
}

function exportBlueprint() {
  const blueprint = props.getBlueprint?.()
  if (!blueprint) {
    emit('flash', '当前没有可导出的蓝图数据')
    return
  }
  exportDirectorBlueprint(blueprint)
  emit('flash', '蓝图 JSON 已导出')
  utilityOpen.value = false
}

async function onBlueprintFilePicked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file || !blueprintViewActive) return
  blueprintRead?.abort()
  const request = new AbortController()
  const fingerprint = () => JSON.stringify({ ...props.getBlueprint?.(), updatedAt: undefined })
  const draftAtPick = fingerprint()
  blueprintRead = request
  input.value = ''
  const current = () => blueprintViewActive && !request.signal.aborted && blueprintRead === request
  try {
    const text = await file.text()
    if (!current() || fingerprint() !== draftAtPick) return
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object') {
      emit('loadBlueprint', parsed as Record<string, unknown>, request.signal)
    } else {
      emit('flash', '无效的蓝图文件格式')
    }
  } catch {
    if (current()) emit('flash', '读取蓝图 JSON 失败')
  }
  if (current()) utilityOpen.value = false
}

function discard() {
  if (backup.busy.value) return
  backupFileVersion++
  backup.discard()
  pendingSummary.value = null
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
  utilityOpen.value = false
}
</script>

<style>
@reference "../assets/css/tailwind.css";
   /* ============================================================
   PromptDataTools 面板样式 —— 随 defineAsyncComponent 组件懒加载
   （2026-08-27 P0 审计分产：自 director/panels.css 规则级切出，
    保留选择器层叠；基础声明由 Tailwind 工具类编译。此文件按需加载）
   ============================================================ */
   /* Teleport 到 body 的恢复弹层不能靠 `.pb` 祖先作用域；类名直接命名空间化。 */
   .pb-backup-overlay { @apply tw:fixed; inset:var(--desktop-chrome-height,0px) 0 0; z-index:var(--z-overlay); @apply tw:grid; grid-template-rows:minmax(0,1fr); place-items:center; @apply tw:p-s-4 tw:overflow-hidden; background:var(--art-backdrop); backdrop-filter:var(--glass-disabled, blur(10px)); }
   .pb-backup-card { display:flex; flex-direction:column; width:min(520px,100%); min-width:0; min-height:0; max-height:calc(100dvh - var(--desktop-chrome-height,0px) - 2 * var(--s-4)); overflow:hidden; @apply tw:p-s-5; border:1px solid var(--border-strong); @apply tw:rounded-xl; box-shadow:var(--shadow-lg); transform-origin:50% 42%; }
   .pb-backup-card h3 { flex:none; margin:0 0 var(--s-3); @apply tw:text-title-xs; }
   .pb-backup-body { min-height:0; overflow:auto; overscroll-behavior:contain; scrollbar-gutter:stable; scroll-padding-block:var(--s-2); overflow-wrap:anywhere; }
   .pb-backup-body:focus-visible { outline:2px solid var(--focus-color); outline-offset:-2px; border-radius:var(--r-sm); }
   .pb-backup-body > p { margin:0; @apply tw:text-secondary tw:text-label tw:leading-loose; }
   .pb-backup-summary { @apply tw:grid tw:gap-[3px]; margin:var(--s-4) 0; @apply tw:p-s-3; border:1px solid var(--border-soft); @apply tw:rounded-md; background:var(--bg-deep); }
   .pb-backup-summary strong { @apply tw:overflow-hidden tw:text-ellipsis tw:whitespace-nowrap tw:text-primary tw:text-label; }
   .pb-backup-summary span { @apply tw:text-muted tw:text-label-xs; }
   .pb-backup-warning { @apply tw:text-warning-text tw:text-label-xs tw:leading-body; }
   .pb-backup-actions { flex:none; @apply tw:flex tw:justify-end tw:gap-s-2 tw:flex-wrap; }
  /* Overlay already blurs the background; keep the card opaque to avoid double backdrop-filter haze. */
  .pb-backup-card {
    background:
      linear-gradient(125deg,color-mix(in srgb,var(--glass-specular) 60%,transparent),transparent 28%,transparent 72%,color-mix(in srgb,var(--accent) 6%,transparent)),
      var(--bg-surface);
    border-color:var(--border-strong);
    box-shadow:inset 0 1px 0 var(--glass-highlight),var(--shadow-lg);
  }
  @media (prefers-reduced-transparency: reduce) {
    .pb-backup-overlay { -webkit-backdrop-filter:none !important; backdrop-filter:none !important; }
  }
  @supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))) {
    .pb-backup-overlay { background:var(--art-backdrop); }
  }
</style>

<style scoped>
@reference "../assets/css/tailwind.css";
.utility-trigger { @apply tw:relative; }
.portable-backup-note { @apply tw:m-0 tw:text-secondary tw:text-label; overflow-wrap:anywhere; }
.backup-scope { margin:var(--s-2) 0; color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:var(--lh-body); }
.backup-scope a { color:var(--accent); text-decoration:underline; }
.utility-label { margin:var(--s-3) 0 var(--s-2); font:600 var(--fs-label-sm)/var(--lh-body) var(--font-sans); }
.utility-actions .btn { @apply tw:justify-start tw:min-h-[44px]; padding:var(--s-2) var(--s-3); @apply tw:text-label; }
.utility-actions .btn:not(:disabled) { border-color:transparent; }
.utility-actions .btn:hover:not(:disabled) { background:var(--bg-hover); @apply tw:text-primary; }
.utility-divider { margin:var(--s-3) 0; background:var(--border-soft); }
.utility-trigger-dots {
  line-height: 1;
  letter-spacing: 0.08em;
}
.utility-dot { border-radius: 50%;
  background: var(--warning);
  box-shadow: 0 0 0 1.5px var(--bg-surface), 0 0 6px color-mix(in srgb, var(--warning) 60%, transparent);
}
.utility-note {
  @apply tw:flex tw:items-center tw:gap-s-2 tw:mb-s-3; padding: var(--s-2) var(--s-3);
  border: 1px solid color-mix(in srgb, var(--warning) 45%, transparent);
  @apply tw:rounded-md;
  background: color-mix(in srgb, var(--warning) 10%, transparent);
  @apply tw:text-warning-text tw:text-label;
}
</style>
