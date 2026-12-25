<template>
  <div class="control-panel-stack voice-panel">
    <section class="panel-card voice-primary-card" aria-labelledby="voice-mode-heading">
      <header class="voice-summary-head">
        <div class="voice-summary-title">
          <h2 id="voice-mode-heading" class="panel-heading">{{ controlVoicePanelText('mode') }}</h2>
          <span class="voice-active-chip" role="status">
            <ArchiveIcon :name="currentEngine === 'off' ? 'mute' : 'sound'" />
            {{ engineUnconfirmed ? controlVoicePanelText('unknown') : currentEngineLabel }}
          </span>
        </div>
        <button class="btn btn-quiet btn-sm" type="button" :disabled="refreshBlocked" @click="refreshVoice">
          <ArchiveIcon name="refresh" />{{ setupLoading ? controlVoicePanelText('checking') : controlVoicePanelText('refresh') }}
        </button>
      </header>

      <p v-if="notice" class="voice-feedback" role="status">{{ notice }}</p>
      <p v-if="localError || setupError" class="voice-error" role="alert">{{ localError || setupError }}</p>

      <fieldset class="voice-mode-fieldset" :disabled="voiceSetupLocked || saving || packBusy || !!removingProfileId">
        <legend class="sr-only">{{ controlVoicePanelText('selectMode') }}</legend>
        <div class="voice-mode-grid">
          <label v-for="mode in voiceModes" :key="mode.id" class="voice-mode-card" :data-active="!engineUnconfirmed && activeModeGroup === mode.id">
            <input
              class="sr-only"
              type="radio"
              name="voice-mode-group"
              :value="mode.id"
              :checked="!engineUnconfirmed && shownSection === mode.id"
              :disabled="saving"
              @change="selectVoiceMode(mode.id)"
            />
            <div class="voice-mode-title">
              <ArchiveIcon :name="mode.icon" />
              <strong>{{ mode.title }}</strong>
              <span class="voice-badge" :data-live="!engineUnconfirmed && activeModeGroup === mode.id">
                {{ !engineUnconfirmed && activeModeGroup === mode.id ? (currentEngine === IRODORI_ENGINE ? controlVoicePanelText('selected') : controlVoicePanelText('active')) : mode.tag }}
              </span>
            </div>
            <span class="voice-mode-meta">{{ mode.meta }}</span>
          </label>
        </div>
      </fieldset>

      <!-- Inline quick strip for zero-config modes (system / off) -->
      <p v-if="saving && (shownSection === 'off' || shownSection === 'system')" class="voice-feedback" role="status">{{ controlVoicePanelText('switching') }}</p>
      <div v-else-if="shownSection === 'system'" class="voice-inline-strip" :aria-label="controlVoicePanelText('systemPreview')">
        <span v-if="!speechSupported" class="voice-warn-inline" role="status">{{ controlVoicePanelText('systemMissing') }}</span>
        <div class="voice-action-row">
          <button class="btn btn-ghost btn-sm" type="button" :disabled="!speechSupported || systemPreviewBusy === 'nene'" @click="previewSystemCharacter('nene')">
            <ArchiveIcon name="nene" />{{ controlVoicePanelText('previewNene') }}</button>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="!speechSupported || systemPreviewBusy === 'natsume'" @click="previewSystemCharacter('natsume')">
            <ArchiveIcon name="natsume" />{{ controlVoicePanelText('previewNatsume') }}</button>
          <button v-if="currentEngine !== 'system'" class="btn btn-primary btn-sm" type="button" :disabled="saving" @click="applyEngine('system')">{{ controlVoicePanelText('enableSystem') }}</button>
        </div>
      </div>

      <div v-else-if="shownSection === 'off' && currentEngine === 'off' && !engineUnconfirmed" class="voice-inline-strip" :aria-label="controlVoicePanelText('voiceOff')">
        <span class="voice-muted-inline">{{ controlVoicePanelText('textOnlyNote') }}</span>
        <button class="btn btn-primary btn-sm" type="button" :disabled="saving" @click="applyEngine('system')">{{ controlVoicePanelText('turnOnSystem') }}</button>
      </div>
    </section>

    <section v-if="shownSection === 'openai-tts'" class="panel-card voice-detail-card" :aria-label="controlVoicePanelText('cloudSettings')">
      <div class="voice-card-head">
        <h3 class="panel-heading">{{ controlVoicePanelText('cloudEndpoint') }}</h3>
        <div class="voice-presets" role="group" :aria-label="controlVoicePanelText('presets')">
          <button class="btn btn-quiet btn-sm" type="button" @click="applyApiPreset('siliconflow')">{{ controlVoicePanelText('siliconflow') }}</button>
          <button class="btn btn-quiet btn-sm" type="button" @click="applyApiPreset('openai')">OpenAI</button>
          <button class="btn btn-quiet btn-sm" type="button" @click="applyApiPreset('custom')">{{ controlVoicePanelText('clear') }}</button>
        </div>
      </div>

      <form class="voice-form" @submit.prevent="saveOpenAiTts">
        <div class="voice-form-grid">
          <div class="voice-field">
            <label :for="ids.baseUrl">Base URL</label>
            <input :id="ids.baseUrl" v-model.trim="apiBaseUrl" class="input input-mono" type="url" placeholder="https://api.siliconflow.cn/v1" spellcheck="false" required />
          </div>
          <div class="voice-field">
            <label :for="ids.model">{{ controlVoicePanelText('modelName') }}</label>
            <input :id="ids.model" v-model.trim="apiModel" class="input input-mono" type="text" placeholder="FunAudioLLM/CosyVoice2-0.5B" spellcheck="false" required />
          </div>
          <div class="voice-field voice-field-span">
            <label :for="ids.apiKey">API Key</label>
            <div class="voice-key-row">
              <input :id="ids.apiKey" v-model.trim="apiKey" class="input input-mono" :type="showApiKey ? 'text' : 'password'"
                :placeholder="hasSavedApiKey && !clearApiKey ? controlVoicePanelText('savedKey') : controlVoicePanelText('bearerKey')"
                autocomplete="off" spellcheck="false" />
              <button class="btn btn-quiet btn-sm" type="button" :aria-pressed="showApiKey" @click="showApiKey = !showApiKey">{{ showApiKey ? controlVoicePanelText('hide') : controlVoicePanelText('show') }}</button>
            </div>
            <label v-if="hasSavedApiKey" class="voice-inline-check">
              <input v-model="clearApiKey" type="checkbox" /><span>{{ controlVoicePanelText('clearKey') }}</span>
            </label>
          </div>
          <div class="voice-field">
            <label :for="ids.voiceNene">{{ controlVoicePanelText('neneId') }}</label>
            <input :id="ids.voiceNene" v-model.trim="apiVoiceNene" class="input input-mono" type="text" placeholder="FunAudioLLM/CosyVoice2-0.5B:anna" spellcheck="false" />
          </div>
          <div class="voice-field">
            <label :for="ids.voiceNatsume">{{ controlVoicePanelText('natsumeId') }}</label>
            <input :id="ids.voiceNatsume" v-model.trim="apiVoiceNatsume" class="input input-mono" type="text" placeholder="FunAudioLLM/CosyVoice2-0.5B:bella" spellcheck="false" />
          </div>
          <div class="voice-field">
            <label :for="ids.defaultVoice">{{ controlVoicePanelText('fallbackVoice') }}</label>
            <input :id="ids.defaultVoice" v-model.trim="apiDefaultVoice" class="input input-mono" type="text" placeholder="alloy" spellcheck="false" />
          </div>
          <fieldset class="voice-field voice-fieldset">
            <legend class="voice-legend">{{ controlVoicePanelText('format') }}</legend>
            <div class="studio-segments studio-segments--compact voice-format-segments" role="radiogroup" :aria-label="controlVoicePanelText('format')">
              <AnimatedSelection target="[aria-checked='true']" />
              <button
                v-for="fmt in audioFormatOptions"
                :key="fmt.value"
                type="button"
                role="radio"
                :tabindex="apiFormat === fmt.value ? 0 : -1"
                :aria-checked="apiFormat === fmt.value"
                @click="apiFormat = fmt.value"
              >{{ fmt.label }}</button>
            </div>
          </fieldset>
        </div>

        <div class="voice-action-row">
          <button class="btn btn-primary btn-sm" type="submit" :disabled="saving || apiTesting">
            {{ saving ? controlVoicePanelText('saving') : controlVoicePanelText('save') }}
          </button>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="saving || apiTesting" @click="testOpenAiTts">
            {{ apiTesting ? controlVoicePanelText('testing') : controlVoicePanelText('testApi') }}
          </button>
        </div>
      </form>

      <p v-if="apiTestError" class="voice-error" role="alert">{{ apiTestError }}</p>
      <div v-if="apiTestAudio" class="voice-preview-player">
        <p class="voice-feedback" role="status">{{ controlVoicePanelText('testReady', { kb: apiTestAudio.kb }) }}</p>
        <StudioMediaPlayer kind="audio" :src="apiTestAudio.url" :label="controlVoicePanelText('testPlayer')" />
      </div>
    </section>

    <section v-else-if="shownSection === 'local'" class="panel-card voice-detail-card" :aria-label="controlVoicePanelText('localSettings')">
      <div class="voice-card-head">
        <h3 class="panel-heading">{{ controlVoicePanelText('localVoices') }}</h3>
        <button v-if="currentEngine !== localEngine && localEngine !== IRODORI_ENGINE" class="btn btn-quiet btn-sm" type="button" :disabled="voiceSetupLocked || saving || packBusy || !!removingProfileId" @click="applyEngine(localEngine)">{{ controlVoicePanelText('switchDirect', { localEngineLabel }) }}
        </button>
      </div>

      <div class="voice-form-grid">
        <fieldset class="voice-field voice-fieldset voice-field-span" :disabled="voiceSetupLocked || packBusy || saving">
          <legend class="voice-legend">{{ controlVoicePanelText('localEngine') }}</legend>
          <div class="studio-segments studio-segments--compact voice-engine-segments" role="radiogroup" :aria-label="controlVoicePanelText('localType')">
            <AnimatedSelection target="[aria-checked='true']" />
            <button
              v-for="opt in localEngineOptions"
              :key="opt.value"
              type="button"
              role="radio"
              :tabindex="localEngine === opt.value ? 0 : -1"
              :aria-checked="localEngine === opt.value"
              @click="localEngine = opt.value"
            >{{ opt.label }}</button>
          </div>
        </fieldset>

        <IrodoriVoiceCard
          v-if="localEngine === IRODORI_ENGINE && setupStatus && irodoriSupported"
          :key="setupStatus.workspacePath"
          ref="irodoriCard"
          class="voice-field-span"
          :status="setupStatus"
          :blocked="setupLoading || saving || packBusy || !!removingProfileId"
          :active="!engineUnconfirmed && currentEngine === IRODORI_ENGINE"
          :reload-status="reloadIrodoriStatus"
          @activate="applyEngine(IRODORI_ENGINE)"
          @change="syncAfterVoiceMutation"
        />
        <p v-else-if="localEngine === IRODORI_ENGINE" class="voice-field-span" role="status">{{ controlVoicePanelText('irodoriUnknown') }}</p>

        <template v-else>
        <VoiceAutoSetupCard
          ref="autoSetupCard"
          v-if="setupStatus && (localEngine === 'voxcpm2' || localEngine === 'gpt-sovits-native')"
          :key="setupStatus.workspacePath"
          class="voice-field-span"
          :engine="localEngine"
          :workspace="setupStatus.workspacePath"
          :blocked="setupLoading || saving || packBusy || !!removingProfileId || !!repairPanel?.locked"
          @refresh="!setupLoading && refreshSetup()"
          @started="notice = ''; localError = ''"
          @prepared="refreshSetup"
        />

        <VoiceRunnerRepair
          ref="repairPanel"
          v-if="!autoSetupCard?.locked && setupStatus && ((localEngine === 'voxcpm2' && (!setupStatus.checks.voxcpmNativeBin || setupStatus.checks.sharedCudaRuntime === false)) || (localEngine === 'gpt-sovits-native' && setupStatus.checks.gsvOrtRuntime === false))"
          class="voice-field-span"
          :engine="localEngine === 'gpt-sovits-native' ? 'gpt-sovits-native' : 'voxcpm2'"
          :status="setupStatus"
          :blocked="setupLoading || saving || packBusy || !!removingProfileId"
          @refresh="!setupLoading && refreshSetup()"
          @started="notice = ''; localError = ''"
          @installed="verifyRunner"
        />
        </template>
      </div>

      <template v-if="localEngine !== IRODORI_ENGINE">
      <details class="voice-diagnostics" :open="Boolean(packPreview) || readyProfileCount === 0">
        <StudioDisclosureSummary>
          <span>{{ controlVoicePanelText('import') }}</span>
        </StudioDisclosureSummary>
        <div class="voice-diag-body" data-disclosure-content>
          <div class="voice-form-grid">
            <div class="voice-field">
              <label :for="ids.targetChar">{{ controlVoicePanelText('owner') }}</label>
              <StudioSelect
                :id="ids.targetChar"
                v-model="packTargetChar"
                :label="controlVoicePanelText('folderOwner')"
                :groups="packTargetGroups"
                :disabled="voiceSetupLocked || packBusy || saving"
                searchable
                :search-placeholder="controlVoicePanelText('search')"
                :empty-text="controlVoicePanelText('noMatches')"
              />
            </div>

            <div class="voice-field">
              <label :for="ids.packPath">{{ controlVoicePanelText('packFolder', { value: localEngine === 'voxcpm2' ? controlVoicePanelText('loraReference') : controlVoicePanelText('weightsReference') }) }}</label>
              <div class="voice-key-row">
                <input :id="ids.packPath" v-model.trim="packFolderPath" :disabled="voiceSetupLocked || packBusy || saving" class="input input-mono" type="text" :placeholder="controlVoicePanelText('chooseFolder')" spellcheck="false" />
                <button v-if="desktop" class="btn btn-ghost btn-sm" type="button" :disabled="voiceSetupLocked || packBusy || saving" @click="pickPackFolder">
                  <ArchiveIcon name="folder" />{{ controlVoicePanelText('choose') }}</button>
              </div>
            </div>
          </div>

          <div class="voice-action-row">
            <button class="btn btn-primary btn-sm" type="button" :disabled="voiceSetupLocked || packBusy || saving || !!removingProfileId" @click="scanOrApplyPack(true)">
              {{ packBusy || saving ? controlVoicePanelText('processing') : controlVoicePanelText('import') }}
            </button>
            <button class="btn btn-ghost btn-sm" type="button" :disabled="voiceSetupLocked || packBusy || saving || !!removingProfileId" @click="scanOrApplyPack(false)">
              {{ packBusy ? controlVoicePanelText('scanning') : controlVoicePanelText('previewFiles') }}
            </button>
          </div>

          <div v-if="packPreview" class="voice-pack-preview" role="status">
            <strong>{{ controlVoicePanelText('detected', { length: packPreview.detectedFiles.length }) }}</strong>
            <ul>
              <li v-for="file in packPreview.detectedFiles" :key="file"><code>{{ file }}</code></li>
            </ul>
            <p v-for="warn in packPreview.warnings" :key="warn" class="voice-warn">{{ warn }}</p>
            <div v-for="prompt in packPrompts" :key="prompt.id" class="voice-field voice-prompt-override">
              <label :for="`${ids.packPrompt}-${prompt.id}`">{{ controlVoicePanelText('referenceLine') }}<code>{{ prompt.id }}</code>{{ controlVoicePanelText('missingLine') }}</label>
              <input :id="`${ids.packPrompt}-${prompt.id}`" v-model.trim="prompt.text" :disabled="voiceSetupLocked || packBusy || saving"
                class="input" type="text" :placeholder="controlVoicePanelText('enterTranscript')" spellcheck="false" />
            </div>
          </div>
        </div>
      </details>

      <div v-if="missingAppFiles.length" class="voice-env-guide" role="status">
        <div class="voice-env-guide-copy">
          <strong>{{ controlVoicePanelText('missingBundled') }}</strong>
          <p>{{ controlVoicePanelText('redeploy') }}</p>
          <ul class="voice-env-missing-list">
            <li v-for="file in missingAppFiles" :key="file"><code>{{ file }}</code></li>
          </ul>
        </div>
      </div>

      <div v-if="missingRuntimeItems.length" class="voice-env-guide" role="status">
        <div class="voice-env-guide-copy">
          <strong>{{ controlVoicePanelText('runtimeMissing', { localEngineLabel }) }}</strong>
          <p v-if="localEngine === 'voxcpm2'">{{ controlVoicePanelText('voxRepair') }}</p>
          <p v-else>{{ controlVoicePanelText('checkComponents') }}</p>
          <ul class="voice-env-missing-list">
            <li v-for="item in missingRuntimeItems" :key="item"><code>{{ item }}</code></li>
          </ul>
          <code v-if="setupStatus?.workspacePath" class="voice-env-path">{{ setupStatus.workspacePath }}</code>
        </div>
      </div>

      <details class="voice-diagnostics">
        <StudioDisclosureSummary>
          <span>{{ controlVoicePanelText('voiceStatus') }}</span>
          <span class="voice-summary-meta">{{ controlVoicePanelText('readyCount', { readyProfileCount, length: profileEntries.length }) }}</span>
        </StudioDisclosureSummary>
        <div class="voice-diag-body" data-disclosure-content>
          <ul v-if="profileEntries.length" class="voice-check-list">
            <li v-for="entry in profileEntries" :key="entry.id" class="voice-profile-row">
              <div class="voice-profile-main">
                <ArchiveIcon :name="entry.ready ? 'success' : entry.configured ? 'warning' : 'info'" />
                <span>
                  <strong>{{ entry.displayName }}</strong>
                  <code class="voice-profile-id">{{ entry.id }}</code>
                  <small v-if="entry.missing" class="voice-profile-missing">{{ controlVoicePanelText('missingItem', { missing: entry.missing }) }}</small>
                  <span v-if="entry.catalogId" class="voice-profile-meta"> · {{ entry.catalogId }}</span>
                </span>
              </div>
              <div class="voice-profile-end">
                <span class="voice-status-tag" :data-ok="entry.ready">{{ entry.ready ? controlVoicePanelText('ready') : entry.configured ? controlVoicePanelText('missingFiles') : controlVoicePanelText('notConfigured') }}</span>
                <button
                  v-if="!entry.builtin"
                  class="btn btn-quiet btn-sm"
                  type="button"
                  :disabled="voiceSetupLocked || !!removingProfileId || saving || packBusy"
                  @click="removeVoiceProfile(entry.id)"
                >{{ removingProfileId === entry.id ? controlVoicePanelText('removing') : controlVoicePanelText('remove') }}</button>
              </div>
            </li>
          </ul>
          <div v-if="envChecks.length" class="voice-env-grid">
            <div v-for="item in envChecks" :key="item.label" class="voice-env-item">
              <span class="voice-env-name">{{ item.label }}</span>
              <span class="voice-status-tag" :data-ok="item.ok">{{ item.ok ? controlVoicePanelText('ready') : item.optional ? controlVoicePanelText('optional') : controlVoicePanelText('missing') }}</span>
            </div>
          </div>
        </div>
      </details>
      </template>
    </section>
  </div>
