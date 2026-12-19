<script setup lang="ts">
import { computed, onScopeDispose, ref } from 'vue'
import { irodoriRuntimeReady, readIrodoriVoiceSetup, IRODORI_JAPANESE_ONLY } from '@/application/voice/enginePolicy'
import { irodoriVoiceApi } from '@/api/irodoriVoiceApi'
import { useIrodoriInstaller } from '@/composables/control/useIrodoriInstaller'
import { confirmAction } from '@/composables/useConfirm'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import type { VoiceSetupStatus } from '@/types/api'
import { formatSetupBytes } from '@/utils/localSetupPreparation'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'

const props = defineProps<{
  status: VoiceSetupStatus
  blocked: boolean
  unconfirmed: boolean
  active: boolean
  reloadStatus: () => Promise<VoiceSetupStatus | undefined>
}>()
const emit = defineEmits<{ activate: []; change: [] }>()
const owner = runtimeResourceIdentity(), workspace = props.status.workspacePath
const lifetime = new AbortController()
onScopeDispose(() => lifetime.abort())
const probing = ref(false), editing = ref('')
const issue = ref(''), notice = ref('')
const current = () => !lifetime.signal.aborted && owner === runtimeResourceIdentity() && props.status.workspacePath === workspace
const setup = computed(() => props.unconfirmed ? undefined : readIrodoriVoiceSetup(props.status.irodori))
const positiveRuntime = computed(() => irodoriRuntimeReady(setup.value))
const activeProfiles = computed(() => Object.values(setup.value?.profileCandidates ?? {}).some(row => row.eligible && row.enabled))
const pendingEdit = computed(() => probing.value || Boolean(editing.value))

const { plan, operation, recovery, reviewed, busy, cancelling, notice: installNotice, error: installError,
  planBlock, canInstall, progress, recheck, install, cancel } = useIrodoriInstaller({
  workspace: () => props.status.workspacePath,
  blocked: () => props.blocked || props.unconfirmed || pendingEdit.value,
  onChanged: () => { void props.reloadStatus() },
})
const locked = computed(() => pendingEdit.value || busy.value)
const disabled = computed(() => props.blocked || props.unconfirmed || locked.value)
const canProbe = computed(() => !disabled.value && !recovery.value && setup.value?.runnerPresent && setup.value.modelPresent)

const phaseLabels = {
  'missing-runtime': '缺少受管原生执行器',
  'missing-model': '缺少已校验的模型',
  cold: '文件已检测到，尚未通过本次运行检查',
  starting: '正在检查本机执行器',
  ready: '上次本机运行检查通过',
  failed: '本机运行检查未通过',
} as const
const reasonLabels: Readonly<Record<string, string | undefined>> = {
  IRODORI_PROFILE_MISSING: '没有可用的已保存声线。',
  IRODORI_REFERENCE_LANGUAGE: '需明确标注为日语的参考音频。',
  IRODORI_REFERENCE_MISSING: '参考音频不存在或不可读。',
  IRODORI_REFERENCE_UNSAFE: '参考音频不在允许的本机目录。',
  IRODORI_REFERENCE_WAV: '需使用 PCM16 WAV（16–96 kHz，单声道或双声道）。',
  IRODORI_REFERENCE_SIZE: '参考音频不能超过 6 MiB。',
  IRODORI_REFERENCE_DURATION: '参考音频需为 0.5–15 秒。',
}
const candidates = computed(() => Object.entries(setup.value?.profileCandidates ?? {}).map(([id, profile]) => ({
  id, ...profile, label: props.status.profiles[id]?.displayName || id,
  reasonLabel: profile.reason ? reasonLabels[profile.reason] || '请重新核对参考音频。' : '',
})))

async function probe() {
  if (!canProbe.value || !current()) return
  probing.value = true; issue.value = ''; notice.value = ''
  try {
    await irodoriVoiceApi.probe(lifetime.signal)
    if (!current()) return
    const refreshed = await props.reloadStatus()
    if (!current()) return
    if (!irodoriRuntimeReady(refreshed?.irodori)) throw new Error('已收到自检结果，但未能核对当前工作区，请重新检查。')
    notice.value = '本机自检通过。语音方式未变更，可单独选择要启用的日语声线。'
  } catch (cause) {
    if (current()) {
      issue.value = cause instanceof Error ? cause.message : '无法核对本机自检结果。'
      await props.reloadStatus()
    }
  } finally { probing.value = false }
}

