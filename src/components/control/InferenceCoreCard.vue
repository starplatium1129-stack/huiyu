<template>
  <section class="inference-perf-card inference-core" :data-compact="coreReadyCompact ? 'true' : undefined" aria-labelledby="inference-core-title">
    <div class="inference-card-head">
      <div class="inference-core-title-row">
        <h3 id="inference-core-title">{{ inferenceCoreCardText('title') }}</h3>
        <span class="inference-tech-pill">sd.cpp</span>
        <span v-if="sdCppCore" class="inference-chip inference-core-state" :data-ready="sdCppCore.installed && !sdCppCore.outdated ? 'true' : undefined" role="status">{{ sdCppCoreBadge }}</span>
      </div>
      <!-- Compact ready state defers model management to the sibling primary disclosure -->
    </div>
    <template v-if="!coreReadyCompact">
      <p v-if="sdCppCore" class="inference-core-note">
        {{ sdCppCore.installed ? inferenceCoreCardText('readyNote')
          : inferenceCoreCardText('releaseNote', { value: sdCppCore.outdated ? inferenceCoreCardText('updateTo') : inferenceCoreCardText('install'), release: sdCppCore.release, value2: formatSetupBytes(sdCppCore.downloadBytes), value3: sdCppCore.outdated ? inferenceCoreCardText('replaceOld') : '' }) }}
      </p>
      <p v-else class="inference-core-note" role="status">{{ setup.checking.value ? inferenceCoreCardText('checking') : inferenceCoreCardText('unknown') }}</p>
      <p v-if="sdCppCore?.acceleration" class="inference-core-note">
        {{ inferenceCoreCardText('acceleration', { architecture: sdCppCore.acceleration.architecture, value: sdCppCore.acceleration.installed ? inferenceCoreCardText('ready') : formatSetupBytes(sdCppCore.acceleration.downloadBytes) }) }}
      </p>
      <p v-if="coreBlocker" class="inference-core-note" role="status">{{ coreBlocker }}</p>
      <div class="inference-inline-actions">
        <button v-if="sdCppCore && (!sdCppCore.installed || sdCppCore.acceleration?.installed === false)" class="btn btn-primary btn-sm" type="button"
          :disabled="!canInstallSdCppCore" aria-describedby="inference-core-consent" @click="installCore">
          {{ sdCppCore.installed ? inferenceCoreCardText('prepareAcceleration') : sdCppCore.outdated ? inferenceCoreCardText('updateCore') : inferenceCoreCardText('installCore') }}
        </button>
        <button v-else-if="!sdCppCore" class="btn btn-ghost btn-sm" type="button" :disabled="setup.checking.value" @click="setup.recheck">{{ inferenceCoreCardText('checkCore') }}</button>
        <button class="btn btn-ghost btn-sm" type="button" @click="emit('manage')">{{ inferenceCoreCardText('manageModels') }}</button>
      </div>
      <p v-if="sdCppCore && (!sdCppCore.installed || sdCppCore.acceleration?.installed === false)" id="inference-core-consent" class="inference-core-note">{{ inferenceCoreCardText('consent') }}<a v-if="sdCppLicense" :href="sdCppLicense" target="_blank" rel="noopener noreferrer">{{ inferenceCoreCardText('license') }}</a><span v-else>{{ inferenceCoreCardText('license') }}</span>。
      </p>
    </template>
    <SetupTransferProgress v-if="coreProgressAtTop && coreOperation?.status === 'running'" :title="runnerOperation ? inferenceCoreCardText('installRunner') : inferenceCoreCardText('prepareCore')" :phase="setupTransferPhase(coreOperation)"
      :received="coreOperation.downloadedBytes" :total="coreOperation.totalBytes" :current-file="coreOperation.currentFile" :message="setup.message.value || coreOperation.message">
      <button class="btn btn-quiet btn-sm" type="button" :disabled="!setup.canCancel.value" @click="setup.cancel">{{ setup.cancelling.value ? inferenceCoreCardText('cancelling') : inferenceCoreCardText('cancel') }}</button>
    </SetupTransferProgress>
    <p v-if="setup.error.value && feedbackInCore" class="inference-inline-error" role="alert">{{ setup.error.value }}</p>
    <details v-if="nativeRunners" class="inference-runners-drawer">
      <StudioDisclosureSummary>
        <span>{{ inferenceCoreCardText('sharedCuda') }}</span>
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
              {{ nativeRunners.cudaRuntime.legacyAdopted ? inferenceCoreCardText('adopt') : nativeRunners.cudaRuntime.outdated ? inferenceCoreCardText('upgradeRuntime') : inferenceCoreCardText('installRuntime') }}
            </button>
            <button
              v-if="nativeRunners.cudaRuntime.canRollback"
              class="btn btn-quiet btn-sm"
              type="button"
              :disabled="!setup.canRollbackRunner('cuda-runtime')"
              @click="rollbackUnifiedRunner('cuda-runtime')"
            >{{ inferenceCoreCardText('rollback', { previousVersion: nativeRunners.cudaRuntime.previousVersion ?? '' }) }}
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
              {{ runner.outdated ? inferenceCoreCardText('upgrade') : inferenceCoreCardText('install') }}
            </button>
            <button
              v-if="runner.canRollback"
              class="btn btn-quiet btn-sm"
              type="button"
              :disabled="!setup.canRollbackRunner(runner.id)"
              @click="rollbackUnifiedRunner(runner.id)"
            >{{ inferenceCoreCardText('rollback', { previousVersion: runner.previousVersion ?? '' }) }}
            </button>
          </div>
        </div>
      </div>
    </details>
  </section>
