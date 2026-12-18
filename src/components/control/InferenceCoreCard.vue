<template>
  <section class="inference-perf-card inference-core" aria-labelledby="inference-core-title">
    <div class="inference-card-head">
      <h3 id="inference-core-title">零 Python 原生核心（sd.cpp）</h3>
      <span v-if="sdCppCore" class="inference-chip" role="status">{{ sdCppCoreBadge }}</span>
    </div>
    <p v-if="sdCppCore" class="inference-core-note">
      {{ sdCppCore.installed ? '零 Python 原生核心就绪 · 支持 Anima / MOSS / 视频 / 4x 放大'
        : `${sdCppCore.outdated ? '更新至' : '安装'} ${sdCppCore.release}（约 ${formatSetupBytes(sdCppCore.downloadBytes)}${sdCppCore.outdated ? '，替换旧版核心' : ''}）· 解锁 MOSS Spectrum、Anima TeaCache 与内置 4x 放大` }}
    </p>
    <p v-else class="inference-core-note" role="status">{{ setup.checking.value ? '正在检查原生核心…' : '暂未读取到原生核心状态。' }}</p>
    <p v-if="sdCppCore?.acceleration" class="inference-core-note">
      {{ sdCppCore.acceleration.architecture }} 单架构加速包 · {{ sdCppCore.acceleration.installed ? '已就绪' : formatSetupBytes(sdCppCore.acceleration.downloadBytes) }}
    </p>
    <p v-if="coreBlocker" class="inference-core-note" role="status">{{ coreBlocker }}</p>
    <div class="inference-inline-actions">
      <button v-if="coreAttempted && setup.operationUncertain.value && !setup.operation.value" class="btn btn-primary btn-sm" type="button" :disabled="setup.checking.value" @click="setup.reconcile">继续核对进度</button>
      <button v-else-if="sdCppCore && (!sdCppCore.installed || sdCppCore.acceleration?.installed === false)" class="btn btn-primary btn-sm" type="button"
        :disabled="!canInstallSdCppCore" aria-describedby="inference-core-consent" @click="installCore">
        {{ sdCppCore.installed ? '准备本机加速包' : sdCppCore.outdated ? '一键更新核心' : '一键安装核心' }}
      </button>
      <button v-else-if="!sdCppCore" class="btn btn-ghost btn-sm" type="button" :disabled="setup.checking.value" @click="setup.recheck">重新检查核心</button>
      <button class="btn btn-ghost btn-sm" type="button" @click="emit('manage')">管理免 Python 模型</button>
    </div>
    <p v-if="sdCppCore && (!sdCppCore.installed || sdCppCore.acceleration?.installed === false)" id="inference-core-consent" class="inference-core-note">
      点击安装或更新即同意下载并接受 <a v-if="sdCppLicense" :href="sdCppLicense" target="_blank" rel="noopener noreferrer">sd.cpp 许可</a><span v-else>sd.cpp 许可</span>。
    </p>
    <SetupTransferProgress v-if="coreProgressAtTop && coreOperation?.status === 'running'" :title="runnerOperation ? '安装或升级原生推理器' : '准备 sd.cpp 核心'" :phase="setupTransferPhase(coreOperation)"
      :received="coreOperation.downloadedBytes" :total="coreOperation.totalBytes" :current-file="coreOperation.currentFile" :message="setup.message.value || coreOperation.message">
      <button v-if="setup.operationUncertain.value" class="btn btn-quiet btn-sm" type="button" :disabled="setup.checking.value" @click="setup.reconcile">继续核对进度</button>
      <button v-else class="btn btn-quiet btn-sm" type="button" :disabled="!setup.canCancel.value" @click="setup.cancel">{{ ['pending', 'accepted'].includes(setup.cancelState.value) ? '正在取消…' : '取消准备' }}</button>
    </SetupTransferProgress>
    <p v-if="setup.error.value && feedbackInCore" class="inference-inline-error" role="alert">{{ setup.error.value }}</p>
    <details v-if="nativeRunners" class="inference-runners-drawer">
      <StudioDisclosureSummary>
        <span>共享 CUDA 与原生推理器</span>
        <span class="inference-chip inference-summary-meta">{{ nativeRunnersSummary }}</span>
      </StudioDisclosureSummary>
      <div class="inference-runners-list" data-disclosure-content>
        <div class="inference-runner-row">
          <div class="inference-runner-copy">
            <strong>{{ nativeRunners.cudaRuntime.label }}</strong>
            <small>
              {{ cudaRuntimeSubtitle }}
            </small>
          </div>
          <div class="inference-inline-actions">
            <span class="inference-chip">{{ cudaRuntimeBadge }}</span>
            <button
              v-if="!nativeRunners.cudaRuntime.installed || nativeRunners.cudaRuntime.outdated || nativeRunners.cudaRuntime.legacyAdopted"
              class="btn btn-ghost btn-sm"
              type="button"
              :disabled="!setup.canInstallRunner('cuda-runtime')"
              @click="installUnifiedRunner('cuda-runtime')"
            >
              {{ nativeRunners.cudaRuntime.legacyAdopted ? '归入共享目录' : nativeRunners.cudaRuntime.outdated ? '升级运行库' : '安装运行库' }}
            </button>
            <button
              v-if="nativeRunners.cudaRuntime.canRollback"
              class="btn btn-quiet btn-sm"
              type="button"
              :disabled="!setup.canRollbackRunner('cuda-runtime')"
              @click="rollbackUnifiedRunner('cuda-runtime')"
            >
              回滚至 v{{ nativeRunners.cudaRuntime.previousVersion }}
            </button>
          </div>
        </div>
        <div v-for="runner in nativeRunners.runners" :key="runner.id" class="inference-runner-row">
          <div class="inference-runner-copy">
            <strong>{{ runner.label }}</strong>
            <small>{{ runnerSubtitle(runner) }}</small>
          </div>
          <div class="inference-inline-actions">
            <span class="inference-chip">{{ runnerBadge(runner) }}</span>
            <button
              v-if="runner.manifestAvailable && (!runner.installed || runner.outdated)"
              class="btn btn-ghost btn-sm"
              type="button"
              :disabled="!setup.canInstallRunner(runner.id)"
              @click="installUnifiedRunner(runner.id)"
            >
              {{ runner.outdated ? '升级' : '安装' }}
            </button>
            <button
              v-if="runner.canRollback"
              class="btn btn-quiet btn-sm"
              type="button"
              :disabled="!setup.canRollbackRunner(runner.id)"
              @click="rollbackUnifiedRunner(runner.id)"
            >
              回滚至 v{{ runner.previousVersion }}
            </button>
          </div>
        </div>
      </div>
    </details>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { NativeRunnerId, NativeRunnerStatus } from '@/api/inferenceSetupApi'