async function setProfile(id: string) {
  const row = setup.value?.profileCandidates[id]
  if (!row || disabled.value || recovery.value || !current() || !row.enabled && (!row.eligible || !positiveRuntime.value)) return
  const enabled = !row.enabled, label = props.status.profiles[id]?.displayName || id
  editing.value = id; issue.value = ''; notice.value = ''
  let confirmed = false
  try {
    const accepted = await confirmAction({
      title: enabled ? `为「${label}」启用 Irodori？` : `停用「${label}」的 Irodori 声线？`,
      message: enabled
        ? '请确认有权使用这段日语录音。只为 Irodori 保存参考设置，不会转换或覆盖 Vox 权重，也不会更改当前语音方式。'
        : '只停用这个角色在 Irodori 的声线。原参考音频、Vox 配置和当前语音方式均保留。',
      confirmLabel: enabled ? '启用此声线' : '停用此声线',
      danger: false,
      signal: lifetime.signal,
    })
    if (!accepted || !current() || props.blocked) return
    // Recheck after the confirmation, not before it. The server also compares
    // the exact source/destination revision before applying the narrow patch.
    const fresh = readIrodoriVoiceSetup((await props.reloadStatus())?.irodori)
    const prior = fresh?.profileCandidates[id]
    if (!current()) return
    if (!prior || prior.revision !== row.revision || prior.enabled === enabled
      || enabled && (!prior.eligible || !irodoriRuntimeReady(fresh))) {
      throw new Error('声线、工作区或运行状态已变化，未提交修改。请重新核对。')
    }
    const result = await irodoriVoiceApi.setProfile(id, { enabled, expectedRevision: row.revision }, lifetime.signal)
    if (!current()) return
    confirmed = true
    const verified = readIrodoriVoiceSetup((await props.reloadStatus())?.irodori)?.profileCandidates[id]
    if (!current()) return
    if (!verified || verified.revision !== result.candidate.revision || verified.enabled !== enabled) {
      throw new Error('保存回执已收到，但最新声线状态尚未核对；请刷新。')
    }
    emit('change')
    notice.value = enabled ? '已启用此角色的 Irodori 参考。语音方式未变更。' : '已停用此角色的 Irodori 声线；原资料保留。'
  } catch (cause) {
    if (current()) {
      if (!confirmed) await props.reloadStatus()
      if (current()) issue.value = (cause instanceof Error ? cause.message : '声线设置结果尚未确认。')
        + (confirmed ? '' : '本次不会自动重试。')
    }
  } finally { editing.value = '' }
}

function prepareInstall() {
  if (!canInstall.value) return
  issue.value = ''; notice.value = ''
  return install()
}

function refresh() {
  if (locked.value || !current()) return
  issue.value = ''; notice.value = ''
  void Promise.all([props.reloadStatus(), recheck()])
}
defineExpose({ locked })
</script>

