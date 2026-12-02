<template>
  <details class="preparation">
    <StudioDisclosureSummary>手动管理已有环境与逐项下载<span>{{ models.length - matched }} 项待核对</span></StudioDisclosureSummary>
    <div data-disclosure-content class="preparation-body">
      <label class="route-label" for="setup-comfy-route">ComfyUI 运行方式</label>
      <StudioSelect id="setup-comfy-route" v-model="route" class="route-select" label="ComfyUI 运行方式" :options="[
        { value: 'desktop', label: '官方 Desktop' },
        { value: 'portable', label: 'Windows Portable 便携包' },
        { value: 'manual', label: '已有 Python / Conda 环境' },
      ]" />
      <ol v-content-motion:fade="route" class="preparation-steps">
        <li>
          <h3>准备运行环境</h3>
          <template v-if="route === 'desktop'">
            <p>确认 Desktop 实际模型目录（Python 由 Desktop 维护）。</p>
            <a href="https://docs.comfy.org/installation/desktop/windows" target="_blank" rel="noopener noreferrer">Desktop 文档</a>
          </template>
          <template v-else-if="route === 'portable'">
            <p>解压便携包并保留 <code>python_embeded</code> 原名。</p>
            <a href="https://docs.comfy.org/installation/comfyui_portable_windows" target="_blank" rel="noopener noreferrer">Portable 文档</a>
          </template>
          <template v-else>
            <p>受管启动识别 <code>ComfyUI/main.py</code> 与 <code>venv</code>。</p>
            <a href="https://docs.comfy.org/installation/manual_install" target="_blank" rel="noopener noreferrer">手动安装说明</a>
          </template>
          <div class="preparation-links"><a href="https://docs.comfy.org/installation/system_requirements" target="_blank" rel="noopener noreferrer">系统与硬件要求</a></div>
        </li>
        <li>
          <h3>工作区目录</h3>
          <code>{{ snapshot.comfy.path }}</code>
          <p>服务地址 {{ snapshot.comfy.host }} · 更改目录需重启生效</p>
          <button v-if="desktop" class="btn btn-ghost btn-sm" type="button" :disabled="blocked || !!activeId || !!downloadId" @click="$emit('workspace')">选择 AI 工作区</button>
        </li>
        <li>
          <h3>依赖节点 · KJNodes</h3>
          <div class="preparation-links">
            <a href="https://github.com/kijai/ComfyUI-KJNodes" target="_blank" rel="noopener noreferrer">KJNodes 仓库</a>
            <span>{{ snapshot.nodes.state === 'checked' ? (snapshot.nodes.missing.length ? '缺少：' + snapshot.nodes.missing.join(' · ') : '已就绪') : '启动 ComfyUI 后检查' }}</span>
          </div>
        </li>
        <li>
          <h3>模型文件</h3>
          <p>基础模型共 {{ formatBytes(totalBytes) }}；待下载/校验 {{ formatBytes(pendingBytes) }}。</p>
          <div v-if="models[0]?.preparation" class="preparation-links">
            <a :href="models[0].preparation.modelCardUrl" target="_blank" rel="noopener noreferrer">模型说明</a>
            <a :href="models[0].preparation.licenseUrl" target="_blank" rel="noopener noreferrer">许可协议</a>
          </div>
          <ul class="preparation-models">
            <li v-for="model in models" :key="model.id">
              <div class="model-heading"><strong>{{ model.label }}</strong><span :data-state="state(model)">{{ stateLabel(model) }}</span></div>
              <code>{{ model.path }}</code>
              <a v-if="model.preparation?.upstreamLicenseUrl" :href="model.preparation.upstreamLicenseUrl" target="_blank" rel="noopener noreferrer">组件上游许可</a>
              <p v-if="model.preparation">应为 {{ formatBytes(model.preparation.expectedBytes) }}<span v-if="model.bytes !== null">；发现 {{ formatBytes(model.bytes) }}</span></p>
              <div class="verification-actions">
                <button class="btn btn-ghost btn-sm" type="button" :disabled="blocked || !!activeId || !!downloadId || state(model) !== 'bytes-match'" @click="verify(model)">校验 SHA-256</button>
                <button v-if="activeId === model.id" class="btn btn-ghost btn-sm" type="button" @click="cancel">取消校验</button>
              </div>
              <p v-if="activeId === model.id" role="status">正在校验 {{ formatBytes(bytesRead) }} / {{ formatBytes(expectedBytes) }}（{{ Math.floor(bytesRead / expectedBytes * 100) }}%）</p>
              <p v-if="results[model.id]" :data-verification="results[model.id].state" role="status">{{ results[model.id].message }}</p>
              <p v-if="notices[model.id]" role="status">{{ notices[model.id] }}</p>
            </li>
          </ul>
          <label class="preparation-ack"><input v-model="reviewed" type="checkbox">已核对运行方式、目录与来源许可</label>
          <p v-if="workspacePending" role="status">工作区修改尚未生效，重启绘遇后继续。</p>
          <p v-else-if="workspaceUnconfirmed" role="status">桌面工作区未确认，请先选择工作区。</p>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="!reviewed || workspaceBlocked" @click="confirmed = true">查看准备清单</button>
          <div v-if="confirmed && reviewed && !workspaceBlocked" class="download-checklist" role="region" aria-label="模型下载与校验清单">
            <ol>
              <li v-for="model in models" :key="model.id">
                <template v-if="model.preparation">
                  <strong>{{ model.label }}</strong>
                  <div class="verification-actions">
                    <StudioProgressDownload
                      :label="model.label"
                      :size="formatBytes(model.preparation.expectedBytes)"
                      :busy="downloadId === model.id"
                      :phase-label="downloadPhaseLabel"
                      :progress="downloadPercent"
                      :complete="downloadFailed[model.id] === false && !!downloadNotices[model.id]"
                      :disabled="!!activeId || (!!downloadId && downloadId !== model.id)"
                      :retry="!!downloadFailed[model.id]"
                      @download="download(model)"
                      @cancel="cancelDownload"
                    />
                  </div>
                  <p v-if="downloadId === model.id" role="status">{{ downloadPhaseLabel }} {{ formatBytes(downloadBytes) }} / {{ formatBytes(downloadExpected) }}（{{ Math.floor(downloadBytes / downloadExpected * 100) }}%）</p>
                  <p v-if="downloadNotices[model.id]" role="status">{{ downloadNotices[model.id] }}</p>
                  <a :href="model.preparation.url" target="_blank" rel="noopener noreferrer">手动下载（{{ formatBytes(model.preparation.expectedBytes) }}）</a>
                  <code>{{ model.path }}</code>
                  <code>SHA-256: {{ model.preparation.sha256 }}</code>
                  <details><StudioDisclosureSummary>PowerShell 校验命令</StudioDisclosureSummary><code>{{ hashCommand(model.path) }}</code></details>
                </template>
              </li>
            </ol>
            <div class="verification-actions">
              <button class="btn btn-ghost btn-sm" type="button" @click="copyPlan">复制清单</button>
              <button class="btn btn-ghost btn-sm" type="button" @click="$emit('refresh')">重新检查</button>
              <span v-if="copyNotice" role="status">{{ copyNotice }}</span>
            </div>
          </div>
        </li>
      </ol>
    </div>
  </details>