</template>

<script setup lang="ts">
import { controlVoicePanelText } from '@/i18n/controlVoicePanel'

import { computed, defineAsyncComponent, onDeactivated, ref, useId, watch } from 'vue'
import { useRoute } from 'vue-router'
import { IRODORI_ENGINE, readIrodoriVoiceSetup } from '@/application/voice/enginePolicy'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import ArchiveIcon, { type ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioMediaPlayer from '@/components/ui/StudioMediaPlayer.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import type { InferenceSetupOperation } from '@/api/inferenceSetupApi'
import { useVoiceConfigPanel } from '@/composables/useVoiceConfigPanel'

const VoiceAutoSetupCard = defineAsyncComponent(() => import('./VoiceAutoSetupCard.vue'))
const VoiceRunnerRepair = defineAsyncComponent(() => import('./VoiceRunnerRepair.vue'))
const IrodoriVoiceCard = defineAsyncComponent(() => import('./IrodoriVoiceCard.vue'))

const props = defineProps<{
  defaultTargetChar?: string
}>()
const emit = defineEmits<{
  changed: []
}>()

const {
  setupStatus, setupLoading, setupError, notice, localError, saving,
  currentEngine, currentEngineLabel, engineUnconfirmed, activeModeGroup, localEngine, speechSupported, systemPreviewBusy,
  apiBaseUrl, apiKey, showApiKey, clearApiKey, apiModel, apiVoiceNene, apiVoiceNatsume, apiDefaultVoice,
  apiFormat, hasSavedApiKey, apiTesting, apiTestAudio, apiTestError, clearPreviews, desktop,
  packFolderPath, packTargetChar, packTargetGroups, packPrompts, packBusy, packPreview,
  profileEntries, removingProfileId,
  refreshSetup, reloadIrodoriStatus, syncAfterVoiceMutation, applyEngine, previewSystemCharacter, applyApiPreset, saveOpenAiTts, testOpenAiTts,
  pickPackFolder, scanOrApplyPack, removeVoiceProfile,
} = useVoiceConfigPanel({
  defaultTargetChar: props.defaultTargetChar,
  onChanged: () => emit('changed'),
})

const autoSetupCard = ref<InstanceType<typeof VoiceAutoSetupCard> | null>(null)
const repairPanel = ref<InstanceType<typeof VoiceRunnerRepair> | null>(null)
const irodoriCard = ref<InstanceType<typeof IrodoriVoiceCard> | null>(null)
const irodoriSupported = computed(() => isLocalStudioHost() && !!readIrodoriVoiceSetup(setupStatus.value?.irodori))
const voiceSetupLocked = computed(() => !!autoSetupCard.value?.locked || !!repairPanel.value?.locked || !!irodoriCard.value?.locked)
const refreshBlocked = computed(() => setupLoading.value || saving.value || !!repairPanel.value?.retryBlocked || !!autoSetupCard.value?.retryBlocked)
async function verifyRunner(receipt: InferenceSetupOperation) {
  await refreshSetup(receipt)
  if (!setupError.value) void autoSetupCard.value?.recheck()
}
function refreshVoice() {
  if (refreshBlocked.value) return
  void refreshSetup()
  void autoSetupCard.value?.recheck()
}

type VoiceModeId = 'system' | 'openai-tts' | 'local' | 'off'
const voiceModes = computed<readonly { id: VoiceModeId; icon: ArchiveIconName; title: string; tag: string; meta: string }[]>(() => [
  { id: 'system', icon: 'sound', title: controlVoicePanelText('system'), tag: controlVoicePanelText('default'), meta: controlVoicePanelText('localNoVram') },
  { id: 'openai-tts', icon: 'spark', title: controlVoicePanelText('cloud'), tag: controlVoicePanelText('compatible'), meta: controlVoicePanelText('cloudNoVram') },
  { id: 'local', icon: 'folder', title: controlVoicePanelText('localPack'), tag: controlVoicePanelText('dedicated'), meta: 'Irodori · GPT-SoVITS · VoxCPM2' },
  { id: 'off', icon: 'mute', title: controlVoicePanelText('disableVoice'), tag: controlVoicePanelText('textOnly'), meta: controlVoicePanelText('textReplies') },
])

const audioFormatOptions = [
  { value: 'mp3', label: 'MP3' },
  { value: 'wav', label: 'WAV' },
  { value: 'opus', label: 'Opus' },
  { value: 'aac', label: 'AAC' },
] as const

const localEngineOptions = computed<readonly { value: typeof localEngine.value; label: string }[]>(() => [
  { value: 'gpt-sovits-native', label: controlVoicePanelText('gsvLocal') },
  { value: 'gpt-sovits', label: controlVoicePanelText('gsvExternal') },
  { value: 'voxcpm2', label: 'VoxCPM2' },
  ...(irodoriSupported.value || currentEngine.value === IRODORI_ENGINE ? [{ value: IRODORI_ENGINE, label: controlVoicePanelText('irodoriJapanese') }] as const : []),
])

const localEngineLabel = computed(() =>
  localEngineOptions.value.find(opt => opt.value === localEngine.value)?.label ?? localEngine.value,
)

const selectedView = ref<VoiceModeId>(activeModeGroup.value)
watch(activeModeGroup, value => { selectedView.value = value }, { immediate: true })
const shownSection = computed(() => selectedView.value)
// Control sections use v-show: leaving the panel does not unmount its player.
const route = useRoute()
watch([shownSection, () => props.defaultTargetChar, () => route.fullPath], clearPreviews, { flush: 'sync' })
onDeactivated(clearPreviews)

async function selectVoiceMode(id: VoiceModeId) {
  if (voiceSetupLocked.value) return
  selectedView.value = id
  if (id === 'system' || id === 'off') {
    await applyEngine(id)
    selectedView.value = activeModeGroup.value
  }
}

const readyProfileCount = computed(() => profileEntries.value.filter(entry => entry.ready).length)
const missingAppFiles = computed(() => {
  const checks = setupStatus.value?.checks
  if (!checks) return []
  const missing: string[] = []
  if (localEngine.value === 'gpt-sovits-native' && !checks.gsvNativeReady && !checks.gsvNativeBin && checks.nativeScript === false) {
    missing.push('huiyu-gsv.exe')
  }
  return missing
})
const missingRuntimeItems = computed(() => {
  const checks = setupStatus.value?.checks
  if (!checks) return []
  const missing: string[] = []
  if (localEngine.value === 'voxcpm2') {
    if (checks.voxcpmMissingModelFiles) return checks.voxcpmMissingModelFiles.map(file => 'Voice/models/pretrained/VoxCPM2/' + file)
    if (checks.voxcpmBaseModel === false) missing.push('Voice/models/pretrained/VoxCPM2/model.safetensors')
    if (checks.voxcpmAudioVaeSafetensors === false) missing.push('Voice/models/pretrained/VoxCPM2/audiovae.safetensors')
  } else if (localEngine.value === 'gpt-sovits-native' && !checks.gsvNativeReady) {
    if (!checks.gsvNativeBin) missing.push('Tools/voice/native/huiyu-gsv.exe')
    if (!checks.gsvOrtRuntime) missing.push('inference/models/_runners/onnxruntime/onnxruntime.dll')
    if (!checks.gsvBaseModels) missing.push('Voice/models/pretrained/gsv-native/base.manifest.json')
  }
  return missing
})
const envChecks = computed(() => {
  const checks = setupStatus.value?.checks
  if (!checks) return []
  if (localEngine.value === 'voxcpm2') return [
    { label: controlVoicePanelText('voxRunner'), ok: checks.voxcpmNativeBin, optional: false },
    { label: controlVoicePanelText('sharedCuda'), ok: checks.sharedCudaRuntime, optional: true },
    { label: checks.voxcpmNativeQuantModel ? controlVoicePanelText('voxBaseQ4') : controlVoicePanelText('voxBase'), ok: checks.voxcpmBaseModel, optional: false },
    { label: controlVoicePanelText('audioVae'), ok: checks.voxcpmAudioVaeSafetensors, optional: false },
    ...(checks.voxcpmMissingModelFiles ? [{ label: controlVoicePanelText('tokenizer'), ok: !checks.voxcpmMissingModelFiles.some(file => file === 'config.json' || file === 'tokenizer.json'), optional: false }] : []),
  ]
  if (localEngine.value === 'gpt-sovits') return [{ label: controlVoicePanelText('scripts'), ok: checks.voiceScript, optional: true }]
  return [
    { label: controlVoicePanelText('gsvRunner'), ok: checks.gsvNativeBin, optional: false },
    { label: controlVoicePanelText('ort'), ok: checks.gsvOrtRuntime, optional: false },
    { label: controlVoicePanelText('acoustic'), ok: checks.gsvBaseModels, optional: false },
  ]
})

const ids = {
  baseUrl: useId(),
  model: useId(),
  apiKey: useId(),
  voiceNene: useId(),
  voiceNatsume: useId(),
  defaultVoice: useId(),
  targetChar: useId(),
  packPath: useId(),
  packPrompt: useId(),
}
</script>

<style scoped>
.voice-panel { container-type: inline-size; }
.voice-primary-card { display: grid; gap: var(--s-4); }
.voice-summary-head, .voice-card-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-3); }
.voice-summary-title { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
.voice-summary-title .panel-heading, .voice-card-head .panel-heading { margin: 0; }
.voice-active-chip {
  display: inline-flex; align-items: center; gap: var(--s-1);
  padding: 2px var(--s-2); border-radius: var(--r-pill);
  border: 1px solid var(--border-strong); background: var(--bg-elevated);
  color: var(--text-primary); font-size: var(--fs-label-xs); font-weight: 500;
}
.voice-active-chip .archive-icon { width: 14px; height: 14px; }
.voice-feedback { margin: 0; color: var(--success-text); font-size: var(--fs-label-sm); }
.voice-error { margin: 0; color: var(--danger-text); font-size: var(--fs-label-sm); }
.voice-warn { margin: 0; color: var(--warning-text); font-size: var(--fs-label-sm); }
.voice-mode-fieldset, .voice-fieldset { margin: 0; padding: 0; border: 0; min-inline-size: 0; }
.voice-mode-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--s-2); }
.voice-mode-card {
  display: grid; gap: var(--s-1); padding: var(--s-3);
  border: 1px solid var(--border-soft); border-radius: var(--r-md);
  background: var(--bg-base); cursor: pointer; min-inline-size: 0;
}
.voice-mode-card:has(> input:checked) {
  border-color: var(--border-strong);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-sm);
}
.voice-mode-card:has(> input:focus-visible) { box-shadow: var(--focus-shadow); }
.voice-mode-card:has(> input:disabled) { color: var(--text-disabled); cursor: not-allowed; }
.voice-mode-title { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-1); font-size: var(--fs-label-sm); color: var(--text-primary); }
.voice-mode-title .archive-icon { width: 16px; height: 16px; color: var(--accent); flex-shrink: 0; }
.voice-mode-meta { color: var(--text-secondary); font-size: var(--fs-label-xs); line-height: var(--lh-tight); }
.voice-badge {
  display: inline-flex; align-items: center; gap: var(--s-1);
  margin-inline-start: auto; padding: 1px var(--s-2);
  border-radius: var(--r-pill); border: 1px solid var(--border-soft);
  background: var(--bg-surface); color: var(--text-secondary); font-size: var(--fs-label-xs);
}
.voice-badge[data-live='true'] { color: var(--success-text); border-color: color-mix(in srgb, var(--success) 38%, transparent); background: color-mix(in srgb, var(--success) 12%, var(--bg-surface)); font-weight: 600; }
.voice-badge[data-live='true']::before { content: ""; inline-size: 6px; block-size: 6px; border-radius: var(--r-pill); background: currentColor; flex: none; }
.voice-inline-strip {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-3);
  padding-top: var(--s-3); border-top: 1px solid var(--border-soft);
}
.voice-muted-inline { color: var(--text-secondary); font-size: var(--fs-label-sm); }
.voice-warn-inline { color: var(--danger-text); font-size: var(--fs-label-sm); }
.voice-detail-card { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--s-4); }
.voice-presets { display: flex; flex-wrap: wrap; gap: var(--s-1); }
.voice-form { display: grid; gap: var(--s-4); }
.voice-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-4); }
.voice-field { display: grid; gap: var(--s-2); min-inline-size: 0; align-content: start; }
.voice-field-span { grid-column: 1 / -1; }
.voice-field label, .voice-legend { padding: 0; font-size: var(--fs-label-xs); font-weight: 600; color: var(--text-secondary); }
.voice-panel .voice-format-segments.studio-segments[role] { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); }
.voice-panel .voice-engine-segments.studio-segments[role] { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
.voice-key-row { display: flex; gap: var(--s-2); align-items: center; }
.voice-key-row .input { flex: 1; min-inline-size: 0; }
.voice-inline-check { display: inline-flex; align-items: center; gap: var(--s-2); color: var(--text-secondary); font-size: var(--fs-label-xs); }
.voice-action-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
.voice-preview-player { display: grid; gap: var(--s-2); padding: var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-md); background: var(--bg-base); }
.voice-preview-player audio { width: 100%; }
.voice-pack-preview { padding: var(--s-3); border-radius: var(--r-md); background: var(--bg-base); border: 1px solid var(--border-soft); font-size: var(--fs-label-sm); }
.voice-pack-preview ul, .voice-check-list { margin: var(--s-2) 0 0; padding: 0; list-style: none; display: grid; gap: var(--s-2); }
.voice-check-list li { display: flex; align-items: center; gap: var(--s-2); color: var(--text-secondary); font-size: var(--fs-label-sm); }
.voice-check-list .archive-icon { width: 16px; height: 16px; flex-shrink: 0; }
.voice-diagnostics { border-top: 1px solid var(--border-soft); padding-top: var(--s-2); }
.voice-summary-meta {
  margin-inline-start: auto;
  font-size: var(--fs-label-xs); font-weight: 400; color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.voice-summary-meta + :deep(.studio-disclosure-chevron) { margin-inline-start: 0; }
.voice-diag-body { display: grid; gap: var(--s-3); padding-top: var(--s-3); }
.voice-prompt-override { margin-top: var(--s-3); }
.voice-profile-row { justify-content: space-between; gap: var(--s-3); }
.voice-profile-main { display: flex; align-items: center; gap: var(--s-2); min-inline-size: 0; }
.voice-profile-end { display: flex; align-items: center; gap: var(--s-2); flex-shrink: 0; }
.voice-profile-id { margin-left: var(--s-1); padding: 1px var(--s-2); border-radius: var(--r-sm); background: var(--bg-elevated); font-size: var(--fs-label-xs); }
.voice-profile-missing { display: block; color: var(--danger-text); overflow-wrap: anywhere; }
.voice-profile-meta { color: var(--text-tertiary); font-size: var(--fs-label-xs); }
.voice-env-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-2); }
.voice-env-item {
  display: flex; align-items: center; justify-content: space-between; gap: var(--s-2);
  padding: var(--s-2) var(--s-3); border-radius: var(--r-sm);
  border: 1px solid var(--border-soft); background: var(--bg-elevated);
  font-size: var(--fs-label-xs); min-inline-size: 0;
}
.voice-env-name { color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.voice-status-tag { display: inline-flex; align-items: center; gap: var(--s-1); font-size: var(--fs-label-xs); color: var(--text-secondary); flex-shrink: 0; }
.voice-status-tag::before { content: ""; inline-size: 6px; block-size: 6px; border-radius: var(--r-pill); border: 1.5px solid currentColor; flex: none; }
.voice-status-tag[data-ok='true'] { color: var(--success-text); font-weight: 600; }
.voice-status-tag[data-ok='true']::before { border: 0; background: currentColor; }
.voice-env-guide {
  display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: var(--s-3);
  padding: var(--s-3) var(--s-4); border-radius: var(--r-md);
  border: 1px solid var(--border-strong); background: var(--bg-base);
}
.voice-env-guide-copy { display: grid; gap: var(--s-1); min-inline-size: 0; flex: 1; }
.voice-env-guide-copy strong { font-size: var(--fs-label-sm); color: var(--text-primary); }
.voice-env-guide-copy p { margin: 0; font-size: var(--fs-label-xs); color: var(--text-secondary); line-height: 1.6; }
.voice-env-path {
  display: inline-block; max-width: 100%; overflow-x: auto;
  padding: 2px var(--s-2); border-radius: var(--r-sm);
  background: var(--bg-elevated); font-size: var(--fs-label-xs);
}
.voice-env-missing-list code, .voice-pack-preview code, .voice-profile-main { overflow-wrap: anywhere; }
.voice-env-missing-list {
  margin: var(--s-1) 0; padding-left: var(--s-4);
  display: grid; gap: 2px; font-size: var(--fs-label-xs); color: var(--text-secondary);
}
@media (hover: hover) and (pointer: fine) {
  .voice-mode-card:hover:not(:has(> input:disabled)) { border-color: var(--border-strong); }
}
@container (max-width: 720px) {
  .voice-mode-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container (max-width: 560px) {
  .voice-form-grid, .voice-env-grid,
  .voice-panel .voice-engine-segments.studio-segments[role] { grid-template-columns: minmax(0, 1fr); }
  .voice-mode-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