import type { useInferenceSetup } from '@/composables/control/useInferenceSetup'
import { formatSetupBytes, setupTransferPhase } from '@/utils/localSetupPreparation'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import SetupTransferProgress from './SetupTransferProgress.vue'

const props = defineProps<{
  setup: ReturnType<typeof useInferenceSetup>
  coreAttempted: boolean
  coreProgressAtTop: boolean
  feedbackInCore: boolean
}>()
const emit = defineEmits<{ attempt: []; manage: [] }>()
const { sdCppCore, coreOperation, canInstallSdCppCore, nativeRunners, runnerOperation } = props.setup
const sdCppLicense = computed(() => sdCppCore.value?.sources?.find(source => source.licenseUrl)?.licenseUrl)
const sdCppCoreBadge = computed(() => {
  const core = sdCppCore.value
  if (core?.installed) return `已就绪 · ${core.backend === 'cuda' ? 'CUDA 12' : 'Vulkan'}`
  return core?.outdated ? '发现旧版 · 建议更新' : '未安装 · 免装 Python'
})
const coreBlocker = computed(() => {
  const core = sdCppCore.value, plan = props.setup.plan.value
  if (!core || core.installed) return ''
  if (props.setup.workspacePending.value) return 'AI 工作区已更改，重启绘遇后可在新目录安装。'
  if (!core.supported) return core.reason || '此设备暂不支持自动安装原生核心。'
  if (plan?.freeBytes == null) return '请先在模型管理中选择可写的 AI 工作区。'
  if (plan.freeBytes < core.requiredBytes) return `工作区空间不足 · 需要 ${formatSetupBytes(core.requiredBytes)} · 当前可用 ${formatSetupBytes(plan.freeBytes)}`
  return ''
})
function installCore() {
  emit('attempt')
  void props.setup.installSdCppCore()
}
function installUnifiedRunner(id: NativeRunnerId) {
  emit('attempt')
  void props.setup.installNativeRunner(id)
}
function rollbackUnifiedRunner(id: NativeRunnerId) {
  emit('attempt')
  void props.setup.rollbackNativeRunner(id)
}
const nativeRunnersSummary = computed(() => {
  const data = nativeRunners.value
  if (!data) return ''
  const ready = data.runners.filter(r => r.installed).length
  const arch = data.architecture ? `${data.architecture} · ` : ''
  return `${arch}已就绪 ${ready}/${data.runners.length}`
})
const cudaRuntimeBadge = computed(() => {
  const cuda = nativeRunners.value?.cudaRuntime
  if (!cuda) return ''
  if (cuda.installed && cuda.legacyAdopted) return `兼容复用 · v${cuda.activeVersion ?? cuda.targetVersion}`
  if (cuda.installed && !cuda.outdated) return `已就绪 · v${cuda.activeVersion ?? cuda.targetVersion}`
  if (cuda.outdated) return `可升级至 v${cuda.targetVersion}`
  return cuda.supported ? '待安装' : '需 NVIDIA CUDA'
})
const cudaRuntimeSubtitle = computed(() => {
  const cuda = nativeRunners.value?.cudaRuntime
  if (!cuda) return ''
  if (cuda.legacyAdopted) return `已复用旧版 sd.cpp 内 ${cuda.dllCount} 个校验 DLL，归入共享目录免重下`
  if (cuda.installed && !cuda.outdated) return `sd.cpp · H3 · VoxCPM2 共享 ${cuda.dllCount} 个已校验 CUDA DLL`
  return cuda.downloadBytes > 0 ? `需下载 ${formatSetupBytes(cuda.downloadBytes)} · 供全部原生引擎复用` : '支持本地零拷贝复用'
})
function runnerBadge(runner: NativeRunnerStatus): string {
  if (runner.installed && runner.legacyAdopted) return '本地兼容版'
  if (runner.installed && !runner.outdated) return runner.activeVersion ? `v${runner.activeVersion} · 已就绪` : '已就绪'
  if (runner.installed && runner.outdated) return `可升级至 v${runner.targetVersion ?? ''}`
  if (!runner.supported) return '架构不支持'
  return runner.manifestAvailable ? '未安装' : '待随版发布'
}
function runnerSubtitle(runner: NativeRunnerStatus): string {
  const arch = runner.architecture ? `${runner.architecture} · ` : ''
  if (runner.installed && !runner.outdated) {
    return runner.legacyAdopted ? `${arch}沿用旧目录二进制，保留原模型兼容` : `${arch}SHA-256 校验与防写租约保护`
  }
  if (!runner.manifestAvailable) return `${arch}当前版本尚未附带此架构的在线分发包`
  return runner.downloadBytes > 0
    ? `${arch}下载 ${formatSetupBytes(runner.downloadBytes)} · 原子切换支持回滚`
    : `${arch}可原地升级并保留上一版本回滚`
}
</script>

<style scoped>
.inference-core .inference-card-head { flex-wrap: wrap; }
.inference-runners-drawer { margin-block-start: var(--s-2); border-top: 1px solid var(--border-soft); padding-block-start: var(--s-1); }
.inference-runners-list { display: grid; gap: var(--s-2); padding-block: var(--s-2) var(--s-1); }
.inference-runner-row {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-2);
  padding: var(--s-2) var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-sm);
  background: var(--bg-surface);
}
.inference-runner-copy { display: grid; gap: 2px; min-inline-size: 0; flex: 1 1 14rem; }
.inference-runner-copy strong { font-size: var(--fs-label-sm); color: var(--text-primary); }
.inference-runner-copy small { font-size: var(--fs-label-xs); color: var(--text-secondary); }

summary { cursor: pointer; min-height: var(--control-height); align-content: center; color: var(--text-primary); }
.inference-settings .btn { flex-shrink: 0; white-space: nowrap; }
</style>