</template>

<script setup lang="ts">
import { localSetupApi } from '../api/localSetupApi.ts'
import { computed, ref, watch, onUnmounted, type Ref } from 'vue'
import StudioSelect from './ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioProgressDownload from '@/components/ui/StudioProgressDownload.vue'
import type {
  LocalSetupModel, LocalSetupResponse, LocalSetupVerificationResult, LocalSetupDownloadResult,
} from '../../types/local-setup.ts'
import { modelPreparationState as state, formatSetupBytes as formatBytes } from '../utils/localSetupPreparation.ts'
import { copyText } from '../utils/clipboard.ts'

function useLocalSetupVerification(models: Ref<LocalSetupModel[]>) {
  const activeId = ref(''), bytesRead = ref(0), expectedBytes = ref(0)
  const results = ref<Record<string, LocalSetupVerificationResult>>({})
  const notices = ref<Record<string, string>>({})
  let controller: AbortController | null = null
  let disposed = false
  function cancel() {
    const id = activeId.value
    controller?.abort(); controller = null; activeId.value = ''
    if (id) notices.value = { ...notices.value, [id]: '已取消校验，结果仍待确认' }
  }
  function reset() { cancel(); results.value = {}; notices.value = {}; bytesRead.value = 0; expectedBytes.value = 0 }
  async function verify(model: LocalSetupModel) {
    if (activeId.value || disposed || !model.preparation) return
    const request = new AbortController()
    controller = request; activeId.value = model.id; bytesRead.value = 0; expectedBytes.value = model.preparation.expectedBytes
    notices.value = { ...notices.value, [model.id]: '' }
    // A retry must not clear a known failure before a new result arrives.
    if (results.value[model.id]?.state === 'sha256-match') {
      const next = { ...results.value }; delete next[model.id]; results.value = next
    }
    try {
      const result = await localSetupApi.verifyModel(model.id, { signal: request.signal, onProgress(event) {
        if (!disposed && controller === request && !request.signal.aborted) { bytesRead.value = event.bytesRead; expectedBytes.value = event.expectedBytes }
      } })
      if (!disposed && controller === request && !request.signal.aborted) {
        if (result.path !== model.path || (result.state === 'sha256-match' && (result.bytes !== model.preparation.expectedBytes || result.sha256 !== model.preparation.sha256))) throw new Error('校验结果与当前文件清单不一致，请重新检查')
        results.value = { ...results.value, [model.id]: result }
      }
    } catch (cause) {
      if (!disposed && controller === request && !request.signal.aborted) notices.value = { ...notices.value, [model.id]: cause instanceof Error ? cause.message : '校验未完成，请重试' }
    } finally { if (controller === request) { controller = null; activeId.value = '' } }
  }
  watch(models, reset)
  onUnmounted(() => { disposed = true; cancel() })
  return { activeId, bytesRead, expectedBytes, results, notices, verify, cancel }
}

