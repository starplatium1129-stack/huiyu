<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import StudioDialog from '@/components/ui/StudioDialog.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { desktopRuntimeFetch, desktopRuntimeIdentity } from '@/platform/desktop/runtime'

const props = defineProps<{ active: boolean }>()
const kinds = [
  ['models', '模型与 LoRA'], ['artwork', '作品原图'], ['video', '视频成片'],
  ['cache', '缩略图与缓存'], ['database', '数据库'], ['logs', '日志'], ['otherMedia', '其他媒体'],
] as const
const colors: Record<string, string> = {
  models: 'var(--accent)', artwork: 'var(--palette-teal-400, var(--accent))',
  video: 'var(--palette-violet-500, var(--info))', cache: 'var(--warn)',
  database: 'var(--success)', logs: 'var(--text-muted)', otherMedia: 'var(--border-strong)',
}
type Size = { path: string; bytes: number }
type Disk = { totalBytes: number; totalFiles: number; partial: boolean;
  categories: Record<string, { files: number; bytes: number; largest: Size[] }> }
type Entry = Size & { id: string; reason: string; outputBytes?: number }
type Preview = { planId: string; items: Entry[]; partial: boolean }
type Duplicate = { files: string[]; bytes: number }
const data = shallowRef<Disk | null>(null)
const preview = shallowRef<Preview | null>(null)
const duplicates = shallowRef<Duplicate[] | null>(null)
const duplicatesPartial = ref(false)
const selected = shallowRef<string[]>([])
const checkedIds = computed(() => new Set(selected.value))
const dialog = ref(false), confirmed = ref(false)
const conversion = ref(false), minimumAge = ref(90)
const busy = ref(''), error = ref(''), notice = ref('')
const shown = computed(() => kinds.flatMap(([key, label]) => {
  const section = data.value?.categories[key]
  return section ? [{ key, label, ...section, percent: data.value?.totalBytes ? section.bytes / data.value.totalBytes * 100 : 0 }] : []
}))
const estimated = computed(() => {
  const ids = checkedIds.value
  return preview.value?.items.reduce((total, item) => ids.has(item.id) ? total + item.bytes - (item.outputBytes ?? 0) : total, 0) ?? 0
})
const reasons: Record<string, string> = { orphanThumbnail: '孤儿缩略图', expiredTemp: '过期临时文件', rotatedLog: '已轮转旧日志', convertPng: '无损 WebP' }
let request: AbortController | undefined
let source = ''
const ready = () => desktopRuntimeIdentity()