</template>

<script setup lang="ts">
import { inferenceCoreCardText } from '@/i18n/inferenceCoreCard'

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
const coreReadyCompact = computed(() => Boolean(
  sdCppCore.value?.installed
  && !sdCppCore.value.outdated
  && sdCppCore.value.acceleration?.installed !== false
  && coreOperation.value?.status !== 'running'
  && !props.setup.error.value
))
const sdCppCoreBadge = computed(() => {
  const core = sdCppCore.value
  if (core?.installed) return inferenceCoreCardText('readyBackend', { value: core.backend === 'cuda' ? 'CUDA 12' : 'Vulkan' })
  return core?.outdated ? inferenceCoreCardText('outdated') : inferenceCoreCardText('notInstalled')
})
const coreBlocker = computed(() => {
  const core = sdCppCore.value, plan = props.setup.plan.value
  if (!core || core.installed) return ''
  if (props.setup.workspacePending.value) return inferenceCoreCardText('restartWorkspace')
  if (!core.supported) return core.reason || inferenceCoreCardText('unsupported')
  if (plan?.freeBytes == null) return inferenceCoreCardText('selectWorkspace')
  if (plan.freeBytes < core.requiredBytes) return inferenceCoreCardText('lowSpace', { value: formatSetupBytes(core.requiredBytes), value2: formatSetupBytes(plan.freeBytes) })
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
  return inferenceCoreCardText('runnerCount', { arch, ready, length: data.runners.length })
})
const cudaRuntimeBadge = computed(() => {
  const cuda = nativeRunners.value?.cudaRuntime
  if (!cuda) return ''
  if (cuda.installed && cuda.legacyAdopted) return inferenceCoreCardText('reuseVersion', { value: cuda.activeVersion ?? cuda.targetVersion })
  if (cuda.installed && !cuda.outdated) return inferenceCoreCardText('readyVersion', { value: cuda.activeVersion ?? cuda.targetVersion })
  if (cuda.outdated) return inferenceCoreCardText('upgradeTarget', { targetVersion: cuda.targetVersion })
  return cuda.supported ? inferenceCoreCardText('pending') : inferenceCoreCardText('cudaRequired')
})
const cudaRuntimeSubtitle = computed(() => {
  const cuda = nativeRunners.value?.cudaRuntime
  if (!cuda) return ''
  if (cuda.legacyAdopted) return inferenceCoreCardText('legacyDlls', { dllCount: cuda.dllCount })
  if (cuda.installed && !cuda.outdated) return inferenceCoreCardText('sharedDlls', { dllCount: cuda.dllCount })
  return cuda.downloadBytes > 0 ? inferenceCoreCardText('downloadShared', { value: formatSetupBytes(cuda.downloadBytes) }) : inferenceCoreCardText('zeroCopy')
})
function runnerBadge(runner: NativeRunnerStatus): string {
  if (runner.installed && runner.legacyAdopted) return inferenceCoreCardText('compatible')
  if (runner.installed && !runner.outdated) return runner.activeVersion ? inferenceCoreCardText('versionReady', { activeVersion: runner.activeVersion }) : inferenceCoreCardText('ready')
  if (runner.installed && runner.outdated) return inferenceCoreCardText('upgradeVersion', { value: runner.targetVersion ?? '' })
  if (!runner.supported) return inferenceCoreCardText('unsupportedArch')
  return runner.manifestAvailable ? inferenceCoreCardText('absent') : inferenceCoreCardText('unreleased')
}
function runnerSubtitle(runner: NativeRunnerStatus): string {
  const arch = runner.architecture ? `${runner.architecture} · ` : ''
  if (runner.installed && !runner.outdated) {
    return runner.legacyAdopted ? inferenceCoreCardText('legacyBinary', { arch }) : inferenceCoreCardText('protected', { arch })
  }
  if (!runner.manifestAvailable) return inferenceCoreCardText('unavailable', { arch })
  return runner.downloadBytes > 0
    ? inferenceCoreCardText('runnerDownload', { arch, value: formatSetupBytes(runner.downloadBytes) })
    : inferenceCoreCardText('inPlace', { arch })
}
</script>

