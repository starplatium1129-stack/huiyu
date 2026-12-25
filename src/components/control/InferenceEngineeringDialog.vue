<template>
  <StudioDialog
    v-model:open="open"
    size="lg"
    :title="tInferenceSettingsPanel('engineeringTitle')"
    :subtitle="tInferenceSettingsPanel('engineeringSubtitle')"
    dialog-class="inference-engineering-dialog"
  >
    <div class="eng-dialog-shell">
      <div class="eng-tabs studio-segments studio-segments--compact" role="tablist" :aria-label="tInferenceSettingsPanel('engineeringTitle')">
        <AnimatedSelection target="[aria-selected='true']" />
        <button
          type="button"
          role="tab"
          :aria-selected="activeTab === 'paths'"
          @click="activeTab = 'paths'"
        >
          <span>{{ tInferenceSettingsPanel('tabPaths') }}</span>
          <span v-if="pathDirty" class="eng-tab-dot" aria-hidden="true" />
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="activeTab === 'remote'"
          @click="activeTab = 'remote'"
        >
          <span>{{ videoSetupRequested ? tInferenceSettingsPanel('engineDrawerVideo') : tInferenceSettingsPanel('tabRemote') }}</span>
          <span v-if="remoteRestart" class="eng-tab-dot" aria-hidden="true" />
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="activeTab === 'diagnostics'"
          @click="activeTab = 'diagnostics'"
        >
          <span>{{ tInferenceSettingsPanel('tabDiagnostics') }}</span>
          <span v-if="diagnosticsAlert" class="eng-tab-dot eng-tab-dot--warn" aria-hidden="true" />
        </button>
      </div>

      <div class="eng-tab-body inference-settings">
        <InferenceResourceDrawer
          v-show="activeTab === 'paths'"
          :draft="draft"
          :discovery="discovery"
          :diagnostics="diagnostics"
          :busy="busy"
          :saving="saving"
          :dirty="dirty"
          :path-dirty="pathDirty"
          :controls-locked="controlsLocked"
          :overrides="overrides"
          :adoption-changes="adoptionChanges"
          :can-adopt-python="canAdoptPython"
          @edit="emit('edit', $event)"
          @refresh="emit('refresh')"
          @save="emit('save')"
          @adopt="emit('adopt')"
          @adopt-python="emit('adoptPython', $event)"
        />

        <div v-show="activeTab === 'remote'" id="control-remote-fields" class="eng-section">
          <InferenceEngineFields
            :draft="draft"
            :controls-locked="controlsLocked"
            :engine-overridden="engineOverridden"
            :video-setup-requested="videoSetupRequested"
            :video-return-target="videoReturnTarget"
            :video-paths-locked="videoPathsLocked"
            :show-local-preparation="showLocalPreparation"
            :local-preparation-locked="localPreparationLocked"
            @edit="emit('edit', $event)"
            @save="emit('save')"
            @video-paths="activeTab = 'paths'; emit('videoPaths')"
            @local-preparation="open = false; emit('localPreparation')"
          />

          <section v-if="snapshot?.active.remoteServe" class="inference-connection" :aria-label="tInferenceSettingsPanel('remoteDrawAria')">
            <div v-if="snapshot.remoteAddress" class="inference-actions">
              <div class="inference-address">
                <span class="inference-kicker">{{ tInferenceSettingsPanel('remoteAddressLabel') }}</span>
                <code>{{ snapshot.remoteAddress }}</code>
              </div>
              <div class="inference-inline-actions">
                <StudioCopyButton class="btn btn-ghost btn-sm" :label="tInferenceSettingsPanel('copyAddress')"
                  :content-key="snapshot.remoteAddress" :action="() => copyText(snapshot?.remoteAddress ?? '')" />
                <StudioCopyButton class="btn btn-quiet btn-sm" :label="tInferenceSettingsPanel('copyKey')"
                  :content-key="snapshot.active.remoteKey" :action="() => copyText(snapshot?.active.remoteKey ?? '')" />
              </div>
            </div>
            <template v-else>
              <p role="status">
                {{ !snapshot.remoteListening ? tInferenceSettingsPanel('remoteNotListening')
                  : loading ? tInferenceSettingsPanel('loadingRemoteAddr')
                  : snapshot.remoteAddress === undefined ? tInferenceSettingsPanel('remoteAddrUnavailable')
                  : tInferenceSettingsPanel('remotePortListening', { port: snapshot.active.remotePort }) }}
              </p>
              <div v-if="snapshot.remoteListening && snapshot.remoteAddress === null" class="inference-actions">
                <StudioCopyButton class="btn btn-ghost btn-sm" :label="tInferenceSettingsPanel('copyForwardCmd')"
                  :content-key="remoteForwardCommand" :action="() => copyText(remoteForwardCommand)" />
                <button class="btn btn-quiet btn-sm" type="button" :disabled="loading || saving" @click="emit('refresh')">{{ tInferenceSettingsPanel('refreshAddr') }}</button>
              </div>
            </template>
          </section>

          <MuseRelayConnection v-if="open && activeTab === 'remote' && snapshot?.museRelayUrl" :key="snapshot.museRelayUrl" :url="snapshot.museRelayUrl" />
        </div>

        <div v-show="activeTab === 'diagnostics'" class="eng-section eng-diagnostics">
          <div class="eng-diag-head">
            <div class="eng-diag-meta">
              <strong>{{ tInferenceSettingsPanel('diagnosticsTitle') }}</strong>
              <span v-if="diagnosticsSummaryMeta" class="eng-diag-sub">{{ diagnosticsSummaryMeta }}</span>
            </div>
            <button class="btn btn-ghost btn-sm" type="button" :disabled="probing" @click="emit('diagnose')">
              <ArchiveIcon name="health" />
              {{ probing ? tInferenceSettingsPanel('probing') : tInferenceSettingsPanel('probeDeps') }}
            </button>
          </div>
          <p v-if="diagnostics && diagnostics.configuration !== 'valid'" role="alert" class="inference-inline-error">{{ diagnostics.message }}</p>
          <p v-if="probeError" role="alert" class="inference-inline-error">{{ probeError }}</p>
          <div v-if="probe" class="eng-deps-grid" role="status">
            <div v-for="(version, name) in probe.probe.dependencies" :key="name" class="eng-dep-item">
              <span class="eng-dep-name">{{ name }}</span>
              <code class="eng-dep-ver">{{ version }}</code>
            </div>
          </div>
        </div>
      </div>
    </div>

    <template #footer="{ close }">
      <div class="eng-dialog-footer">
        <div class="eng-footer-status">
          <span v-if="dirty">{{ tInferenceSettingsPanel('dirtyHint') }}</span>
          <span v-else-if="restartRequired">{{ tInferenceSettingsPanel('restartRequiredHint') }}</span>
        </div>
        <div class="eng-footer-actions">
          <button v-if="dirty" class="btn btn-quiet btn-sm" type="button" :disabled="saving || restarting" @click="emit('discard')">
            {{ tInferenceSettingsPanel('discard') }}
          </button>
          <button v-if="dirty" class="btn btn-primary btn-sm" type="button" :disabled="controlsLocked" @click="emit('save')">
            {{ saving ? tInferenceSettingsPanel('saving') : tInferenceSettingsPanel('saveSettings') }}
          </button>
          <button
            v-else-if="restartRequired && canRestart"
            class="btn btn-primary btn-sm"
            type="button"
            :disabled="busy || restarting"
            @click="emit('restart')"
          >
            <ArchiveIcon name="refresh" />
            {{ restarting ? tInferenceSettingsPanel('restarting') : remoteRestart ? tInferenceSettingsPanel('restartAndCheckRemote') : tInferenceSettingsPanel('restartNow') }}
          </button>
          <button v-else class="btn btn-ghost btn-sm" type="button" @click="close('')">
            {{ tInferenceSettingsPanel('closeDrawer') }}
          </button>
        </div>
      </div>
    </template>
  </StudioDialog>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import type {
  InferenceDiagnostics,
  InferenceDiscovery,
  InferenceProbeResponse,
  InferenceSettings,
  InferenceSettingsResponse,
  LocalPythonCandidate,
} from '@/types/generation'
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import StudioDialog from '@/components/ui/StudioDialog.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { copyText } from '@/utils/clipboard'
import InferenceEngineFields from './InferenceEngineFields.vue'
import InferenceResourceDrawer from './InferenceResourceDrawer.vue'
import MuseRelayConnection from './MuseRelayConnection.vue'
import { tInferenceSettingsPanel } from '@/i18n/inferenceSettingsPanel'