<template>
  <div class="irodori-card">
    <div class="irodori-heading">
      <div>
        <strong>Irodori-TTS · 日语试用</strong>
        <p>本机原生运行，不需要 Python。{{ IRODORI_JAPANESE_ONLY }} 需要中文发声时，请手动切回原引擎。</p>
      </div>
      <span class="irodori-status" role="status">
        {{ probing ? '正在检查本机执行器' : setup ? phaseLabels[setup.phase] : '运行状态尚未核对' }}
        <template v-if="!probing && positiveRuntime && setup?.device">
          · {{ setup.device.toLowerCase() === 'cpu' ? 'CPU' : 'GPU · ' + setup.device }}
        </template>
      </span>
    </div>

    <div class="irodori-actions">
      <button v-if="!active" class="btn btn-primary btn-sm" type="button"
        :disabled="disabled || !positiveRuntime || !activeProfiles || !!recovery" @click="emit('activate')">切到 Irodori 日语试用</button>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="!canProbe" @click="probe">检查本机发声</button>
      <button class="btn btn-quiet btn-sm" type="button" :disabled="locked" @click="refresh">{{ recovery ? '核对原安装' : '重新检查' }}</button>
    </div>
    <p v-if="positiveRuntime && !activeProfiles">请先为至少一位角色确认日语参考，再切换语音方式。</p>

    <details v-if="plan" :open="!plan.installed || !!recovery" class="irodori-details">
      <StudioDisclosureSummary>{{ plan.installed ? '已通过安装时的 CPU 加载自检' : '受管安装与使用条件' }}</StudioDisclosureSummary>
      <div data-disclosure-content class="irodori-group">
        <p>{{ plan.modelFile }} · 原生执行器 {{ plan.runtimeVersion }}</p>
        <p>下载 {{ formatSetupBytes(plan.downloadBytes) }}，至少需要 {{ formatSetupBytes(plan.requiredBytes) }} 可用空间。</p>
        <div class="irodori-actions">
          <a :href="plan.sources.runtime.url" target="_blank" rel="noopener noreferrer">原生执行器来源（{{ plan.sources.runtime.license }}）</a>
          <a :href="plan.sources.model.url" target="_blank" rel="noopener noreferrer">模型来源（{{ plan.sources.model.license }}）</a>
        </div>
        <p v-if="plan.sources.model.codecLicense">模型含上游音频编解码器，许可：{{ plan.sources.model.codecLicense }}。</p>
        <p v-if="planBlock">{{ planBlock }}</p>
        <label v-if="!plan.installed && !planBlock && !recovery" class="irodori-review">
          <input v-model="reviewed" type="checkbox" :disabled="disabled" />我已核对来源、使用条件及空间
        </label>
        <button v-if="!plan.installed && !recovery" class="btn btn-ghost btn-sm" type="button" :disabled="!canInstall" @click="prepareInstall">准备 Irodori 原生组件</button>
      </div>
    </details>
    <div v-if="operation?.status === 'running'" class="irodori-actions">
      <span role="status">{{ operation.message }} {{ progress }}</span>
      <button v-if="operation.cancelAllowed" class="btn btn-quiet btn-sm" type="button" :disabled="cancelling" @click="cancel">{{ cancelling ? '正在取消…' : '取消准备' }}</button>
    </div>

    <ul v-if="candidates.length" class="irodori-voices" aria-label="Irodori 角色声线">
      <li v-for="row in candidates" :key="row.id">
        <div>
          <strong>{{ row.label }}</strong>
          <span>{{ row.enabled ? (row.eligible ? '已单独启用' : '原参考需核对') : (row.eligible ? '可使用日语参考' : '未满足参考条件') }}</span>
          <small v-if="row.reasonLabel">{{ row.reasonLabel }}</small>
        </div>
        <button class="btn btn-ghost btn-sm" type="button" :aria-label="`${row.enabled ? '停用' : '启用'} ${row.label} 的 Irodori 声线`"
          :disabled="disabled || !!recovery || !row.enabled && (!row.eligible || !positiveRuntime)" @click="setProfile(row.id)">
          {{ editing === row.id ? '处理中…' : (row.enabled ? '停用' : '启用此声线') }}
        </button>
      </li>
    </ul>
    <p v-else-if="setup?.profileCandidatesError" role="alert">已有声线资料无法核对，未迁移或改动任何声线。</p>
    <p v-else-if="setup">没有可核对的旧声线；原语音资料未改动。</p>
    <p v-if="issue || installError" role="alert">{{ issue || installError }}</p>
    <p v-else-if="notice || installNotice" role="status">{{ notice || installNotice }}</p>
  </div>
</template>

<style scoped>
.irodori-card, .irodori-group { display: grid; gap: var(--s-2); }
.irodori-card p { margin: 0; color: var(--text-secondary); }
.irodori-heading, .irodori-actions, .irodori-voices li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
.irodori-heading > div { flex: 1 1 auto; }
.irodori-status { font-size: var(--fs-label); }
.irodori-details, .irodori-voices { border-block-start: 1px solid var(--border-soft); padding-block-start: var(--s-2); }
.irodori-review { display: flex; gap: var(--s-1); align-items: center; }
.irodori-voices { margin: 0; padding-inline-start: 0; list-style: none; }
.irodori-voices li { justify-content: space-between; padding-block: var(--s-2); }
.irodori-voices li > div { display: grid; gap: var(--s-1); }
.irodori-voices li span, .irodori-voices li small { color: var(--text-secondary); }
</style>
