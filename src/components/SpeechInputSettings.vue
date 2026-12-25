<template>
  <form class="speech-settings" :aria-labelledby="titleId" @submit.prevent="save">
    <header class="speech-settings-head">
      <h3 :id="titleId">{{ tSpeechInputSettings('title') }}</h3>
      <button class="btn btn-quiet btn-icon" type="button" :aria-label="tSpeechInputSettings('closeAria')" @click="close"><ArchiveIcon name="close" /></button>
    </header>
    <div ref="settingsBody" class="speech-settings-body" role="region" :aria-label="tSpeechInputSettings('regionAria')" tabindex="-1">
      <template v-if="loadError">
        <p class="speech-test-status" data-state="fail" role="status" :aria-label="tSpeechInputSettings('loadStatusAria')">
          {{ tSpeechInputSettings('loadError') }}
        </p>
      </template>
      <template v-else>
        <ToggleSwitch v-model="draft.enabled" class="speech-toggle-row" :label="tSpeechInputSettings('enableLabel')">
          <span class="speech-toggle-copy">
            <strong>{{ tSpeechInputSettings('enableLabel') }}</strong>
          </span>
        </ToggleSwitch>

        <div class="speech-settings-grid">
          <label class="speech-field">
            <span>{{ tSpeechInputSettings('endpointLabel') }}</span>
            <input v-model.trim="draft.endpoint" class="input" type="url" maxlength="500" :required="draft.enabled"
              placeholder="http://127.0.0.1:8000/v1" autocomplete="url" />
          </label>
          <label class="speech-field">
            <span>{{ tSpeechInputSettings('modelLabel') }}</span>
            <input v-model.trim="draft.model" class="input" maxlength="200" :aria-label="tSpeechInputSettings('modelAria')"
              placeholder="whisper-1" autocomplete="off" />
          </label>
          <div class="speech-field">
            <span class="speech-field-head">
              <label :for="titleId + '-key'">{{ tSpeechInputSettings('apiKeyLabel') }}</label>
              <span class="speech-lock-hint"><ArchiveIcon name="lock" aria-hidden="true" /></span>
            </span>
            <div class="speech-key-field">
              <input :id="titleId + '-key'" v-model.trim="draft.apiKey" class="input" :type="showApiKey ? 'text' : 'password'"
                maxlength="1000" placeholder="sk-…" autocomplete="off" spellcheck="false" />
              <button class="btn btn-quiet btn-sm" type="button" :aria-label="showApiKey ? tSpeechInputSettings('hideKeyAria') : tSpeechInputSettings('showKeyAria')" :aria-pressed="showApiKey" @click="showApiKey = !showApiKey">{{ showApiKey ? tSpeechInputSettings('hide') : tSpeechInputSettings('show') }}</button>
            </div>
          </div>
          <label class="speech-field">
            <span>{{ tSpeechInputSettings('languageLabel') }}</span>
            <input v-model.trim="draft.language" class="input" maxlength="20" :aria-label="tSpeechInputSettings('languageAria')"
              :placeholder="tSpeechInputSettings('languagePlaceholder')" autocomplete="off" />
          </label>
        </div>

        <div class="speech-options">
          <ToggleSwitch v-model="draft.autoSend" class="speech-toggle-row" :label="tSpeechInputSettings('autoSendLabel')">
            <span class="speech-toggle-copy">
              <strong>{{ tSpeechInputSettings('autoSendLabel') }}</strong>
            </span>
          </ToggleSwitch>

          <ToggleSwitch v-model="draft.wakeEnabled" class="speech-toggle-row" :label="tSpeechInputSettings('wakeEnabledLabel')">
            <span class="speech-toggle-copy">
              <strong>{{ tSpeechInputSettings('wakeEnabledLabel') }}</strong>
              <small v-if="draft.wakeEnabled">{{ tSpeechInputSettings('wakeEnabledHint') }}</small>
            </span>
          </ToggleSwitch>

          <div v-if="draft.wakeEnabled" v-content-motion="draft.wakeEnabled" class="speech-settings-grid">
            <label class="speech-field">
              <span>{{ tSpeechInputSettings('wakeWordsLabel') }}</span>
              <input v-model="wakeWordsInput" class="input" maxlength="200" :aria-label="tSpeechInputSettings('wakeWordsLabel')"
                :placeholder="tSpeechInputSettings('wakeWordsPlaceholder')" autocomplete="off" @blur="commitWakeWords" />
            </label>
            <label class="speech-field">
              <span>{{ tSpeechInputSettings('endWordsLabel') }}</span>
              <input v-model="endWordsInput" class="input" maxlength="200" :aria-label="tSpeechInputSettings('endWordsLabel')"
                :placeholder="tSpeechInputSettings('endWordsPlaceholder')" autocomplete="off" @blur="commitEndWords" />
            </label>
          </div>
        </div>
        <div v-if="saving || saveMessage || testMessage" class="speech-http-hint">
          <p v-if="saving || saveMessage" class="speech-test-status" :data-state="saving ? 'idle' : 'fail'"
            role="status" :aria-label="tSpeechInputSettings('saveStatusAria')">{{ saving ? tSpeechInputSettings('savingConfig') : saveMessage }}</p>
          <p v-if="testMessage" class="speech-test-status" :data-state="testState" role="status" :aria-label="tSpeechInputSettings('testStatusAria')">{{ testMessage }}</p>
        </div>
      </template>
    </div>
    <footer class="speech-settings-actions">
      <button class="btn btn-quiet" type="button" @click="close">{{ tSpeechInputSettings('cancel') }}</button>
      <button v-if="loadError" class="btn btn-primary" type="button" @click="retryLoad">{{ tSpeechInputSettings('retryLoad') }}</button>
      <template v-else>
        <button class="btn btn-ghost" type="button" :disabled="!canTest" :aria-disabled="testing || saving || undefined" :aria-busy="testing" @click="testConnection">{{ testing ? tSpeechInputSettings('testingBtn') : tSpeechInputSettings('testBtn') }}</button>
        <button class="btn btn-primary" type="submit" :aria-disabled="saving || undefined" :aria-busy="saving">{{ saving ? tSpeechInputSettings('savingBtn') : tSpeechInputSettings('saveBtn') }}</button>
      </template>
    </footer>
  </form>