export type EngineeringTab = 'paths' | 'remote' | 'diagnostics'

const props = defineProps<{
  draft: InferenceSettings
  snapshot: InferenceSettingsResponse | null
  diagnostics: InferenceDiagnostics | null
  discovery: InferenceDiscovery | null
  probe: InferenceProbeResponse | null
  probing: boolean
  probeError: string
  diagnosticsSummaryMeta: string
  diagnosticsAlert: boolean
  loading: boolean
  busy: boolean
  saving: boolean
  restarting: boolean
  dirty: boolean
  pathDirty: boolean
  restartRequired: boolean
  canRestart: boolean
  remoteRestart: boolean
  controlsLocked: boolean
  engineOverridden: boolean
  overrides: string[]
  adoptionChanges: boolean
  canAdoptPython: (candidate: LocalPythonCandidate) => boolean
  videoSetupRequested: boolean
  videoReturnTarget: RouteLocationRaw
  videoPathsLocked: boolean
  showLocalPreparation: boolean
  localPreparationLocked: boolean
}>()

const open = defineModel<boolean>('open', { required: true })
const activeTab = defineModel<EngineeringTab>('activeTab', { required: true })

const remoteForwardCommand = computed(() => {
  const port = props.snapshot?.active.remotePort
  return port ? `tailscale serve --bg --tcp=${port} tcp://127.0.0.1:${port}` : ''
})