<style scoped>
.inference-core .inference-card-head { flex-wrap: wrap; }
.inference-core[data-compact="true"] { gap: var(--s-2); padding: var(--s-3) var(--s-4); background: var(--bg-base); }
.inference-core-title-row { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); min-inline-size: 0; }
.inference-tech-pill {
  padding: 1px var(--s-2); border-radius: var(--r-pill); border: 1px solid var(--border-soft);
  background: var(--bg-surface); color: var(--text-muted); font-family: var(--font-mono); font-size: var(--fs-mono-xs);
}
.inference-core-state::before { content: ""; inline-size: 6px; block-size: 6px; border-radius: var(--r-pill); border: 1.5px solid currentColor; flex: none; }
.inference-core-state[data-ready="true"] { border-color: color-mix(in srgb, var(--success) 38%, transparent); background: color-mix(in srgb, var(--success) 12%, var(--bg-surface)); color: var(--success-text); font-weight: 600; }
.inference-core-state[data-ready="true"]::before { border: 0; background: currentColor; }
.inference-runners-drawer {
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-surface);
  transition: border-color var(--motion-hover) var(--ease-out);
}
.inference-runners-drawer:hover,
.inference-runners-drawer[open] { border-color: var(--border-strong); }
.inference-runners-drawer > summary {
  cursor: pointer;
  min-height: var(--control-height-sm);
  padding: var(--s-2) var(--s-3);
  font-size: var(--fs-label-sm);
  font-weight: 500;
  color: var(--text-secondary);
}
.inference-runners-drawer[open] > summary { color: var(--text-primary); }
.inference-runners-list {
  display: grid; gap: var(--s-2);
  padding: var(--s-3);
  border-top: 1px solid var(--border-soft);
}
.inference-runner-row {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-2);
  padding: var(--s-2) var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-sm);
  background: var(--bg-base);
}
.inference-runner-copy { display: grid; gap: 2px; min-inline-size: 0; flex: 1 1 14rem; }
.inference-runner-copy strong { font-size: var(--fs-label-sm); color: var(--text-primary); }
.inference-runner-copy small { font-size: var(--fs-label-xs); color: var(--text-secondary); }

summary { cursor: pointer; min-height: var(--control-height); align-content: center; color: var(--text-primary); }
.inference-settings .btn { flex-shrink: 0; white-space: nowrap; }
</style>