</template>

<script setup lang="ts">
import { computed, ref, useId, watch, onUnmounted } from 'vue'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { flushProfileWrites } from '@/platform/web/profileStorage'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useSpeechInputConfig } from '@/composables/useSpeechInputConfig'
import {
  isSpeechInputReady,
  normalizeSpeechInputConfig,
  speechInputEndpointError,
  loadSpeechInputConfig,
  saveSpeechInputConfig,
  type SpeechInputConfig,
} from '@/utils/speechInputConfig'
import { probeSpeechService } from '@/api/speechInputApi'
import { tSpeechInputSettings } from '@/i18n/speechInputSettings'

const emit = defineEmits<{ save: [config: SpeechInputConfig]; close: [] }>()
const titleId = useId()
const settingsBody = ref<HTMLElement | null>(null)
let disposed = false
onUnmounted(registerMaintenanceParticipant(() => { throw new Error('OPEN_SPEECH_SETTINGS') }))
onUnmounted(() => { disposed = true; invalidateProbe() })

const { config: draft, loadError, reload } = useSpeechInputConfig(false)
const showApiKey = ref(false)
const saving = ref(false)
const saveMessage = ref('')
const testState = ref<'idle' | 'testing' | 'ok' | 'unknown' | 'fail'>('idle')
const testMessage = ref('')
const testing = computed(() => testState.value === 'testing')
let probeGeneration = 0
let probeController: AbortController | null = null
let probeTimer: ReturnType<typeof setTimeout> | undefined

const wakeWordsInput = ref(draft.value.wakeWords.join('，'))
const endWordsInput = ref(draft.value.endWords.join('，'))
watch([draft, wakeWordsInput, endWordsInput], invalidateProbe, { deep: true, flush: 'sync' })

function retryLoad(event: MouseEvent): void {
  if (disposed) return
  if (event.currentTarget === document.activeElement) settingsBody.value?.focus({ preventScroll: true })
  reload()
  wakeWordsInput.value = draft.value.wakeWords.join('，')
  endWordsInput.value = draft.value.endWords.join('，')
}

function splitWords(text: string): string[] {
  return text.split(/[,，、]/).map(word => word.trim()).filter(word => word.length > 0)
}

function commitWakeWords(): void {
  draft.value.wakeWords = splitWords(wakeWordsInput.value)
  wakeWordsInput.value = draft.value.wakeWords.join('，')
}

function commitEndWords(): void {
  draft.value.endWords = splitWords(endWordsInput.value)
  if (draft.value.endWords.length === 0) draft.value.endWords = normalizeSpeechInputConfig({}).endWords
  endWordsInput.value = draft.value.endWords.join('，')
}

const canTest = computed(() => isSpeechInputReady({ ...draft.value, enabled: true }))

function invalidateProbe(): void {
  probeGeneration += 1
  probeController?.abort()
  probeController = null
  clearTimeout(probeTimer)
  probeTimer = undefined
  testState.value = 'idle'
  testMessage.value = ''
}

function close(): void {
  disposed = true
  invalidateProbe()
  emit('close')
}

async function testConnection(): Promise<void> {
  if (loadError.value || !canTest.value || testing.value || saving.value || disposed) return
  const generation = ++probeGeneration
  const controller = new AbortController()
  probeController = controller
  testState.value = 'testing'
  testMessage.value = tSpeechInputSettings('testingMsg')
  probeTimer = setTimeout(() => {
    if (generation !== probeGeneration) return
    invalidateProbe()
    testState.value = 'fail'
    testMessage.value = tSpeechInputSettings('testTimeout')
  }, 10_000)
  try {
    const result = await probeSpeechService(draft.value, controller.signal)
    if (generation !== probeGeneration || disposed) return
    testState.value = result.state
    testMessage.value = result.message
  } catch (error) {
    if (generation !== probeGeneration || disposed) return
    testState.value = 'fail'
    testMessage.value = error instanceof Error ? error.message : tSpeechInputSettings('testFailed')
  } finally {
    controller.abort()
    if (generation === probeGeneration) {
      clearTimeout(probeTimer)
      probeTimer = undefined
      probeController = null
    }
  }
}