function useLocalSetupDownload(workspace: Ref<string>, ready: Ref<boolean>, onResult: (result: LocalSetupDownloadResult) => void) {
  const activeId = ref(''), bytesRead = ref(0), expectedBytes = ref(0), phase = ref('downloading')
  const notices = ref<Record<string, string>>({}), failed = ref<Record<string, boolean>>({})
  const progressMessage = ref('')
  let controller: AbortController | null = null, disposed = false
  function cancel() {
    const id = activeId.value
    controller?.abort(); controller = null; activeId.value = ''; progressMessage.value = ''
    if (id) { notices.value = { ...notices.value, [id]: '已取消下载，已有模型保留；已接收的部分可在重试时续传' }; failed.value = { ...failed.value, [id]: true } }
  }
  async function download(model: LocalSetupModel) {
    if (disposed || activeId.value || !ready.value || !model.preparation) return
    const request = new AbortController(), confirmedWorkspace = workspace.value
    controller = request; activeId.value = model.id; bytesRead.value = 0; expectedBytes.value = model.preparation.expectedBytes; phase.value = 'checking'; progressMessage.value = ''
    notices.value = { ...notices.value, [model.id]: '' }
    try {
      const result = await localSetupApi.downloadModel(model.id, { workspacePath: confirmedWorkspace, signal: request.signal, onProgress(event) {
        if (!disposed && controller === request && !request.signal.aborted) { bytesRead.value = event.bytesRead; expectedBytes.value = event.expectedBytes; phase.value = event.phase; progressMessage.value = event.message ?? '' }
      } })
      if (disposed || controller !== request || request.signal.aborted) return
      if (result.path !== model.path || workspace.value !== confirmedWorkspace) throw new Error('下载结果与当前工作区清单不一致，请重新检查')
      if (result.state === 'failed') { onResult(result); throw new Error(result.message) }
      if (result.bytes !== model.preparation.expectedBytes || result.sha256 !== model.preparation.sha256) throw new Error('下载完整性结果与固定清单不一致，请重新检查')
      notices.value = { ...notices.value, [model.id]: result.message }; failed.value = { ...failed.value, [model.id]: false }
      controller = null; activeId.value = ''
      onResult(result)
    } catch (cause) {
      if (!disposed && controller === request && !request.signal.aborted) {
        notices.value = { ...notices.value, [model.id]: cause instanceof Error ? cause.message : '下载未完成，请重试' }
        failed.value = { ...failed.value, [model.id]: true }
      }
    } finally { if (controller === request) { controller = null; activeId.value = '' } }
  }
  watch(workspace, () => { cancel(); notices.value = {}; failed.value = {} })
  watch(ready, value => { if (!value) cancel() })
  onUnmounted(() => { disposed = true; cancel() })
  return { activeId, bytesRead, expectedBytes, phase, progressMessage, notices, failed, download, cancel }
}

