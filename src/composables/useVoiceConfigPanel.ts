import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { controlVoiceEngineName } from '@/i18n/controlStatus'
import { IRODORI_ENGINE, isTtsEngine, irodoriRuntimeReady, readIrodoriVoiceSetup, voiceEngineLabels as ENGINE_LABELS } from '@/application/voice/enginePolicy'
import { ApiClientError } from '@/api/client'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { controlApi } from '@/api/controlApi'
import { voiceApi } from '@/api/voiceApi'
import type { InferenceSetupOperation, VoiceSetupOperation } from '@/api/inferenceSetupApi'
import { useOptionalControlContext } from '@/composables/control/useControlContext'
import { isSystemSpeechSupported, playSystemSpeech } from '@/composables/voiceSpeechSynthesis'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { loadChatCharacterProfiles } from '@/utils/chatCardApi'
import type { StudioSelectGroup } from '@/components/ui/StudioSelect.vue'
import type { TtsApiPatch, TtsEngine, VoicePackImportResult, VoiceSetupStatus } from '@/types/api'

function base64ToBlobUrl(base64: string, contentType: string): string {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return URL.createObjectURL(new Blob([bytes], { type: contentType || 'audio/mpeg' }))
}

function fallbackErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export function useVoiceConfigPanel(options?: {
  defaultTargetChar?: string
  onChanged?: () => void
}) {
  const control = useOptionalControlContext()
  const status = control?.status ?? null
  const actions = control?.actions ?? null
  const readError = (error: unknown, fallback: string) => actions ? actions.errorMessage(error, fallback) : fallbackErrorMessage(error, fallback)
  const desktop = getDesktopCapabilities()
  const setupStatus = ref<VoiceSetupStatus | null>(null)
  const setupLoading = ref(false)
  const setupError = ref('')
  const notice = ref('')
  const localError = ref('')
  const saving = ref(false)
  const receiptMissing = ref(false)
  const engineKnown = ref(false)
  const engineUnconfirmed = computed(() => receiptMissing.value || (!engineKnown.value && !(status?.statusLoaded.value && !status.statusError.value)))
  const standaloneEngine = ref<TtsEngine>('system')

  const localEngine = ref<'gpt-sovits-native' | 'gpt-sovits' | 'voxcpm2' | typeof IRODORI_ENGINE>('gpt-sovits-native')
  const apiBaseUrl = ref('')
  const apiKey = ref('')
  const showApiKey = ref(false)
  const clearApiKey = ref(false)
  const apiModel = ref('')
  const apiVoiceNene = ref('')
  const apiVoiceNatsume = ref('')
  const apiDefaultVoice = ref('')
  const apiFormat = ref<'mp3' | 'wav' | 'opus' | 'aac'>('mp3')
  const testRequest = shallowRef<AbortController>()
  const apiTesting = computed(() => !!testRequest.value)
  const apiTestError = ref('')
  const apiTestAudio = shallowRef<{ url: string; kb: number } | null>(null)

  const packFolderPath = ref('')
  const initialTarget = options?.defaultTargetChar?.trim()
  const packTargetChar = ref(
    initialTarget === 'nene' || initialTarget === 'natsume'
      ? initialTarget
      : initialTarget && !initialTarget.startsWith('card-')
        ? `catalog:${initialTarget}`
        : 'auto',
  )
  const packPrompts = ref<{ id: string; refAudioPath: string; text: string }[]>([])
  const packBusy = ref(false)
  const packPreview = ref<VoicePackImportResult | null>(null)
  const removingProfileId = ref('')
  const catalogCharacters = shallowRef<{ id: string; name: string; source?: string }[]>([])
  const systemPreviewBusy = ref<'nene' | 'natsume' | null>(null)

  const currentEngine = computed<TtsEngine>(() => status ? status.ttsEngine.value : standaloneEngine.value)
  const currentEngineLabel = computed(() => controlVoiceEngineName(currentEngine.value))
  const activeModeGroup = computed<'system' | 'openai-tts' | 'local' | 'off'>(() => {
    if (currentEngine.value === 'off' || currentEngine.value === 'system' || currentEngine.value === 'openai-tts') {
      return currentEngine.value
    }
    return 'local'
  })
  const hasSavedApiKey = computed(() => Boolean((setupStatus.value?.ttsApi ?? status?.ttsApi.value)?.hasApiKey))
  const speechSupported = isSystemSpeechSupported()

  watch(currentEngine, value => {
    notice.value = ''
    if (value === 'gpt-sovits-native' || value === 'gpt-sovits' || value === 'voxcpm2' || value === IRODORI_ENGINE) {
      localEngine.value = value
    }
  }, { immediate: true, flush: 'sync' })

  // Initial checks and mode changes can finish while the user edits the API form.
  // Only a receipt for that exact edit may discard the draft (including a new key).
  let apiRevision = 0, savedApiRevision = 0
  watch([apiBaseUrl, apiModel, apiVoiceNene, apiVoiceNatsume, apiDefaultVoice, apiFormat, apiKey, clearApiKey],
    () => { apiRevision++; clearApiTest() }, { flush: 'sync' })
  watch(runtimeResourceIdentity, clearPreviews, { flush: 'sync' })

  function syncApiFields(cfg: NonNullable<VoiceSetupStatus['ttsApi']> | null | undefined) {
    if (!cfg || apiRevision !== savedApiRevision) return
    apiBaseUrl.value = cfg.baseUrl || ''
    apiModel.value = cfg.model || ''
    apiVoiceNene.value = cfg.voiceNene || ''
    apiVoiceNatsume.value = cfg.voiceNatsume || ''
    apiDefaultVoice.value = cfg.defaultVoice || ''
    apiFormat.value = cfg.responseFormat || 'mp3'
    apiKey.value = ''
    clearApiKey.value = false
    savedApiRevision = apiRevision
  }

  let initialSynced = false
  if (status) {
    watch(() => status.ttsApi.value, cfg => {
      if (!initialSynced && cfg) {
        initialSynced = true
        syncApiFields(cfg)
      }
    }, { immediate: true })
  }

  function clearApiTest() {
    testRequest.value?.abort()
    testRequest.value = undefined
    apiTestError.value = ''
    if (apiTestAudio.value) URL.revokeObjectURL(apiTestAudio.value.url)
    apiTestAudio.value = null
  }

  let setupRead: AbortController | undefined
  async function refreshSetup(receipt?: InferenceSetupOperation | VoiceSetupOperation, planVerified = true) {
    if (receipt?.kind === 'prepare-voice-engine') {
      receiptMissing.value = true
      notice.value = ''
      void status?.pollStatus(true)
    }
    setupRead?.abort()
    const read = setupRead = new AbortController()
    const owner = runtimeResourceIdentity()
    setupLoading.value = true
    setupError.value = ''
    try {
      const data = await voiceApi.getSetupStatus({ signal: read.signal })
      if (read.signal.aborted || owner !== runtimeResourceIdentity()) return
      if (receipt && receipt.workspacePath !== data.workspacePath) throw new Error('语音操作属于其他工作区，请切回原目录核对。')
      setupStatus.value = data
      if (receipt?.kind === 'install-native-runner') {
        // A repair only installs runtime files. It must not change the selected
        // engine, overwrite API drafts or claim that voice models are ready.
        const checks = data.checks
        if (receipt.runnerId === 'onnx-runtime' || receipt.runnerId === 'gsv-native') {
          if (!checks.gsvOrtRuntime || (receipt.runnerId === 'gsv-native' && !checks.gsvNativeBin)) {
            setupError.value = '安装已结束，但未检测到所需的 GPT-SoVITS 原生组件。请核对工作区后重试。'
          } else {
            notice.value = checks.gsvNativeReady
              ? '已核验 GPT-SoVITS 执行器、ONNX Runtime 和基础模型。声线和设置未改动，请试听确认。'
              : '已核验 ONNX Runtime。请继续补齐下方列出的 GPT-SoVITS 组件。'
          }
        } else if (!checks.voxcpmNativeBin || !checks.sharedCudaRuntime) {
          setupError.value = '安装已结束，但复查仍未找到原生执行器或共享 CUDA。请核对工作区后重试。'
        } else {
          notice.value = checks.voxcpmMissingModelFiles?.length || !checks.voxcpmBaseModel || !checks.voxcpmAudioVaeSafetensors
            ? '已核验执行器和共享 CUDA。下方列出的模型文件仍需从原生模型包补齐。'
            : '已核验原生执行器和共享 CUDA。声线和设置未改动，请试听确认。'
        }
        return
      }
      if (!isTtsEngine(data.engineId)) throw new Error('未能确认当前语音方式，请刷新。')
      engineKnown.value = true
      if (status) status.ttsEngine.value = data.engineId
      standaloneEngine.value = data.engineId
      if (receiptMissing.value || receipt?.kind === 'prepare-voice-engine') {
        receiptMissing.value = false
        localError.value = ''
        options?.onChanged?.()
      }
      if (receipt?.kind === 'prepare-voice-engine') {
        const checks = data.checks
        const ready = receipt.voiceEngine === 'gpt-sovits-native' ? checks.gsvNativeReady
          : checks.voxcpmNativeBin && checks.sharedCudaRuntime && checks.voxcpmBaseModel
            && checks.voxcpmAudioVaeSafetensors && !checks.voxcpmMissingModelFiles?.length
        if (receipt.voiceEngine !== data.engineId) {
          setupError.value = '语音准备已结束，但当前使用的引擎与请求不一致，请刷新核对。'
        } else if (!ready || !planVerified) {
          setupError.value = '已收到语音准备回执，但尚未核实全部运行环境和声线，请刷新核对。'
        } else {
          notice.value = '已核验并启用「' + ENGINE_LABELS[data.engineId] + '」，请在聊天中试听。'
        }
        return
      }
      syncApiFields(data.ttsApi)
      initialSynced = true
    } catch (error) {
      if (!read.signal.aborted) setupError.value = readError(error, receipt ? '安装结束，语音环境复查失败，请刷新' : '读取语音环境状态失败')
    } finally {
      if (setupRead === read) setupLoading.value = false
    }
  }

  const profileEntries = computed(() => {
    const profiles = setupStatus.value?.profiles ?? {}
    return Object.entries(profiles).map(([id, check]) => {
      const ready = check.configured && (
        localEngine.value === 'gpt-sovits-native'
          ? (Boolean(check.gsvOnnxPresent) || (check.gptWeights.present && check.sovitsWeights.present)) && check.refAudio.present
          : localEngine.value === 'voxcpm2'
            ? check.loraWeights.present && check.loraConfigPresent !== false && check.refAudio.present
            : check.refAudio.present
      )
      const missing = localEngine.value === 'voxcpm2' && !ready && (check.configured || check.loraWeights.path)
        ? [!check.loraWeights.present && 'LoRA 权重', check.loraConfigPresent === false && 'lora_config.json',
            !check.refAudio.present && '参考音频', !check.promptText && '参考文本'].filter(Boolean).join('、')
        : ''
      return {
        id, missing,
        displayName: check.displayName?.trim() || id,
        catalogId: check.catalogId?.trim() || '',
        emotions: check.emotions ?? [],
        configured: check.configured,
        ready,
        builtin: id === 'nene' || id === 'natsume',
        check,
      }
    })
  })

  const packTargetGroups = computed<StudioSelectGroup[]>(() => {
    const groups: StudioSelectGroup[] = [
      {
        label: '自动与默认角色',
        options: [
          { value: 'auto', label: '自动识别（含 profiles.json 或目录名）' },
          { value: 'nene', label: '导入为 绫地宁宁（nene）' },
          { value: 'natsume', label: '导入为 四季夏目（natsume）' },
        ],
      },
    ]
    const extraProfiles = profileEntries.value.filter(item => !item.builtin)
    if (extraProfiles.length) {
      groups.push({
        label: '已配置的额外声线',
        options: extraProfiles.map(item => ({
          value: item.id,
          label: `${item.displayName}（${item.id}）`,
        })),
      })
    }
    if (catalogCharacters.value.length) {
      groups.push({
        label: `项目角色卡（${catalogCharacters.value.length}）`,
        options: catalogCharacters.value.map(item => ({
          value: `catalog:${item.id}`,
          label: item.source ? `${item.name} · ${item.source}（${item.id}）` : `${item.name}（${item.id}）`,
        })),
      })
    }
    return groups
  })

  async function syncAfterVoiceMutation() {
    const tasks: Promise<unknown>[] = [refreshSetup()]
    if (status) tasks.push(status.pollStatus(true))
    await Promise.allSettled(tasks)
    options?.onChanged?.()
  }

  async function reloadIrodoriStatus() {
    const owner = runtimeResourceIdentity()
    await refreshSetup()
    return owner === runtimeResourceIdentity() && !setupError.value && !setupLoading.value ? setupStatus.value ?? undefined : undefined
  }

  async function applyEngine(engine: TtsEngine, extraApi?: TtsApiPatch, imported?: { voices?: VoicePackImportResult['voices'] }) {
    if (saving.value || (packBusy.value && !imported) || removingProfileId.value) return
    const owner = runtimeResourceIdentity()
    const revision = apiRevision
    saving.value = true
    notice.value = ''
    localError.value = ''
    try {
      if (engine === IRODORI_ENGINE) {
        if (!isLocalStudioHost() || extraApi || imported) throw new Error('Irodori 声线只能在本机独立设置。')
        const previous = currentEngine.value
        const fresh = await reloadIrodoriStatus()
        if (owner !== runtimeResourceIdentity()) return
        const check = readIrodoriVoiceSetup(fresh?.irodori)
        if (!fresh || fresh.engineId !== previous || !irodoriRuntimeReady(check)
          || !Object.values(check?.profileCandidates ?? {}).some(profile => profile.enabled && profile.eligible)) {
          localError.value = '尚未核对本机执行器及已启用的日语声线，未切换语音方式。'
          return
        }
      }
      // /api/config replaces the entire voices map. A quick switch must not
      // submit service defaults, unconfirmed drafts or stale voice profiles.
      const result = await controlApi.saveConfig({
        ttsEngine: engine,
        ...(extraApi ? { ttsApi: extraApi } : {}),
        ...(imported?.voices ? { voices: imported.voices } : {}),
      })
      if (owner !== runtimeResourceIdentity()) return
      const confirmed = result.ttsEngine ?? (engine === IRODORI_ENGINE ? undefined : engine)
      if (!isTtsEngine(confirmed)) throw new Error('无效的语音方式回执')
      receiptMissing.value = false
      engineKnown.value = true
      if (status) status.ttsEngine.value = confirmed
      standaloneEngine.value = confirmed
      if (extraApi && confirmed === engine && revision === apiRevision) {
        apiKey.value = ''
        clearApiKey.value = false
        savedApiRevision = apiRevision
      }
      await syncAfterVoiceMutation()
      if (owner !== runtimeResourceIdentity()) return
      if (confirmed !== engine || currentEngine.value !== engine) {
        localError.value = '当前语音方式与请求不一致，请刷新核对。'
        return
      }
      if (engine === IRODORI_ENGINE && (setupError.value || !irodoriRuntimeReady(setupStatus.value?.irodori))) {
        notice.value = '已选择 Irodori，但本机运行状态尚未确认。请重新检查；不会自动换用其他引擎。'
        return
      }
      notice.value = imported
        ? `已导入声线并切换到「${ENGINE_LABELS[engine]}」，无需重启。`
        : `已切换为「${ENGINE_LABELS[engine]}」并立即生效，无需重启。`
      if (extraApi && savedApiRevision !== apiRevision) notice.value += '后续修改尚未保存。'
    } catch (error) {
      if (owner !== runtimeResourceIdentity()) return
      if (error instanceof ApiClientError && error.kind === 'http' && error.responseBody?.ok === false) {
        localError.value = readError(error, '保存语音配置失败')
      } else {
        // A broken connection is not proof that the server rejected the write.
        setupRead?.abort()
        receiptMissing.value = true
        localError.value = '未收到保存回执，请刷新核对当前语音方式。'
      }
      if (imported) {
        localError.value = '声线已导入；' + localError.value
        if (!engineUnconfirmed.value) await syncAfterVoiceMutation()
      }
    } finally {
      saving.value = false
    }
  }

  let systemPreview: ReturnType<typeof playSystemSpeech> | null = null
  function clearPreviews() {
    clearApiTest()
    systemPreview?.cancel()
    systemPreview = null
    systemPreviewBusy.value = null
  }

  function previewSystemCharacter(id: 'nene' | 'natsume') {
    notice.value = ''
    localError.value = ''
    if (!speechSupported) {
      localError.value = '当前浏览器或桌面内核不支持系统朗读。'
      return
    }
    systemPreview?.cancel()
    systemPreviewBusy.value = id
    const text = id === 'nene'
      ? '你好，我是绫地宁宁。现在的系统朗读已经准备好了。'
      : '你好，我是四季夏目。声音和语速都已经调好，可以直接聊天。'
    const speech = playSystemSpeech({
      text,
      voice: id,
      language: 'zh',
      volume: 1,
    })
    systemPreview = speech
    void speech.result.then(reason => {
      if (systemPreview !== speech) return
      systemPreview = null
      systemPreviewBusy.value = null
      if (reason === 'play-error') localError.value = '系统朗读试听失败，请检查系统语音包。'
      if (reason === 'load-timeout' || reason === 'play-timeout') localError.value = '系统朗读试听超时，请检查语音包后重试。'
    })
  }

  function applyApiPreset(preset: 'siliconflow' | 'openai' | 'custom') {
    localError.value = ''
    if (preset === 'siliconflow') {
      apiBaseUrl.value = 'https://api.siliconflow.cn/v1'
      apiModel.value = 'FunAudioLLM/CosyVoice2-0.5B'
      apiVoiceNene.value = 'FunAudioLLM/CosyVoice2-0.5B:anna'
      apiVoiceNatsume.value = 'FunAudioLLM/CosyVoice2-0.5B:bella'
      apiDefaultVoice.value = 'FunAudioLLM/CosyVoice2-0.5B:anna'
      apiFormat.value = 'mp3'
    } else if (preset === 'openai') {
      apiBaseUrl.value = 'https://api.openai.com/v1'
      apiModel.value = 'gpt-4o-mini-tts'
      apiVoiceNene.value = 'nova'
      apiVoiceNatsume.value = 'shimmer'
      apiDefaultVoice.value = 'alloy'
      apiFormat.value = 'mp3'
    } else {
      apiBaseUrl.value = ''
      apiModel.value = ''
      apiVoiceNene.value = ''
      apiVoiceNatsume.value = ''
      apiDefaultVoice.value = ''
    }
  }

  function collectApiPatch(): TtsApiPatch {
    return {
      baseUrl: apiBaseUrl.value.trim(),
      ...(apiKey.value.trim() ? { apiKey: apiKey.value.trim() } : {}),
      ...(clearApiKey.value ? { clearApiKey: true } : {}),
      model: apiModel.value.trim(),
      voiceNene: apiVoiceNene.value.trim(),
      voiceNatsume: apiVoiceNatsume.value.trim(),
      defaultVoice: apiDefaultVoice.value.trim(),
      responseFormat: apiFormat.value,
    }
  }

  async function saveOpenAiTts() {
    if (apiTesting.value) return
    if (!apiBaseUrl.value.trim() || !apiModel.value.trim()) {
      localError.value = '请填写语音接口地址（Base URL）和模型名称。'
      return
    }
    await applyEngine('openai-tts', collectApiPatch())
  }

  async function testOpenAiTts() {
    if (saving.value || apiTesting.value) return
    clearApiTest()
    if (!apiBaseUrl.value.trim() || !apiModel.value.trim()) {
      apiTestError.value = '试听前请先填写接口地址与模型名称。'
      return
    }
    const request = testRequest.value = new AbortController()
    try {
      const result = await voiceApi.testApi({
        ...collectApiPatch(),
        voice: apiVoiceNene.value.trim() || apiDefaultVoice.value.trim() || 'alloy',
        text: '你好，这是一段云端语音接口试听，听到这句话说明接口连接正常。',
      }, { signal: request.signal })
      if (request.signal.aborted) return
      apiTestAudio.value = {
        url: base64ToBlobUrl(result.audioBase64, result.contentType),
        kb: Math.max(1, Math.round(result.bytes / 1024)),
      }
    } catch (error) {
      if (!request.signal.aborted) apiTestError.value = readError(error, '云端语音接口测试失败')
    } finally {
      if (testRequest.value === request) testRequest.value = undefined
    }
  }

  let packRevision = 0
  watch([packFolderPath, packTargetChar, runtimeResourceIdentity, () => resolveImportTarget().characterId], () => {
    packRevision++
    if (packPreview.value && !packPreview.value.applied) notice.value = ''
    packPreview.value = null
    packPrompts.value = []
  }, { flush: 'sync' })

  // One folder can contain several speakers. Keep a draft on a retry only
  // while both the speaker and the exact reference recording still match.
  function showPackPreview(result: VoicePackImportResult, applying: boolean) {
    const entries = Object.entries(result.voices)
    if (!entries.length) throw new Error('没有收到可识别的声线，请重新预览目录。')
    const previous = new Map(packPrompts.value.map(row => [row.id, row]))
    packPreview.value = result
    packPrompts.value = entries.flatMap(([id, profile]) => {
      const refAudioPath = profile?.refAudioPath
      if (!refAudioPath?.trim() || profile?.promptText?.trim()) return []
      const draft = previous.get(id)
      return [draft?.refAudioPath === refAudioPath ? draft : { id, refAudioPath, text: '' }]
    })
    if (applying && [...previous.values()].some(row => row.text.trim() && result.voices[row.id]?.refAudioPath !== row.refAudioPath)) {
      throw new Error('参考音频已变更，请核对新预览并重新填写对应台词。')
    }
  }

  async function pickPackFolder() {
    if (!desktop?.pickWorkspace) return
    const revision = packRevision
    try {
      const picked = await desktop.pickWorkspace(packFolderPath.value || setupStatus.value?.workspacePath)
      if (picked && revision === packRevision) {
        packFolderPath.value = picked
        await scanOrApplyPack(false)
      }
    } catch (error) {
      localError.value = readError(error, '打开文件夹选择器失败')
    }
  }

  function resolveImportTarget(): { characterId?: string; displayName?: string; catalogId?: string } {
    const selected = packTargetChar.value
    if (selected === 'auto') return {}
    if (selected.startsWith('catalog:')) {
      const catalogId = selected.slice('catalog:'.length)
      const entry = catalogCharacters.value.find(item => item.id === catalogId)
      const matched = profileEntries.value.find(item => item.id === catalogId || item.catalogId === catalogId)
      return {
        characterId: matched?.id ?? catalogId,
        displayName: entry?.name || matched?.displayName || catalogId,
        catalogId,
      }
    }
    const existing = profileEntries.value.find(item => item.id === selected)
    return {
      characterId: selected,
      ...(existing?.displayName ? { displayName: existing.displayName } : {}),
      ...(existing?.catalogId ? { catalogId: existing.catalogId } : {}),
    }
  }

  async function scanOrApplyPack(apply: boolean) {
    if (packBusy.value || saving.value || removingProfileId.value || localEngine.value === IRODORI_ENGINE) return
    const owner = runtimeResourceIdentity()
    const engine = localEngine.value
    const revision = packRevision
    const stale = () => revision !== packRevision || owner !== runtimeResourceIdentity()
    const folderPath = packFolderPath.value.trim()
    if (!folderPath) {
      localError.value = '请先选择或输入语音包所在文件夹路径。'
      return
    }
    let importState: 'scanning' | 'submitted' | 'applied' = 'scanning'
    packBusy.value = true
    localError.value = ''
    notice.value = ''
    try {
      const request = { folderPath, ...resolveImportTarget() }
      const preview = packPreview.value
      // Import merges fields. A missing transcript must not silently inherit
      // text from a different recording, even for a direct (no preview) import.
      const legacyRescan = preview && !preview.previewId && Object.keys(preview.voices).some(id => setupStatus.value?.profiles[id]?.promptText)
      if (!apply || !preview || preview.applied || legacyRescan) {
        const scan = await voiceApi.importPack({ ...request, apply: false })
        if (stale()) return
        showPackPreview(scan, apply)
        if (!apply) {
          notice.value = `已识别 ${scan.detectedFiles.length} 个语音文件，确认后点击「导入并启用」。`
          return
        }
      }

      const blank = packPrompts.value.filter(row => !row.text.trim())
      if (blank.length) {
        const { voices } = await controlApi.savedVoiceProfiles()
        if (stale()) return
        const conflict = blank.find(({ id, refAudioPath }) =>
          voices[id]?.promptText?.trim() && voices[id]?.refAudioPath !== refAudioPath)
        if (conflict) throw new Error(`请先为「${conflict.id}」的新参考音频补填台词，原声线未改动。`)
      }

      const previewId = packPreview.value?.previewId
      const prompts = Object.fromEntries(packPrompts.value
        .filter(row => row.text.trim()).map(row => [row.id, row.text.trim()]))
      importState = 'submitted'
      const result = await voiceApi.importPack({
        ...request, apply: true,
        ...(previewId ? { expectedPreviewId: previewId, promptOverrides: prompts } : {}),
      })
      if (stale()) return
      if (!result.applied) throw new Error('语音包尚未确认导入，请刷新核对。')
      importState = 'applied'
      if (previewId && (result.previewId !== previewId ||
        Object.entries(prompts).some(([id, text]) => result.voices[id]?.promptText !== text))) {
        throw new Error('台词或语音包回执不一致，请刷新核对。')
      }
      showPackPreview(result, true)
      // Only older runtimes need the separate transcript save. A reviewed
      // import committed the speaker and its transcript in one operation.
      let voices: VoicePackImportResult['voices'] | undefined
      for (const { id, refAudioPath, text } of packPrompts.value) {
        if (previewId || !text.trim()) continue
        voices ??= (await controlApi.savedVoiceProfiles()).voices
        if (stale()) return
        const saved = voices[id]
        if (!saved || saved.refAudioPath !== refAudioPath) throw new Error('声线已变更，未补写台词，请刷新核对。')
        voices[id] = { ...saved, promptText: text.trim(), promptLang: saved.promptLang || 'ja' }
      }
      await applyEngine(engine, undefined, { voices })
      if (!stale() && notice.value && !setupError.value && !localError.value &&
        packPrompts.value.some(row => !row.text.trim() && setupStatus.value?.profiles[row.id]?.configured === false)) {
        notice.value += '部分参考音频仍缺台词，请补填后重新导入对应声线。'
      }
    } catch (error) {
      if (stale()) return
      const rejected = error instanceof ApiClientError && error.kind === 'http' && error.responseBody?.ok === false
      if (importState === 'submitted' && !rejected) {
        localError.value = '未收到声线导入回执，未切换引擎。请核对下方声线状态，重试前重新预览目录。'
        await syncAfterVoiceMutation()
        return
      }
      const message = readError(error, apply ? '导入语音包失败' : '扫描语音包失败')
      localError.value = importState === 'applied' ? '已收到声线导入回执，启用未完成。' + message : message
      if (importState === 'applied') await syncAfterVoiceMutation()
    } finally {
      packBusy.value = false
    }
  }

  async function removeVoiceProfile(id: string) {
    if (removingProfileId.value || saving.value || packBusy.value || localEngine.value === IRODORI_ENGINE) return
    removingProfileId.value = id
    localError.value = ''
    notice.value = ''
    try {
      await voiceApi.removeProfile(id)
      await syncAfterVoiceMutation()
      notice.value = `已移除声线「${id}」，不会删除本地权重文件。`
    } catch (error) {
      localError.value = readError(error, '移除声线失败')
    } finally {
      removingProfileId.value = ''
    }
  }

  watch(runtimeResourceIdentity, () => {
    setupStatus.value = null
    receiptMissing.value = true
    notice.value = ''
    void refreshSetup()
  }, { flush: 'sync' })

  onMounted(() => {
    void refreshSetup()
    void loadChatCharacterProfiles().then(rows => {
      catalogCharacters.value = rows
        .map(row => ({
          id: typeof row.id === 'string' ? row.id : '',
          name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : String(row.id || ''),
          source: typeof row.franchise === 'string' && row.franchise.trim()
            ? row.franchise.trim()
            : typeof row.source === 'string' ? row.source.trim() : undefined,
        }))
        .filter(item => item.id && item.id !== 'nene' && item.id !== 'natsume')
    }).catch(() => {})
  })
  onUnmounted(() => {
    setupRead?.abort()
    clearPreviews()
  })

  return {
    status, actions, desktop, setupStatus, setupLoading, setupError, notice, localError, saving,
    currentEngine, currentEngineLabel, engineUnconfirmed, activeModeGroup, localEngine, speechSupported, systemPreviewBusy,
    apiBaseUrl, apiKey, showApiKey, clearApiKey, apiModel, apiVoiceNene, apiVoiceNatsume, apiDefaultVoice,
    apiFormat, hasSavedApiKey, apiTesting, apiTestAudio, apiTestError, clearPreviews,
    packFolderPath, packTargetChar, packTargetGroups, packPrompts, packBusy, packPreview,
    profileEntries, removingProfileId,
    refreshSetup, reloadIrodoriStatus, syncAfterVoiceMutation, applyEngine, previewSystemCharacter, applyApiPreset, saveOpenAiTts, testOpenAiTts,
    pickPackFolder, scanOrApplyPack, removeVoiceProfile,
  }
}
