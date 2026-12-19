<template>
  <section class="voice-studio" aria-label="成片配音">
    <div class="voice-head">
      <div class="voice-headline">
        <h3 class="voice-title">成片配音</h3>
        <span class="voice-state" :class="voiceStateKind" aria-live="polite">{{ voiceStateLabel }}</span>
      </div>
      <StudioTooltip :content="collapsed ? '展开配音面板' : '收起配音面板'">
        <button class="btn btn-quiet btn-icon btn-sm" type="button"
          :aria-controls="bodyId"
          :aria-expanded="!collapsed"
          :aria-label="collapsed ? '展开配音面板' : '收起配音面板'"
          @click="collapsed = !collapsed">
          <ArchiveIcon :name="collapsed ? 'expand' : 'compress'" />
        </button>
      </StudioTooltip>
    </div>
    <div :id="bodyId" v-show="!collapsed" v-content-motion="!collapsed" class="voice-body">
      <DeferredPanel :active="!collapsed">
        <div class="voice-controls">
          <label class="voice-field">角色
            <StudioSelect :model-value="voiceChar" label="角色" placeholder="自动匹配声线" :options="voiceCharOptions" @update:model-value="selectVoice" />
          </label>
          <label class="voice-field">情绪
            <StudioSelect v-model="voiceEmotion" label="情绪" :options="VOICE_EMOTIONS.map(e => ({ value: e.id, label: e.label }))" />
          </label>
          <div class="voice-field voice-field--segments">
            <span>语言</span>
            <div class="voice-segments studio-segments studio-segments--compact" role="group" aria-label="配音语言">
              <AnimatedSelection />
              <button v-for="opt in voiceLangOptions" :key="opt.value" type="button" :aria-pressed="voiceLang === opt.value" @click="voiceLang = opt.value">{{ opt.label }}</button>
            </div>
          </div>
          <div class="voice-field voice-field--segments">
            <span>语速</span>
            <div class="voice-segments voice-segments--3 studio-segments studio-segments--compact" role="group" aria-label="配音语速">
              <AnimatedSelection />
              <button v-for="opt in voiceSpeedOptions" :key="opt.value" type="button" :aria-pressed="voiceSpeed === opt.value" @click="voiceSpeed = opt.value">{{ opt.label }}</button>
            </div>
          </div>
        </div>
        <div>
          <div class="voice-copy-head">
            <label class="voice-copy-title" :for="captionId">中文字幕</label>
            <span class="voice-copy-note">旁白 / 台词</span>
          </div>
          <textarea :id="captionId" class="textarea voice-text" v-model="voiceCaption" aria-label="中文字幕" rows="3" placeholder="输入台词或旁白…" @focus="revealVoiceField"></textarea>
        </div>
        <details class="voice-script-details" :open="voiceLang === 'ja'">
          <StudioDisclosureSummary>日文配音稿</StudioDisclosureSummary>
          <div data-disclosure-content class="voice-script-body">
            <textarea class="textarea voice-text" v-model="voiceScript" aria-label="日文配音稿" rows="3" placeholder="日文配音稿…" @focus="focusVoiceScript"></textarea>
          </div>
        </details>
        <div class="voice-actions">
          <button v-if="voiceEngineId !== IRODORI_ENGINE" ref="translateButton" class="btn btn-ghost" type="button" :disabled="voiceBusy || !voiceCaption.trim() || voiceLang !== 'ja'" @click="translateVoice">{{ operationKind === 'translate' ? '翻译中…' : '翻译日文' }}</button>
          <button class="btn btn-ghost" type="button" :disabled="voiceBusy || !voicePlayText" @click="previewVoice">系统试听</button>
          <button ref="generateButton" class="btn btn-primary" type="button" :disabled="voiceBusy || !voicePlayText || !!irodoriBlock" @click="generateVoice">
            {{ operationKind === 'generate' ? '生成中…' : '生成配音' }}
          </button>
          <button v-if="voiceBusy" class="btn btn-ghost" type="button" @click="cancelVoice">取消</button>
          <button class="btn btn-ghost" type="button" :disabled="voiceBusy" @click="refreshVoiceStatus">刷新状态</button>
        </div>
        <div class="voice-status" role="status">{{ irodoriBlock || voiceStatus || voiceAvailability }}</div>
        <RouterLink v-if="!!irodoriBlock || !voiceOnline || voiceEngineId === 'system' || voiceEngineId === 'off'" class="btn btn-quiet btn-sm voice-recovery" to="/control?section=control-voice"><ArchiveIcon name="gear" />{{ voiceOnline && voiceEngineId === 'system' ? '切换 AI 语音配置' : '前往语音配置' }}</RouterLink>
        <StudioMediaPlayer v-if="voiceAudioUrl" ref="voicePlayer" @play="stopOwnedSpeech" class="voice-audio" kind="audio" :src="resolveRuntimeUrl(voiceAudioUrl)" label="AI 声线试听" :transcript="voiceAudioTranscript" />
        <a v-if="voiceAudioUrl" class="btn btn-ghost voice-download" :href="voiceAudioUrl" :download="voiceDownload.name">{{ voiceDownload.label }}</a>
      </DeferredPanel>
    </div>
  </section>