const props = defineProps<{ snapshot: LocalSetupResponse; desktop: boolean; blocked: boolean; workspacePending?: boolean; workspaceUnconfirmed?: boolean }>()
const emit = defineEmits<{ busy: [value: boolean]; workspace: []; refresh: []; 'verification-result': [result: LocalSetupVerificationResult]; 'download-result': [result: LocalSetupDownloadResult] }>()
const route = ref(props.snapshot.comfy.layout === 'portable' ? 'portable' : props.snapshot.comfy.layout === 'venv' ? 'manual' : 'desktop')
const reviewed = ref(false), confirmed = ref(false), copyNotice = ref('')
const models = computed(() => props.snapshot.models.filter(model => model.required))
const { activeId, bytesRead, expectedBytes, results, notices, verify, cancel } = useLocalSetupVerification(models)
const workspaceBlocked = computed(() => props.blocked || props.workspacePending || props.workspaceUnconfirmed)
const downloadReady = computed(() => reviewed.value && confirmed.value && !workspaceBlocked.value && !activeId.value)
const { activeId: downloadId, bytesRead: downloadBytes, expectedBytes: downloadExpected, phase: downloadPhase,
  notices: downloadNotices, failed: downloadFailed, download, cancel: cancelDownload } = useLocalSetupDownload(
  computed(() => props.snapshot.workspace.path), downloadReady, result => emit('download-result', result))
const downloadPhaseLabel = computed(() => ({
  checking: '正在核对已有文件', connecting: '正在连接下载源', downloading: '正在下载',
  retrying: '正在重试下载', verifying: '正在验证并发布',
})[downloadPhase.value] ?? '正在处理')
watch([activeId, downloadId], values => emit('busy', values.some(Boolean)), { immediate: true })
const downloadPercent = computed(() => Math.max(0, Math.min(100, Math.floor(downloadBytes.value / (downloadExpected.value || 1) * 100))))
watch(results, values => { for (const result of Object.values(values)) emit('verification-result', result) })
const matched = computed(() => models.value.filter(model => state(model) === 'bytes-match').length)
const totalBytes = computed(() => models.value.reduce((sum, model) => sum + (model.preparation?.expectedBytes ?? 0), 0))
const pendingBytes = computed(() => models.value.filter(model => state(model) !== 'bytes-match').reduce((sum, model) => sum + (model.preparation?.expectedBytes ?? 0), 0))
function stateLabel(model: LocalSetupModel): string {
  if (results.value[model.id]?.state === 'sha256-match') return 'SHA-256 相符（本次读取）'
  if (results.value[model.id]) return '完整性未通过，请核对'
  return ({ missing: '未发现', unknown: '状态未知', 'size-mismatch': '大小不符，待核对', 'bytes-match': '大小相符，未校验 SHA-256' })[state(model)]
}
function hashCommand(path: string): string { return `Get-FileHash -LiteralPath '${path.replaceAll("'", "''")}' -Algorithm SHA256` }
const planIdentity = computed(() => JSON.stringify([route.value, props.snapshot.workspace.path,
  props.snapshot.comfy.path, props.snapshot.comfy.host, props.snapshot.comfy.layout,
  models.value.map(model => [model.id, model.path, model.preparation?.url, model.preparation?.revision,
    model.preparation?.expectedBytes, model.preparation?.sha256, model.preparation?.modelCardUrl,
    model.preparation?.licenseUrl, model.preparation?.upstreamLicenseUrl])]))