// Keep the triggering button focusable while run() rejects repeat requests.
function scanButton(name: string) {
  const pending = busy.value === name
  return { disabled: Boolean(busy.value) && !pending, 'aria-disabled': pending || undefined, 'aria-busy': pending || undefined }
}
// Memoized rows must read the current selection, not an old v-model array.
function selectItem(id: string, event: Event) {
  const next = new Set(selected.value)
  if ((event.currentTarget as HTMLInputElement).checked) next.add(id)
  else next.delete(id)
  selected.value = [...next]
  confirmed.value = false
}
function releasePreview() {
  if (dialog.value || busy.value === 'apply') return
  preview.value = null; selected.value = []; confirmed.value = false
}
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  return numberFormat.format(bytes / (bytes < 1024 ** 2 ? 1024 : bytes < 1024 ** 3 ? 1024 ** 2 : 1024 ** 3))
    + (bytes < 1024 ** 2 ? ' KiB' : bytes < 1024 ** 3 ? ' MiB' : ' GiB')
}
async function call(action: string, signal: AbortSignal, body?: object) {
  const res = await desktopRuntimeFetch('/api/workspace/storage-diagnostics/' + action, {
    signal, method: body ? 'POST' : 'GET', cache: 'no-store',
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  if (!res.ok) {
    const payload = await res.json().catch(() => null)
    throw new Error(typeof payload?.message === 'string' ? payload.message : '存储请求未完成，请重试')
  }
  return res
}
async function run<T>(name: string, work: (signal: AbortSignal) => Promise<T>, accept: (value: T) => void) {
  if (busy.value) return
  const identity = ready(), controller = new AbortController()
  request = controller; busy.value = name; error.value = ''; notice.value = ''
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(name === 'duplicates' || name === 'convert' || (name === 'apply' && conversion.value) ? 180_000 : 45_000)])
  try {
    const value = await work(signal)
    if (!signal.aborted && identity === ready() && request === controller) accept(value)
  } catch (e) {
    if (!controller.signal.aborted && request === controller) error.value = e instanceof Error ? e.message : '存储请求未完成'
  } finally { if (request === controller) { busy.value = ''; request = undefined } }
}
function refresh() {
  return run('overview', async signal => (await call('overview', signal)).json() as Promise<Disk>, result => { data.value = result; source = ready() })
}
function inspect() {
  return run('preview', async signal => (await call('cleanup', signal, { dryRun: true })).json() as Promise<Preview>, result => {
    conversion.value = false; preview.value = result; selected.value = []; confirmed.value = false; dialog.value = true
  })
}
function inspectConversion() {
  if (!Number.isSafeInteger(minimumAge.value) || minimumAge.value < 7 || minimumAge.value > 3650) {
    error.value = '请选择 7–3650 天的作品年龄。'; return
  }
  return run('convert', async signal => (await call('convert', signal, { dryRun: true, days: minimumAge.value })).json() as Promise<Preview>, result => {
    conversion.value = true; preview.value = result; selected.value = []; confirmed.value = false; dialog.value = true
  })
}
function apply() {
  const planId = preview.value?.planId, entries = [...selected.value], converting = conversion.value
  if (!planId || !entries.length || !confirmed.value) return
  return run('apply', async signal => (await call(converting ? 'convert' : 'cleanup', signal, {
    dryRun: false, planId, confirmation: converting ? '确认转码' : '确认清理', selected: entries,
  })).json() as Promise<{ removed: string[]; converted: string[]; skipped: string[]; freedBytes: number }>, result => {
    const count = converting ? result.converted.length : result.removed.length
    notice.value = `已${converting ? '转码' : '清理'} ${count} 项，释放 ${size(result.freedBytes)}。${result.skipped.length ? ` ${result.skipped.length} 项已变化或不符合条件，未处理。` : ''}`
    dialog.value = false; preview.value = null; selected.value = []
    data.value = null
  })
}
function checkDuplicates() {
  return run('duplicates', async signal => (await call('duplicates', signal)).json() as Promise<{ groups: Duplicate[]; partial: boolean }>, result => {
    duplicates.value = result.groups; duplicatesPartial.value = result.partial
  })
}
function download() {
  return run('bundle', async signal => (await call('bundle', signal)).blob(), blob => {
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url; anchor.download = 'huiyu-diagnostics.zip'; anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 15_000)
    notice.value = '已生成本地诊断包，未上传或共享。'
  })
}
watch(() => props.active, active => {
  if (active && (!data.value || source !== ready())) {
    preview.value = null; dialog.value = false; void refresh()
  }
  if (!active && busy.value !== 'apply') {
    request?.abort(); request = undefined; busy.value = ''
    dialog.value = false; preview.value = null; selected.value = []
  }
}, { immediate: true })
onScopeDispose(() => request?.abort())
</script>