</template>

<script setup lang="ts">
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
import { IRODORI_ENGINE, IRODORI_LOCAL_ONLY, irodoriSynthesisIssue } from '@/application/voice/enginePolicy'
import { useToast } from '@/composables/useToast'
import { isSystemSpeechSupported, playSystemSpeech } from '@/composables/voiceSpeechSynthesis'
import { ApiClientError } from '@/api/client'
import { voiceApi, type VoiceSynthesisPayload } from '@/api/voiceApi'
import { buildChatTranslateRequest } from '@/utils/chatTranslateRequest'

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
    label: catalog?.voiceLabels?.[id] || (id === 'nene' ? '宁宁' : id === 'natsume' ? '夏目' : id),
  }))
  // A removed selection must not silently redirect the next request to a different character.
  if (voiceChar.value && !ids.has(voiceChar.value)) options.push({ value: voiceChar.value, label: `${voiceChar.value}（未配置）` })
  return options
})
const voiceLangOptions = [{ value: 'ja', label: '日语' }, { value: 'zh', label: '中文' }] as const
const voiceSpeedOptions = [{ value: 0.85, label: '0.85×' }, { value: 1, label: '1.0×' }, { value: 1.15, label: '1.15×' }] as const
const voiceLang = ref<'ja' | 'zh'>('ja')
const voiceCaption = ref('')
const lastSuggestedCaption = ref('')
const voiceScript = ref('')
const voiceStatus = ref('')
const operationKind = ref<'translate' | 'generate' | null>(null)
const voiceBusy = computed(() => operationKind.value !== null)
const translateButton = ref<HTMLButtonElement | null>(null)
const generateButton = ref<HTMLButtonElement | null>(null)
const voiceService = computed(() => statusFailed.value ? undefined : voiceCatalog.value)
const voiceOnline = computed(() => voiceService.value?.online || voiceService.value?.available === true)
const voiceLoaded = computed(() => voiceService.value?.online)
const voiceConfigured = computed(() => voiceService.value?.voices[voiceChar.value])
const voiceEngineId = computed(() => voiceService.value?.engineId)
const irodoriBlock = computed(() => {
  const status = voiceCatalog.value
  if (status?.engineId !== IRODORI_ENGINE) return ''
  if (!isLocalStudioHost()) return IRODORI_LOCAL_ONLY
  return statusFailed.value ? 'Irodori-TTS 状态尚未确认，请刷新。' : irodoriSynthesisIssue(status, voiceChar.value, voiceLang.value)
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
  voiceStatus.value = '系统试听已停止。'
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
  cancelOperation('已取消本页请求，输入和已有音频已保留；后台处理可能仍在继续。')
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
const VOICE_EMOTIONS = [
  { id: 'neutral', label: '平静' }, { id: 'gentle', label: '温柔' },
  { id: 'happy', label: '开心' }, { id: 'shy', label: '害羞' },
  { id: 'serious', label: '认真' }, { id: 'sad', label: '难过' },
]

const voicePlayText = computed(() => (voiceLang.value === 'ja' ? voiceScript.value : voiceCaption.value).trim())
const voiceStateKind = computed(() => {
  if (irodoriBlock.value || voiceBusy.value || voiceEngineId.value === 'off') return 'warn'
  if (voiceEngineId.value === 'system') return systemAvailable.value ? 'ready' : 'warn'
  return voiceOnline.value && voiceConfigured.value && voiceLoaded.value ? 'ready' : 'warn'
})
const voiceStateLabel = computed(() => {
  if (voiceBusy.value) return operationKind.value === 'translate' ? '翻译中' : '生成中'
  if (statusFailed.value) return '语音状态未知'
  if (!voiceCatalog.value) return '声线待确认'
  if (voiceEngineId.value === 'off') return '语音已关闭'
  if (voiceEngineId.value === IRODORI_ENGINE) {
    return irodoriBlock.value ? '日语配音暂不可用' : voiceLoaded.value ? 'Irodori 日语就绪' : 'Irodori 日语按需加载'
  }
  if (voiceEngineId.value === 'system') return systemAvailable.value ? '系统朗读就绪' : '系统朗读不可用'
  if (voiceEngineId.value === 'openai-tts') return voiceOnline.value ? '云端语音就绪' : '云端语音未配置'
  if (voiceOnline.value && voiceConfigured.value) return voiceLoaded.value ? 'AI 声线就绪' : 'AI 声线待加载'
  if (voiceOnline.value) return '声线未配置'
  return '语音未启动'
})
const voiceDownload = ref({ name: '', label: '' })

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message
  return String(error ?? '').trim() || fallback
}

const voiceAvailability = computed(() => {
  const data = voiceService.value
  if (statusFailed.value) return '无法读取语音状态。'
  if (!data) return '选择角色并写下中文字幕后，可翻译或直接生成声线。'
  if (data.engineId === 'system' && !systemAvailable.value) return '本机系统朗读不可用，请切换语音方式。'
  if (data.engineId === 'system') return '当前使用系统朗读；可点击「系统试听」，或前往「语音配置」接入云端/本地角色声线。'
  if (data.engineId === 'off') return '语音已关闭；可点击「前往语音配置」启用系统朗读或 AI 语音。'
  if (data.engineId === 'openai-tts') {
    return data.online ? '云端语音接口已配置；可直接输入台词点击生成配音。' : '尚未填写云端语音接口，请先到「语音配置」设置。'
  }
  if (data.engineId === IRODORI_ENGINE) return 'Irodori 仅朗读日文配音稿。请填写或粘贴日文，中文字幕会保留。'
  if (!voiceOnline.value) return '本地语音未启动；可在「语音配置」切换系统朗读或导入本地语音包。'
  if (!voiceConfigured.value) return '当前角色声线尚未配置，请到「语音配置」导入声线。'
  return data.online ? `${data.engine || '语音服务'} 已连接；可翻译或生成角色声线。` : '角色声线将在使用时加载。'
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
    if (!signal.aborted && !voiceBusy.value) voiceStatus.value = errorMessage(error, '声线预加载未完成，生成时将重新核对。')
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

async function translateVoice() {
  if (!viewActive || voiceBusy.value || voiceEngineId.value === IRODORI_ENGINE) return
  const text = voiceCaption.value.trim()
  if (!text) { toast.warning('请先写下中文字幕'); return }
  const { callOptions, current, finish } = beginOperation('translate')
  voiceStatus.value = '正在使用当前聊天 AI 翻译成日语…'
  try {
    const request = await buildChatTranslateRequest(text)
    if (!current()) return
    const data = await voiceApi.translate(request, callOptions)
    if (!current()) return
    const translation = data.translation.trim()
    if (!translation) throw new Error('没有得到可用的日语译文')
    finish()
    voiceScript.value = translation
    voiceStatus.value = '已生成日语配音稿；可直接生成角色语音，也可以先微调。'
  } catch (error) {
    if (!current()) return
    voiceStatus.value = errorMessage(error, '翻译失败')
    toast.error(voiceStatus.value)
  } finally { finish() }
}

function previewVoice() {
  if (!viewActive || voiceBusy.value) return
  if (!voicePlayText.value) { toast.warning('请先准备配音文本'); return }
  const { current, finish } = beginOperation()
  systemAvailable.value = isSystemSpeechSupported()
  if (!systemAvailable.value) {
    voiceStatus.value = '本机系统朗读不可用，请切换语音方式。'
    finish()
    return
  }
  voicePlayer.value?.pause()
  voiceStatus.value = '正在准备系统试听…'
  const playback = playSystemSpeech({
    text: voicePlayText.value, language: voiceLang.value, volume: 1,
    rate: voiceSpeed.value, pitch: (voiceChar.value || props.initialVoice) === 'nene' ? 1.08 : 0.95,
    onStarted: () => { if (current()) voiceStatus.value = '正在用本机系统声音试听（仅检查语速与文本）' },
  })
  ownedSpeech = playback
  void playback.result.then(reason => {
    if (!current()) return
    finish()
    if (ownedSpeech !== playback) return
    ownedSpeech = null
    if (reason === 'ended') voiceStatus.value = '试听结束。满意后可生成 AI 角色声线。'
    else if (reason === 'cancelled') voiceStatus.value = '系统试听已停止。'
    else if (reason === 'load-timeout') voiceStatus.value = '系统试听未能开始，请重试。'
    else if (reason === 'play-timeout') voiceStatus.value = '系统试听超时，已停止，请重试。'
    else voiceStatus.value = '系统试听未完成，请重试。'
  })
}

async function generateVoice() {
  if (!viewActive || voiceBusy.value || irodoriBlock.value) return
  const text = voicePlayText.value
  if (!text) { toast.warning('请先准备配音文本'); return }
  const { callOptions, current, finish } = beginOperation('generate')
  voiceStatus.value = '正在生成 AI 角色声线…'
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
    if (status.engineId === 'off') throw new Error('语音朗读已关闭，请先在控制室「语音配置」选择语音引擎。')
    if ((expectedEngine && status.engineId && status.engineId !== expectedEngine)
      || (expectedRevision && status.voiceRevision !== expectedRevision)) {
      throw new Error('语音方式或声线配置已变化，请核对后再生成。')
    }
    if (status.engineId === 'system') {
      finish()
      previewVoice()
      return
    }
    if (expectedVoice && expectedVoice !== voiceChar.value) throw new Error('角色声线配置已变化，请核对声线后重新生成。')
    const blocked = status.engineId === IRODORI_ENGINE && !isLocalStudioHost()
      ? IRODORI_LOCAL_ONLY : irodoriSynthesisIssue(status, voiceChar.value, voiceLang.value)
    if (blocked) throw new Error(blocked)
    const payload: VoiceSynthesisPayload = {
      expectedEngineId: status.engineId, expectedVoiceRevision: status.voiceRevision,
      voice: voiceChar.value, text, language: voiceLang.value, emotion: voiceEmotion.value,
      // 平静使用当前角色主参考音频；不静默替换为温柔声线。
      referenceEmotion: voiceEmotion.value, consistency: 'locked', speed: voiceSpeed.value,
    }
    if (!status.voices[payload.voice]) throw new Error('当前角色还没配置声线，请到控制室「语音配置」完成设置。')
    // 台词已就绪。直接合成可命中音频缓存，也不会为已有日语台词启动翻译。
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
      label: extension === 'bin' ? '下载原文件' : `下载 ${extension.toUpperCase()}`,
    }
    voiceStatus.value = extension === 'bin' ? '未识别配音格式，可下载原文件。' : 'AI 声线已生成，可试听或下载音频。'
    if (queueWaitMs > 0) voiceStatus.value += `（排队 ${Math.round(queueWaitMs / 100) / 10}s）`
    if (extension === 'bin') toast.show('已收到配音文件，格式未知')
    else toast.success('配音已生成')
  } catch (error) {
    if (!current()) return
    if (!statusChecked) statusFailed.value = true
    if (error instanceof ApiClientError && error.code === 'VOICE_ENGINE_CHANGED') {
      await refreshVoiceStatus()
      if (!current()) return
    }
    voiceStatus.value = errorMessage(error, '语音生成失败')
    if (voiceAudioUrl.value) voiceStatus.value += '（下方保留的是上一次的配音。）'
    toast.error(voiceStatus.value)
  } finally { finish() }
}

// Invalidate on user intent, not when the first catalog resolves a provisional default.
function invalidateInput() {
  if (voiceBusy.value) cancelOperation('配音内容或设置已修改，已取消本页请求；后台处理可能仍在继续。')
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
  voiceStatus.value = '语音连接已变化，请刷新核对声线。'
}, { flush: 'sync' })
watch(() => props.suggestedCaption, caption => {
  const nextCaption = caption?.trim() || ''
  // 场景切换时，若当前字幕仍是上一个场景自动填入的内容，就替换成新场景；
  // 用户手动改过字幕后则保留，避免“切场景”覆盖正在编辑的台词。
  const canReplace = !voiceCaption.value.trim() || voiceCaption.value.trim() === lastSuggestedCaption.value
  if (canReplace && nextCaption !== voiceCaption.value.trim()) {
    voiceCaption.value = nextCaption
    voiceScript.value = ''
    clearVoiceAudio()
  }
  lastSuggestedCaption.value = nextCaption
}, { immediate: true })
onMounted(() => { void refreshVoiceStatus() })
function leaveVoiceStudio() {
  viewActive = false; statusRequest++; lifecycle.abort()
  cancelOperation('已停止本页配音请求；后台处理可能仍在继续，可重新生成。')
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
  cancelOperation('字幕已替换，已取消本页请求；后台处理可能仍在继续。')
  stopOwnedSpeech()
  const nextCaption = caption.trim()
  voiceCaption.value = nextCaption
  lastSuggestedCaption.value = nextCaption
  voiceScript.value = ''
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