// Completion refreshes file status; consent remains valid for the same paths, sources and licenses.
watch(planIdentity, () => {
  reviewed.value = false; confirmed.value = false; copyNotice.value = ''
})
watch(reviewed, () => { confirmed.value = false; copyNotice.value = '' })
watch(workspaceBlocked, () => { reviewed.value = false; confirmed.value = false })
async function copyPlan() {
  const plan = ['绘遇手动准备清单（不自动安装或接受许可）', `运行方式：${route.value}`, `工作区：${props.snapshot.workspace.path}`, `ComfyUI：${props.snapshot.comfy.path}`, `服务地址：${props.snapshot.comfy.host}`, '确认此实例实际读取同一 models 目录；需要当前 ComfyUI 环境与 KJNodes。', ...models.value.map(model => `${model.label}\n保存到：${model.path}\n字节：${model.preparation?.expectedBytes}\n来源：${model.preparation?.url}\n许可与上游说明：${model.preparation?.licenseUrl}\n${model.preparation?.modelCardUrl}\n组件上游许可：${model.preparation?.upstreamLicenseUrl ?? '见作者许可'}\nSHA-256：${model.preparation?.sha256}\n只读校验：${hashCommand(model.path)}`), '放置并核对 SHA-256 后重启 ComfyUI、重新检查，再真实出图；文件或节点检查不等于出图通过。'].join('\n\n')
  copyNotice.value = await copyText(plan) ? '清单已复制' : '复制失败，请手动选中清单文字'
}
</script>

<style scoped>
.preparation { margin-top:var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-md); padding:var(--s-3); background:var(--bg-deep); overflow-wrap:anywhere; }
.preparation summary { cursor:pointer; font-size:var(--fs-label); }
.preparation summary > span { color:var(--text-secondary); margin-left:var(--s-3); }
.preparation-body, .preparation p { color:var(--text-secondary); font-size:var(--fs-label); line-height:var(--lh-body); }
.preparation p { margin:var(--s-2) 0; }
.preparation h3 { color:var(--text-primary); font-size:var(--fs-label); margin:0; }
.preparation code { display:block; overflow-wrap:anywhere; color:var(--text-secondary); font-size:var(--fs-label-xs); }
.preparation a { color:var(--accent); text-underline-offset:3px; }
.route-label { display:block; color:var(--text-primary); margin:var(--s-3) 0 var(--s-2); }
.route-select { width:100%; }
.preparation-steps { padding-left:var(--s-5); display:grid; gap:var(--s-4); margin:var(--s-4) 0 0; }
.verification-actions, .preparation-links, .model-heading { display:flex; flex-wrap:wrap; gap:var(--s-2) var(--s-3); }
.preparation-models { display:grid; gap:var(--s-3); list-style:none; padding:0; margin:var(--s-3) 0; }
.model-heading strong { color:var(--text-primary); }
.model-heading span[data-state="size-mismatch"] { color:var(--warning-text); }
.preparation-ack { display:flex; align-items:flex-start; gap:var(--s-2); margin:var(--s-3) 0; color:var(--text-primary); cursor:pointer; }
.preparation-ack input { margin-top:4px; flex-shrink:0; }
.download-checklist { margin-top:var(--s-3); padding-top:var(--s-3); border-top:1px solid var(--border-soft); }
.download-checklist ol { display:grid; gap:var(--s-4); padding-left:var(--s-5); }
.download-checklist li > a { display:block; margin:var(--s-2) 0; }
.download-checklist details { margin:var(--s-2) 0; }
.preparation p[data-verification="sha256-match"] { color:var(--success-text); }
.preparation p[data-verification="hash-mismatch"], .preparation p[data-verification="changed"] { color:var(--warning-text); }
.preparation button:disabled { color:var(--text-disabled); opacity:1; cursor:not-allowed; }
.preparation :is(a, button, summary, select, input):focus-visible { outline:none; box-shadow:var(--focus-shadow); }
</style>
