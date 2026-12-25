<template>
  <section class="voice-studio" :aria-label="voiceStudioText('title')">
    <div class="voice-head">
      <div class="voice-headline">
        <h3 class="voice-title">{{ voiceStudioText('title') }}</h3>
        <span class="voice-state" :class="voiceStateKind" aria-live="polite">{{ voiceStateLabel }}</span>
      </div>
      <StudioTooltip :content="collapsed ? voiceStudioText('expand') : voiceStudioText('collapse')">
        <button class="btn btn-quiet btn-icon btn-sm" type="button"
          :aria-controls="bodyId"
          :aria-expanded="!collapsed"
          :aria-label="collapsed ? voiceStudioText('expand') : voiceStudioText('collapse')"
          @click="collapsed = !collapsed">
          <ArchiveIcon :name="collapsed ? 'expand' : 'compress'" />
        </button>
      </StudioTooltip>
    </div>
    <div :id="bodyId" v-show="!collapsed" v-content-motion="!collapsed" class="voice-body">
      <DeferredPanel :active="!collapsed">
        <div class="voice-controls">
          <label class="voice-field">{{ voiceStudioText('character') }}<StudioSelect :model-value="voiceChar" :label="voiceStudioText('character')" :placeholder="voiceStudioText('autoVoice')" :options="voiceCharOptions" @update:model-value="selectVoice" />
          </label>
          <label class="voice-field">{{ voiceStudioText('emotion') }}<StudioSelect v-model="voiceEmotion" :label="voiceStudioText('emotion')" :options="voiceEmotions.map(e => ({ value: e.id, label: e.label }))" />
          </label>
          <div class="voice-field voice-field--segments">
            <span>{{ voiceStudioText('language') }}</span>
            <div class="voice-segments studio-segments studio-segments--compact" role="group" :aria-label="voiceStudioText('voiceLanguage')">
              <AnimatedSelection />
              <button v-for="opt in voiceLangOptions" :key="opt.value" type="button" :aria-pressed="voiceLang === opt.value" @click="voiceLang = opt.value">{{ opt.label }}</button>
            </div>
          </div>
          <div class="voice-field voice-field--segments">
            <span>{{ voiceStudioText('speed') }}</span>
            <div class="voice-segments voice-segments--3 studio-segments studio-segments--compact" role="group" :aria-label="voiceStudioText('voiceSpeed')">
              <AnimatedSelection />
              <button v-for="opt in voiceSpeedOptions" :key="opt.value" type="button" :aria-pressed="voiceSpeed === opt.value" @click="voiceSpeed = opt.value">{{ opt.label }}</button>
            </div>
          </div>
        </div>
        <div>
          <div class="voice-copy-head">
            <label class="voice-copy-title" :for="captionId">{{ voiceStudioText('captions') }}</label>
            <span class="voice-copy-note">{{ voiceStudioText('narration') }}</span>
          </div>
          <textarea :id="captionId" class="textarea voice-text" v-model="voiceCaption" :aria-label="voiceStudioText('captions')" rows="3" :placeholder="voiceStudioText('input')" @focus="revealVoiceField"></textarea>
        </div>
        <details class="voice-script-details" :open="voiceLang === 'ja'">
          <StudioDisclosureSummary>{{ voiceStudioText('script') }}</StudioDisclosureSummary>
          <div data-disclosure-content class="voice-script-body">
            <textarea class="textarea voice-text" v-model="voiceScript" :aria-label="voiceStudioText('script')" rows="3" :placeholder="voiceStudioText('scriptPlaceholder')" @focus="focusVoiceScript"></textarea>
          </div>
        </details>
        <div class="voice-actions">
          <button ref="translateButton" class="btn btn-ghost" type="button" :disabled="voiceBusy || !voiceCaption.trim() || voiceLang !== 'ja' || irodoriRemoteBlocked" @click="translateVoice">{{ operationKind === 'translate' ? voiceStudioText('translating') : voiceStudioText('translate') }}</button>
          <button class="btn btn-ghost" type="button" :disabled="voiceBusy || !voicePlayText" @click="previewVoice">{{ voiceStudioText('preview') }}</button>
          <button ref="generateButton" class="btn btn-primary" type="button" :disabled="voiceBusy || !voiceCanGenerate || !!irodoriBlock" @click="generateVoice">
            {{ operationKind === 'generate-translate' ? voiceStudioText('translating') : operationKind === 'generate' ? voiceStudioText('generating') : voiceStudioText('generate') }}
          </button>
          <button v-if="voiceBusy" class="btn btn-ghost" type="button" @click="cancelVoice">{{ voiceStudioText('cancel') }}</button>
          <button class="btn btn-ghost" type="button" :disabled="voiceBusy" @click="refreshVoiceStatus">{{ voiceStudioText('refresh') }}</button>
        </div>
        <div class="voice-status" role="status">{{ irodoriBlock || voiceStatus || voiceAvailability }}</div>
        <RouterLink v-if="!!irodoriBlock || !voiceOnline || voiceEngineId === 'system' || voiceEngineId === 'off'" class="btn btn-quiet btn-sm voice-recovery" to="/control?section=control-voice"><ArchiveIcon name="gear" />{{ voiceOnline && voiceEngineId === 'system' ? voiceStudioText('switchVoice') : voiceStudioText('openVoice') }}</RouterLink>
        <StudioMediaPlayer v-if="voiceAudioUrl" ref="voicePlayer" @play="stopOwnedSpeech" class="voice-audio" kind="audio" :src="resolveRuntimeUrl(voiceAudioUrl)" :label="voiceStudioText('audioPreview')" :transcript="voiceAudioTranscript" />
        <a v-if="voiceAudioUrl" class="btn btn-ghost voice-download" :href="voiceAudioUrl" :download="voiceDownload.name">{{ voiceDownload.label }}</a>
      </DeferredPanel>
    </div>
  </section>