<template>
  <section class="panel-card disk-panel" :aria-busy="Boolean(busy)">
    <header>
      <h2 class="panel-heading">存储与体检</h2>
      <p>查看当前工作区的文件占用。不会清理模型、收藏或作品原图。</p>
    </header>
    <div v-if="data" v-memo="[data]" class="disk-details">
      <strong>{{ size(data.totalBytes) }} · {{ data.totalFiles }} 个文件</strong>
      <div v-if="data.totalBytes" class="disk-meter" aria-label="各类别空间占用">
        <span v-for="item in shown" :key="item.key" :title="`${item.label} · ${size(item.bytes)} · ${item.percent.toFixed(1)}%`"
          :style="{ flexGrow: item.bytes, backgroundColor: colors[item.key] }" />
      </div>
      <details v-for="item in shown" :key="item.key" class="disk-category">
        <StudioDisclosureSummary>{{ item.label }} · {{ size(item.bytes) }} ({{ item.percent.toFixed(1) }}%) · {{ item.files }} 项</StudioDisclosureSummary>
        <ul><li v-for="file in item.largest" :key="file.path"><span>{{ file.path }}</span><strong>{{ size(file.bytes) }}</strong></li></ul>
      </details>
      <p v-if="data.partial">目录过大，仅显示已扫描部分。</p>
    </div>
    <div class="disk-actions">
      <button class="btn btn-quiet" type="button" v-bind="scanButton('overview')" @click="refresh">{{ busy === 'overview' ? '刷新中…' : '刷新占用' }}</button>
      <button class="btn btn-primary" type="button" v-bind="scanButton('preview')" @click="inspect">{{ busy === 'preview' ? '扫描候选项…' : '预览体检清理' }}</button>
      <button class="btn btn-quiet" type="button" v-bind="scanButton('duplicates')" @click="checkDuplicates">{{ busy === 'duplicates' ? '正在查重…' : '查找重复文件' }}</button>
      <button class="btn btn-quiet" type="button" :disabled="Boolean(busy)" @click="download"><ArchiveIcon name="download" />导出脱敏诊断包</button>
    </div>
    <details class="disk-convert">
      <StudioDisclosureSummary>无损转换旧 PNG</StudioDisclosureSummary>
      <p>只列出未收藏、无既有回执保护、可完整保留像素和配方的 PNG。其余作品不改动。</p>
      <label>原图至少保存 <input v-model.number="minimumAge" type="number" step="1" min="7" max="3650" :disabled="Boolean(busy)" /> 天</label>
      <button class="btn btn-quiet" type="button" v-bind="scanButton('convert')" @click="inspectConversion">{{ busy === 'convert' ? '检查转换条件…' : '预览可转换作品' }}</button>
    </details>
    <p v-if="busy" role="status">正在{{ busy === 'apply' ? '清理选中项' : busy === 'bundle' ? '打包诊断' : '读取工作区' }}…</p>
    <p v-if="error && !dialog" role="alert">{{ error }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <div v-if="duplicates" v-memo="[duplicates, duplicatesPartial]" class="disk-duplicates">
      <h3>重复文件（仅供核对）</h3>
      <p v-if="duplicatesPartial">已到扫描上限，结果不包含所有大文件。</p>
      <p v-if="!duplicates.length">未在这次扫描中发现内容相同的独立文件。</p>
      <details v-for="group in duplicates" :key="group.files[0]">
        <StudioDisclosureSummary>每份 {{ size(group.bytes) }} · {{ group.files.length }} 份</StudioDisclosureSummary>
        <ul><li v-for="file in group.files" :key="file">{{ file }}</li></ul>
      </details>
    </div>
  </section>
  <StudioDialog v-model:open="dialog" :title="conversion ? '预览可转换作品' : '预览可清理项'" size="lg" :closedby="busy === 'apply' ? 'none' : 'closerequest'" :show-close="busy !== 'apply'" @close="releasePreview">
    <p>预览没有改动任何文件。只处理勾选且仍与预览一致的项目。</p>
    <p v-if="preview?.partial">有更多候选项，清理这一批后可重新扫描。</p>
    <p v-if="!preview?.items.length">没有符合条件的项目。</p>
    <!-- Render an empty list on close so v-memo releases the previous rows. -->
    <ul v-show="preview?.items.length" class="disk-select">
      <li v-for="item in preview?.items" :key="item.id" v-memo="[item, checkedIds.has(item.id), busy === 'apply']">
        <label><input :checked="checkedIds.has(item.id)" :value="item.id" type="checkbox" :disabled="busy === 'apply'" @change="selectItem(item.id, $event)" />
          <span>{{ reasons[item.reason] || item.reason }} · {{ item.path }}</span><strong>{{ size(item.bytes) }}<template v-if="item.outputBytes !== undefined"> → {{ size(item.outputBytes) }}</template></strong></label>
      </li>
    </ul>
    <label v-if="selected.length" class="disk-confirm"><input v-model="confirmed" type="checkbox" :disabled="busy === 'apply'" />我已核对，确认{{ conversion ? '无损转码替换' : '删除' }}选中项</label>
    <p v-if="error" role="alert">{{ error }}</p>
    <template #footer>
      <span class="disk-total" role="status">已选 {{ selected.length }} 项，预计释放 {{ size(estimated) }}</span>
      <button class="btn btn-quiet" type="button" :disabled="busy === 'apply'" @click="dialog = false">关闭</button>
      <button class="btn btn-danger" type="button" :disabled="!confirmed || !selected.length || Boolean(busy)" @click="apply">{{ conversion ? '确认转码' : '确认清理' }}</button>
    </template>
  </StudioDialog>
</template>

<style scoped>
.disk-panel,.disk-details,.disk-duplicates { display:grid; gap:var(--s-3); }
.disk-panel p { color:var(--text-secondary); margin:0; }
.disk-actions { display:flex; flex-wrap:wrap; gap:var(--s-2); }
.disk-meter { display:flex; block-size:1.25rem; overflow:hidden; border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-elevated); }
.disk-meter span { flex-basis:0; min-width:0; }
.disk-category ul,.disk-select { list-style:none; padding:0; }
.disk-category li,.disk-select label { display:flex; gap:var(--s-2); align-items:start; justify-content:space-between; }
.disk-category span,.disk-select span,.disk-duplicates li { overflow-wrap:anywhere; }
.disk-select { display:grid; gap:var(--s-3); }
.disk-select label span { flex:1; }
.disk-select strong,.disk-category strong { flex-shrink:0; }
.disk-convert input { inline-size:6rem; margin:var(--s-2); }
.disk-total { margin-inline-end:auto; font-variant-numeric:tabular-nums; }
@media (max-width:540px) { .disk-total { flex-basis:100%; } }
.disk-confirm { display:flex; align-items:center; gap:var(--s-2); }
</style>