const emit = defineEmits<{
  edit: [patch: Partial<InferenceSettings>]
  refresh: []
  save: []
  discard: []
  restart: []
  adopt: []
  adoptPython: [candidate: LocalPythonCandidate]
  diagnose: []
  videoPaths: []
  localPreparation: []
}>()
</script>

<style scoped>
.eng-dialog-shell { display: grid; gap: var(--s-4); min-inline-size: 0; }
.eng-tabs { align-self: start; justify-self: start; max-inline-size: 100%; }
.eng-tabs button { display: inline-flex; align-items: center; gap: var(--s-2); }
.eng-tab-dot { width: 6px; height: 6px; border-radius: var(--r-pill); background: var(--accent); flex-shrink: 0; }
.eng-tab-dot--warn { background: var(--warning-text); }
.eng-tab-body { min-inline-size: 0; }
.eng-section { display: grid; gap: var(--s-3); min-inline-size: 0; }

.eng-diag-head {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-3);
  padding: var(--s-3) var(--s-4); border: 1px solid var(--border-soft); border-radius: var(--r-md);
  background: var(--bg-base);
}
.eng-diag-meta { display: grid; gap: 2px; min-inline-size: 0; }
.eng-diag-meta strong { font-size: var(--fs-label); color: var(--text-primary); }
.eng-diag-sub { font-size: var(--fs-label-xs); color: var(--text-secondary); }

.eng-deps-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr)); gap: var(--s-2); }
.eng-dep-item {
  display: flex; align-items: center; justify-content: space-between; gap: var(--s-2);
  padding: var(--s-1) var(--s-2); border-radius: var(--r-sm);
  border: 1px solid var(--border-soft); background: var(--bg-base);
  font-size: var(--fs-label-xs); min-inline-size: 0;
}
.eng-dep-name { color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.eng-dep-ver { font-family: var(--font-mono); color: var(--text-primary); flex-shrink: 0; font-variant-numeric: tabular-nums; }

.eng-dialog-footer { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-3); width: 100%; }
.eng-footer-status { font-size: var(--fs-label-xs); color: var(--text-secondary); }
.eng-footer-actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); margin-inline-start: auto; }
</style>