async function save(): Promise<void> {
  if (loadError.value || saving.value || disposed) return
  if (draft.value.enabled && speechInputEndpointError(draft.value.endpoint)) {
    saveMessage.value = speechInputEndpointError(draft.value.endpoint)
    return
  }
  invalidateProbe()
  saveMessage.value = ''
  saving.value = true
  commitWakeWords()
  commitEndWords()
  const submitted = JSON.stringify([draft.value, wakeWordsInput.value, endWordsInput.value])
  let acknowledged = false
  try {
    saveSpeechInputConfig(draft.value)
    await flushProfileWrites()
    acknowledged = true
    if (disposed) return
    if (JSON.stringify([draft.value, wakeWordsInput.value, endWordsInput.value]) !== submitted) {
      saveMessage.value = tSpeechInputSettings('saveChangedMeanwhile')
      return
    }
    // 权威端可能合并其他窗口的字段；读取结果也须成功，才能让父页面应用。
    emit('save', loadSpeechInputConfig())
  } catch {
    if (!disposed) {
      saveMessage.value = acknowledged
        ? tSpeechInputSettings('saveReadbackFailed')
        : tSpeechInputSettings('saveUnconfirmed')
    }
  } finally { saving.value = false }
}
</script>

<style scoped>
.speech-settings { display:grid; grid-template-rows:auto minmax(0,1fr) auto; width:100%; max-width:520px; min-width:0; min-height:0; max-height:var(--speech-settings-max-height,none); overflow:hidden; border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-surface); color:var(--text-primary); }
.speech-settings-head { display:flex; align-items:center; justify-content:space-between; gap:var(--s-3); padding:var(--s-3) var(--s-4); border-bottom:1px solid var(--border-soft); }
.speech-settings-head h3 { margin:0; font:600 var(--fs-title-sm)/var(--lh-tight) var(--font-sans); }
.speech-settings-head > button { flex:none; }
.speech-settings-body { display:grid; grid-auto-rows:max-content; align-content:start; gap:var(--s-3); min-width:0; min-height:0; padding:var(--s-4); overflow:auto; overscroll-behavior:contain; scroll-padding-block:var(--s-3); }
.speech-field-head { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); }
.speech-field-head > label { color:var(--text-secondary); font:600 var(--fs-label)/var(--lh-label) var(--font-sans); }
.speech-lock-hint { display:inline-flex; align-items:center; color:var(--text-muted); }
.speech-lock-hint .archive-icon { width:13px; height:13px; }
/* Reka's switch root does not carry this form's scoped-style attribute. */
.speech-settings :deep(.speech-toggle-row) { display:flex; align-items:center; gap:var(--s-3); width:100%; min-width:0; min-height:var(--control-height); }
.speech-toggle-copy { min-width:0; line-height:var(--lh-body); }
.speech-toggle-copy strong { display:block; color:var(--text-primary); font:600 var(--fs-label)/var(--lh-body) var(--font-sans); }
.speech-toggle-copy small { display:block; margin-top:var(--s-1); color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-body) var(--font-sans); }
.speech-settings-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr)); gap:var(--s-3); }
.speech-field { display:grid; align-content:start; gap:var(--s-2); min-width:0; }
.speech-field > :is(span,label) { color:var(--text-secondary); font:600 var(--fs-label)/var(--lh-label) var(--font-sans); }
.speech-key-field { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:var(--s-2); min-width:0; }
.speech-options { display:grid; grid-auto-rows:max-content; gap:var(--s-3); padding-top:var(--s-4); border-top:1px solid var(--border-soft); }
.speech-settings-actions { display:flex; flex-wrap:wrap; justify-content:flex-end; align-items:center; gap:var(--s-2); padding:var(--s-3) var(--s-4); border-top:1px solid var(--border-soft); }
.speech-settings-actions > :first-child { margin-right:auto; }
.speech-test-status { margin:0; color:var(--text-secondary); font:400 var(--fs-label)/var(--lh-body) var(--font-sans); overflow-wrap:anywhere; }
.speech-test-status[data-state='ok'] { color:var(--success-text); }
.speech-test-status[data-state='fail'] { color:var(--danger-text); }
.speech-http-hint { display:grid; gap:var(--s-2); min-width:0; }
.speech-settings-body:focus-visible { outline:none; border-radius:var(--r-sm); box-shadow:var(--focus-shadow); }
</style>

<style>
/* Both room and companion portals share one bounded floating surface. */
.studio-popover.speech-settings-popover { --speech-settings-max-height:calc(var(--reka-popover-content-available-height,100dvh - 32px) - 2px); width:min(520px,calc(100vw - 32px)); padding:0; overflow:hidden; }
.studio-popover.speech-settings-popover > .speech-settings { width:100%; max-width:none; border:0; border-radius:0; }
</style>