</template>

<script setup lang="ts">
import { voiceStudioText } from '@/i18n/voiceStudio'

import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { resolveRuntimeUrl, runtimeResourceIdentity } from '@/platform/runtimeUrl'

import { profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { computed, onMounted, onUnmounted, onActivated, onDeactivated, nextTick, ref, shallowRef, useId, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import StudioMediaPlayer from '@/components/ui/StudioMediaPlayer.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import DeferredPanel from '@/components/director/DeferredPanel.vue'
import type { TtsStatus } from '@/types/api'
import { IRODORI_ENGINE, irodoriSynthesisIssue } from '@/application/voice/enginePolicy'
import { useToast } from '@/composables/useToast'
import { isSystemSpeechSupported, playSystemSpeech } from '@/composables/voiceSpeechSynthesis'
import { ApiClientError } from '@/api/client'
import { voiceApi, type VoiceSynthesisPayload } from '@/api/voiceApi'
import { buildChatTranslateRequest } from '@/utils/chatTranslateRequest'
import { inferIrodoriCueEmotion } from '@/utils/irodoriExpression'

const props = defineProps<{
  /** 导演台角色切换时同步默认声线；用户仍可在本组件内手动改回来。 */
  initialVoice: string
  /** 只在字幕为空时填入，绝不覆盖用户已经写好的配音稿。 */
  suggestedCaption?: string
}>()

const toast = useToast()
const bodyId = useId()
const captionId = useId()
function revealVoiceField(event: FocusEvent) {
  // Native caret scrolling can leave most of the editor below the inspector footer.
  const field = event.currentTarget as HTMLTextAreaElement
  field.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
}
// 2026-08-30：配音使用频率低，默认折叠以省纵向空间；状态记忆在 localStorage（点击标题栏按钮展开/收起）。
// 无记录时默认折叠（用户从未点过 = 折叠），immediate 写入确保任意重挂载都读回一致状态。
const COLLAPSED_KEY = 'aics-voice-studio-collapsed'
const storedCollapsed = localStorage.getItem(COLLAPSED_KEY)
const collapsed = ref(storedCollapsed === null ? true : storedCollapsed === '1')
watch(collapsed, value => localStorage.setItem(COLLAPSED_KEY, value ? '1' : '0'), { immediate: true })
// One status response describes every voice. A provisional default is not a manual selection.
const voiceCatalog = shallowRef<TtsStatus>()
const statusFailed = ref(false)
const selectedVoice = ref('')
const voiceChar = computed(() => {
  if (selectedVoice.value) return selectedVoice.value
  // Leave the select uncommitted while loading, so choosing even the default is explicit.
  if (!voiceCatalog.value) return ''
  const key = props.initialVoice.trim()
  const { voices, voiceCatalogMap } = voiceCatalog.value
  const mapped = voiceCatalogMap?.[key]
  if (mapped && Object.hasOwn(voices, mapped)) return mapped
  if (Object.hasOwn(voices, key) || voiceCatalog.value.engineId === IRODORI_ENGINE) return key
  const prefixMatches = Object.keys(voices).filter(id => key.startsWith(`${id}_`))
  if (prefixMatches.length === 1) return prefixMatches[0]
  return key === 'natsume' ? 'natsume' : 'nene'
})
const voiceCharOptions = computed(() => {
  const catalog = voiceCatalog.value
  const ids = new Set(['nene', 'natsume', ...Object.keys(catalog?.voices ?? {})])
  const options = Array.from(ids).map(id => ({
    value: id,
    label: catalog?.voiceLabels?.[id] || (id === 'nene' ? voiceStudioText('nene') : id === 'natsume' ? voiceStudioText('natsume') : id),
  }))
  // A removed selection must not silently redirect the next request to a different character.
  if (voiceChar.value && !ids.has(voiceChar.value)) options.push({ value: voiceChar.value, label: voiceStudioText('unconfiguredVoice', { voiceChar: voiceChar.value }) })
  return options
})
const voiceLangOptions = computed(() => [{ value: 'ja', label: voiceStudioText('japanese') }, { value: 'zh', label: voiceStudioText('chinese') }] as const)
const voiceSpeedOptions = [{ value: 0.85, label: '0.85×' }, { value: 1, label: '1.0×' }, { value: 1.15, label: '1.15×' }] as const
const voiceLang = ref<'ja' | 'zh'>('ja')
const voiceCaption = ref('')
const lastSuggestedCaption = ref('')
const voiceScript = ref('')
const translatedFromCaption = ref('')
const translatedScript = ref('')
const voiceStatus = ref('')
const operationKind = ref<'translate' | 'generate-translate' | 'generate' | null>(null)
const voiceBusy = computed(() => operationKind.value !== null)
const translateButton = ref<HTMLButtonElement | null>(null)
const generateButton = ref<HTMLButtonElement | null>(null)
const voiceService = computed(() => statusFailed.value ? undefined : voiceCatalog.value)
const voiceOnline = computed(() => voiceService.value?.online || voiceService.value?.available === true)
const voiceLoaded = computed(() => voiceService.value?.online)
const voiceConfigured = computed(() => voiceService.value?.voices[voiceChar.value])
const voiceEngineId = computed(() => voiceService.value?.engineId)
const irodoriRemoteBlocked = computed(() => voiceEngineId.value === IRODORI_ENGINE && !isLocalStudioHost())
const irodoriBlock = computed(() => {
  const status = voiceCatalog.value
  if (status?.engineId !== IRODORI_ENGINE) return ''
  if (!isLocalStudioHost()) return voiceStudioText('irodoriLocal')
  return statusFailed.value ? voiceStudioText('irodoriUnknown') : irodoriSynthesisIssue(status, voiceChar.value, voiceLang.value, voiceStudioText)
})
const voiceAudioUrl = ref('')
const voiceAudioTranscript = ref('')
let voiceObjectUrl = ''
const voicePlayer = ref<InstanceType<typeof StudioMediaPlayer> | null>(null)
let lifecycle = new AbortController(), viewActive = true
let statusRequest = 0, operationRevision = 0
let operationController: AbortController | null = null
const systemAvailable = ref(isSystemSpeechSupported())
let ownedSpeech: ReturnType<typeof playSystemSpeech> | null = null
function stopOwnedSpeech() {
  const playback = ownedSpeech
  ownedSpeech = null
  if (!playback) return
  playback.cancel()
  voiceStatus.value = voiceStudioText('previewStopped')
}
function cancelOperation(message: string) {
  operationRevision++
  operationController?.abort()
  operationController = null
  if (voiceBusy.value) voiceStatus.value = message
  operationKind.value = null
}
function cancelVoice() {
  const trigger = operationKind.value === 'translate' ? translateButton.value : generateButton.value
  cancelOperation(voiceStudioText('cancelled'))
  void nextTick(() => trigger?.focus())
}
function beginOperation(kind: typeof operationKind.value = null) {
  stopOwnedSpeech()
  operationController?.abort()
  const revision = ++operationRevision, controller = new AbortController()
  operationController = controller
  operationKind.value = kind
  const current = () => viewActive && controller === operationController && !controller.signal.aborted && revision === operationRevision
  const finish = () => {
    if (!current()) return
    operationKind.value = null
    operationController = null
  }
  return { callOptions: { signal: controller.signal }, current, finish }
}

const voiceEmotion = ref('neutral')
const voiceSpeed = ref(1)
const voiceEmotions = computed(() => [
  { id: 'neutral', label: voiceStudioText('neutral') }, { id: 'gentle', label: voiceStudioText('gentle') },
  { id: 'happy', label: voiceStudioText('happy') }, { id: 'shy', label: voiceStudioText('shy') },
  { id: 'serious', label: voiceStudioText('serious') }, { id: 'sad', label: voiceStudioText('sad') },
  { id: 'jealous', label: voiceStudioText('jealous') }, { id: 'tearful', label: voiceStudioText('tearful') },
  { id: 'angry', label: voiceStudioText('angry') },
])

const voicePlayText = computed(() => (voiceLang.value === 'ja' ? voiceScript.value : voiceCaption.value).trim())
const voiceCanGenerate = computed(() => Boolean(
  voiceLang.value === 'ja'
    ? (voiceScript.value.trim() || voiceCaption.value.trim())
    : voiceCaption.value.trim(),
))
const voiceStateKind = computed(() => {
  if (irodoriBlock.value || voiceBusy.value || voiceEngineId.value === 'off') return 'warn'
  if (voiceEngineId.value === 'system') return systemAvailable.value ? 'ready' : 'warn'
  return voiceOnline.value && voiceConfigured.value && voiceLoaded.value ? 'ready' : 'warn'
})
const voiceStateLabel = computed(() => {
  if (voiceBusy.value) {
    return operationKind.value === 'translate' || operationKind.value === 'generate-translate'
      ? voiceStudioText('translatingState')
      : voiceStudioText('generatingState')
  }
  if (statusFailed.value) return voiceStudioText('unknownState')
  if (!voiceCatalog.value) return voiceStudioText('verifyVoice')
  if (voiceEngineId.value === 'off') return voiceStudioText('off')
  if (voiceEngineId.value === IRODORI_ENGINE) {
    return irodoriBlock.value ? voiceStudioText('japaneseUnavailable') : voiceLoaded.value ? voiceStudioText('irodoriReady') : voiceStudioText('irodoriOnDemand')
  }
  if (voiceEngineId.value === 'system') return systemAvailable.value ? voiceStudioText('systemReady') : voiceStudioText('systemUnavailable')
  if (voiceEngineId.value === 'openai-tts') return voiceOnline.value ? voiceStudioText('cloudReady') : voiceStudioText('cloudUnconfigured')
  if (voiceOnline.value && voiceConfigured.value) return voiceLoaded.value ? voiceStudioText('aiReady') : voiceStudioText('aiPending')
  if (voiceOnline.value) return voiceStudioText('unconfigured')
  return voiceStudioText('notStarted')
})
const voiceDownload = ref({ name: '', label: '' })

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message
  return String(error ?? '').trim() || fallback
}

const voiceAvailability = computed(() => {
  const data = voiceService.value
  if (statusFailed.value) return voiceStudioText('unreadable')
  if (!data) return voiceStudioText('chooseAndWrite')
  if (data.engineId === 'system' && !systemAvailable.value) return voiceStudioText('noSystem')
  if (data.engineId === 'system') return voiceStudioText('systemHint')
  if (data.engineId === 'off') return voiceStudioText('offHint')
  if (data.engineId === 'openai-tts') {
    return data.online ? voiceStudioText('cloudHint') : voiceStudioText('cloudMissing')
  }
  if (data.engineId === IRODORI_ENGINE) return voiceStudioText('irodoriScript')
  if (!voiceOnline.value) return voiceStudioText('localMissing')
  if (!voiceConfigured.value) return voiceStudioText('profileMissing')
  return data.online ? voiceStudioText('serviceReady', { value: data.engine || voiceStudioText('service') }) : voiceStudioText('onDemand')
})

let preparingScript = false
async function focusVoiceScript(event: FocusEvent) {
  revealVoiceField(event)
  const status = voiceService.value
  if (!viewActive || preparingScript || voiceBusy.value || status?.engineId !== IRODORI_ENGINE
    || irodoriBlock.value || !status.voiceRevision) return
  const signal = lifecycle.signal
  preparingScript = true
  try {
    const result = await voiceApi.prepare({
      voice: voiceChar.value, translation: false, background: true,
      expectedEngineId: status.engineId, expectedVoiceRevision: status.voiceRevision,
    }, { signal })
    if (!signal.aborted && !voiceBusy.value && result.prepared !== false) await refreshVoiceStatus()
  } catch (error) {
    if (!signal.aborted && !voiceBusy.value) voiceStatus.value = errorMessage(error, voiceStudioText('preloadFailed'))
  } finally { preparingScript = false }
}

async function refreshVoiceStatus() {
  if (!viewActive) return
  systemAvailable.value = isSystemSpeechSupported()
  const controller = lifecycle, operation = operationRevision
  const request = ++statusRequest
  try {
    const data = await voiceApi.getStatus({ signal: controller.signal })
    if (!viewActive || controller.signal.aborted || request !== statusRequest) return
    voiceCatalog.value = data
    statusFailed.value = false
  } catch {
    if (!viewActive || controller.signal.aborted || request !== statusRequest) return
    statusFailed.value = true
  }
  if (!voiceBusy.value && !ownedSpeech && operation === operationRevision) voiceStatus.value = ''
}

function clearVoiceAudio() {
  if (voiceObjectUrl) { URL.revokeObjectURL(voiceObjectUrl); voiceObjectUrl = '' }
  voiceAudioUrl.value = ''
  voiceAudioTranscript.value = ''
}

let updatingScriptProgrammatically = false
function clearTranslatedTracking() {
  translatedFromCaption.value = ''
  translatedScript.value = ''
}
function applyTranslatedScript(sourceCaption: string, translation: string) {
  translatedFromCaption.value = sourceCaption
  translatedScript.value = translation
  updatingScriptProgrammatically = true
  try {
    voiceScript.value = translation
  } finally {
    updatingScriptProgrammatically = false
  }
}

async function translateCaptionToJapanese(
  caption: string,
  callOptions: { signal: AbortSignal },
  current: () => boolean,
): Promise<string | null> {
  const request = await buildChatTranslateRequest(caption, callOptions.signal)
  if (!current()) return null
  const data = await voiceApi.translate(request, callOptions)
  if (!current()) return null
  const translation = data.translation.trim()
  if (!translation) throw new Error(voiceStudioText('noTranslation'))
  return translation
}

async function translateVoice() {
  if (!viewActive || voiceBusy.value || voiceLang.value !== 'ja' || irodoriRemoteBlocked.value) return
  const text = voiceCaption.value.trim()
  if (!text) { toast.warning(voiceStudioText('enterCaptions')); return }
  const { callOptions, current, finish } = beginOperation('translate')
  voiceStatus.value = voiceStudioText('translationRequest')
  try {
    const translation = await translateCaptionToJapanese(text, callOptions, current)
    if (!translation || !current()) return
    finish()
    applyTranslatedScript(text, translation)
    voiceStatus.value = voiceStudioText('translated')
  } catch (error) {
    if (!current()) return
    voiceStatus.value = errorMessage(error, voiceStudioText('translationFailed'))
    toast.error(voiceStatus.value)
  } finally { finish() }
}

function previewVoice() {
  if (!viewActive || voiceBusy.value) return
  if (!voicePlayText.value) { toast.warning(voiceStudioText('enterScript')); return }
  const { current, finish } = beginOperation()
  systemAvailable.value = isSystemSpeechSupported()
  if (!systemAvailable.value) {
    voiceStatus.value = voiceStudioText('noSystem')
    finish()
    return
  }
  voicePlayer.value?.pause()
  voiceStatus.value = voiceStudioText('preparingPreview')
  const playback = playSystemSpeech({
    text: voicePlayText.value, language: voiceLang.value, volume: 1,
    rate: voiceSpeed.value, pitch: (voiceChar.value || props.initialVoice) === 'nene' ? 1.08 : 0.95,
    onStarted: () => { if (current()) voiceStatus.value = voiceStudioText('previewStarted') },
  })
  ownedSpeech = playback
  void playback.result.then(reason => {
    if (!current()) return
    finish()
    if (ownedSpeech !== playback) return
    ownedSpeech = null
    if (reason === 'ended') voiceStatus.value = voiceStudioText('previewDone')
    else if (reason === 'cancelled') voiceStatus.value = voiceStudioText('previewStopped')
    else if (reason === 'load-timeout') voiceStatus.value = voiceStudioText('previewNotStarted')
    else if (reason === 'play-timeout') voiceStatus.value = voiceStudioText('previewTimedOut')
    else voiceStatus.value = voiceStudioText('previewFailed')
  })
}

async function generateVoice() {
  if (!viewActive || voiceBusy.value || irodoriBlock.value) return
  const caption = voiceCaption.value.trim()
  const script = voiceScript.value.trim()
  const scriptStale = Boolean(
    script
    && translatedScript.value
    && script === translatedScript.value
    && caption
    && caption !== translatedFromCaption.value,
  )
  const needsAutoTranslate = voiceLang.value === 'ja' && Boolean(caption) && (!script || scriptStale)
  let text = voiceLang.value === 'ja' ? script : caption
  if (!text && !needsAutoTranslate) { toast.warning(voiceStudioText('enterScript')); return }
  const { callOptions, current, finish } = beginOperation(needsAutoTranslate ? 'generate-translate' : 'generate')
  voiceStatus.value = needsAutoTranslate ? voiceStudioText('autoTranslating') : voiceStudioText('generatingVoice')
  const expectedVoice = voiceChar.value
  const expectedEngine = voiceCatalog.value?.engineId
  const expectedRevision = voiceCatalog.value?.voiceRevision
  statusRequest++ // The generation check supersedes older panel refreshes.
  let statusChecked = false
  try {
    const status = await voiceApi.getStatus(callOptions)
    if (!current()) return
    statusChecked = true
    voiceCatalog.value = status
    statusFailed.value = false
    if (status.engineId === 'off') throw new Error(voiceStudioText('selectEngine'))
    if ((expectedEngine && status.engineId && status.engineId !== expectedEngine)
      || (expectedRevision && status.voiceRevision !== expectedRevision)) {
      throw new Error(voiceStudioText('engineChanged'))
    }
    if (status.engineId !== 'system') {
      if (expectedVoice && expectedVoice !== voiceChar.value) throw new Error(voiceStudioText('voiceChanged'))
      const blocked = status.engineId === IRODORI_ENGINE && !isLocalStudioHost()
        ? voiceStudioText('irodoriLocal') : irodoriSynthesisIssue(status, voiceChar.value, voiceLang.value, voiceStudioText)
      if (blocked) throw new Error(blocked)
      if (!status.voices[voiceChar.value]) throw new Error(voiceStudioText('setupRequired'))
    }
    if (needsAutoTranslate) {
      const translation = await translateCaptionToJapanese(caption, callOptions, current)
      if (!translation || !current()) return
      applyTranslatedScript(caption, translation)
      text = translation
      operationKind.value = 'generate'
      voiceStatus.value = voiceStudioText('autoTranslatedGenerating')
    }
    if (status.engineId === 'system') {
      finish()
      previewVoice()
      return
    }
    const effectiveEmotion = status.engineId === IRODORI_ENGINE && voiceEmotion.value === 'neutral'
      ? (inferIrodoriCueEmotion(text) ?? voiceEmotion.value)
      : voiceEmotion.value
    const payload: VoiceSynthesisPayload = {
      expectedEngineId: status.engineId, expectedVoiceRevision: status.voiceRevision,
      voice: voiceChar.value, text, language: voiceLang.value, emotion: effectiveEmotion,
      // 平静使用当前角色主参考音频；不静默替换为温柔声线。
      referenceEmotion: effectiveEmotion, consistency: 'locked', speed: voiceSpeed.value,
    }
    // 台词已就绪。直接合成可命中音频缓存，也不会为已有日语台词重复启动翻译。
    const { blob, extension, queueWaitMs } = await voiceApi.synthesize(payload, callOptions)
    if (!current()) return
    const nextUrl = URL.createObjectURL(blob)
    voicePlayer.value?.pause()
    clearVoiceAudio()
    voiceObjectUrl = nextUrl
    voiceAudioUrl.value = voiceObjectUrl
    voiceAudioTranscript.value = text
    voiceDownload.value = {
      name: `aics_voice_${payload.voice}_${payload.language}_${Date.now()}.${extension}`,
      label: extension === 'bin' ? voiceStudioText('downloadOriginal') : voiceStudioText('download', { value: extension.toUpperCase() }),
    }
    voiceStatus.value = extension === 'bin' ? voiceStudioText('unknownFormat') : voiceStudioText('voiceReady')
    if (queueWaitMs > 0) voiceStatus.value += voiceStudioText('queueWait', { value: Math.round(queueWaitMs / 100) / 10 })
    if (extension === 'bin') toast.show(voiceStudioText('receivedUnknown'))
    else toast.success(voiceStudioText('generated'))
  } catch (error) {
    if (!current()) return
    if (!statusChecked) statusFailed.value = true
    if (error instanceof ApiClientError && error.code === 'VOICE_ENGINE_CHANGED') {
      await refreshVoiceStatus()
      if (!current()) return
    }
    voiceStatus.value = errorMessage(error, voiceStudioText('generationFailed'))
    if (voiceAudioUrl.value) voiceStatus.value += voiceStudioText('previousKept')
    toast.error(voiceStatus.value)
  } finally { finish() }
}

// Invalidate on user intent, not when the first catalog resolves a provisional default.
function invalidateInput() {
  if (updatingScriptProgrammatically) return
  if (voiceBusy.value) cancelOperation(voiceStudioText('contentChanged'))
  stopOwnedSpeech()
}
function selectVoice(value: string | number) {
  selectedVoice.value = String(value)
  voiceStatus.value = ''
  invalidateInput()
  voicePlayer.value?.pause()
}
watch(collapsed, folded => {
  if (!folded) return
  stopOwnedSpeech()
  voicePlayer.value?.pause()
})
watch([voiceCaption, voiceScript, voiceLang, voiceEmotion, voiceSpeed], invalidateInput, { flush: 'sync' })
// Different characters can share the same resolved voice; their pending operations cannot.
watch(() => props.initialVoice, () => selectVoice(''), { flush: 'sync' })
watch(runtimeResourceIdentity, () => {
  lifecycle.abort()
  lifecycle = new AbortController()
  cancelOperation('')
  stopOwnedSpeech()
  voicePlayer.value?.pause()
  voiceCatalog.value = undefined
  statusFailed.value = false
  voiceStatus.value = voiceStudioText('connectionChanged')
}, { flush: 'sync' })
watch(() => props.suggestedCaption, caption => {
  const nextCaption = caption?.trim() || ''
  // 场景切换时，若当前字幕仍是上一个场景自动填入的内容，就替换成新场景；
  // 用户手动改过字幕后则保留，避免“切场景”覆盖正在编辑的台词。
  const canReplace = !voiceCaption.value.trim() || voiceCaption.value.trim() === lastSuggestedCaption.value
  if (canReplace && nextCaption !== voiceCaption.value.trim()) {
    voiceCaption.value = nextCaption
    voiceScript.value = ''
    clearTranslatedTracking()
    clearVoiceAudio()
  }
  lastSuggestedCaption.value = nextCaption
}, { immediate: true })
onMounted(() => { void refreshVoiceStatus() })
function leaveVoiceStudio() {
  viewActive = false; statusRequest++; lifecycle.abort()
  cancelOperation(voiceStudioText('stopped'))
  stopOwnedSpeech()
  voicePlayer.value?.pause()
}
onDeactivated(leaveVoiceStudio)
onActivated(() => {
  if (viewActive) return
  viewActive = true; lifecycle = new AbortController()
  void refreshVoiceStatus()
})
onUnmounted(() => { leaveVoiceStudio(); clearVoiceAudio() })

function setSuggestedCaption(caption: string) {
  cancelOperation(voiceStudioText('captionsChanged'))
  stopOwnedSpeech()
  const nextCaption = caption.trim()
  voiceCaption.value = nextCaption
  lastSuggestedCaption.value = nextCaption
  voiceScript.value = ''
  clearTranslatedTracking()
  clearVoiceAudio()
}

defineExpose({ setSuggestedCaption })
</script>

<style>
/* A single persistent disclosure owns the voice form; shared controls own feedback. */
.pb .voice-studio { width:100%; min-width:0; margin-top:var(--s-2); padding:var(--s-3) 0 0; border:0; border-top:1px solid var(--border-soft); border-radius:0; background:transparent; }
.pb .voice-head { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:var(--s-2); }
.pb .voice-headline { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); min-width:0; }
.pb .voice-title { margin:0; color:var(--text-primary); font:600 var(--fs-body)/var(--lh-label) var(--font-sans); }
.pb .voice-sub { grid-column:1/-1; margin:0; color:var(--text-secondary); font:400 var(--fs-label)/var(--lh-body) var(--font-sans); }
.pb .voice-state { padding:2px var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-pill); color:var(--text-secondary); font:500 var(--fs-label-xs)/var(--lh-label) var(--font-sans); }
.pb .voice-state.ready { color:var(--success-text); border-color:color-mix(in srgb,var(--success) 45%,var(--border-soft)); }
.pb .voice-state.warn { color:var(--warning-text); border-color:color-mix(in srgb,var(--warning) 45%,var(--border-soft)); }
.pb .voice-body { min-width:0; margin-top:var(--s-3); }
.pb .voice-controls { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr)); gap:var(--s-2); margin-bottom:var(--s-3); }
.pb .voice-field { display:grid; gap:var(--s-1); min-width:0; color:var(--text-secondary); font:400 var(--fs-label)/var(--lh-label) var(--font-sans); }
.pb .voice-field--segments .voice-segments.studio-segments[role] { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); width:100%; }
.pb .voice-field--segments .voice-segments--3.studio-segments[role] { grid-template-columns:repeat(3,minmax(0,1fr)); }
.pb .voice-segments button { font-variant-numeric:tabular-nums; }
.pb .voice-copy-head { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-1) var(--s-2); margin-bottom:var(--s-2); }
.pb .voice-copy-title { color:var(--text-primary); font-size:var(--fs-label); font-weight:600; }
.pb .voice-copy-note { color:var(--text-secondary); font-size:var(--fs-label-xs); }
.pb .voice-text { height:96px; padding:var(--s-3); }
.pb .voice-script-details { margin-top:var(--s-3); padding-top:var(--s-2); border-top:1px solid var(--border-soft); }
.pb .voice-script-details > summary { color:var(--text-secondary); font:500 var(--fs-label)/var(--lh-label) var(--font-sans); cursor:pointer; }
.pb .voice-script-body { padding-top:var(--s-2); }
.pb .voice-actions { display:flex; flex-wrap:wrap; gap:var(--s-2); margin-top:var(--s-3); }
.pb .voice-actions .btn { flex:1 1 120px; min-width:0; white-space:normal; }
.pb .voice-status { min-height:1.35em; margin-top:var(--s-2); color:var(--text-secondary); font-size:var(--fs-label); line-height:var(--lh-body); overflow-wrap:anywhere; }
.pb .voice-recovery { margin-top:var(--s-2); }
.pb .voice-audio { width:100%; margin-top:var(--s-3); }
.pb .voice-download { width:100%; margin-top:var(--s-2); justify-content:center; }
@media (max-width:768px) and (pointer:coarse) { .pb .voice-text { font-size:var(--fs-ios-control); } }
</style>
