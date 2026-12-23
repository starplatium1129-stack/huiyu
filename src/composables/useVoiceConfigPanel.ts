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
import { tComposablesVoice } from '@/i18n/composablesVoice'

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
      if (receipt && receipt.workspacePath !== data.workspacePath) throw new Error(tComposablesVoice('vcpOtherWorkspace'))
      setupStatus.value = data
      if (receipt?.kind === 'install-native-runner') {
        // A repair only installs runtime files. It must not change the selected
        // engine, overwrite API drafts or claim that voice models are ready.
        const checks = data.checks
        if (receipt.runnerId === 'onnx-runtime' || receipt.runnerId === 'gsv-native') {
          if (!checks.gsvOrtRuntime || (receipt.runnerId === 'gsv-native' && !checks.gsvNativeBin)) {
            setupError.value = tComposablesVoice('vcpGsvMissing')
          } else {
            notice.value = checks.gsvNativeReady
              ? tComposablesVoice('vcpGsvVerified')
              : tComposablesVoice('vcpOnnxOnlyVerified')
          }
        } else if (!checks.voxcpmNativeBin || !checks.sharedCudaRuntime) {
          setupError.value = tComposablesVoice('vcpNativeRunnerMissing')
        } else {
          notice.value = checks.voxcpmMissingModelFiles?.length || !checks.voxcpmBaseModel || !checks.voxcpmAudioVaeSafetensors
            ? tComposablesVoice('vcpRunnerNeedModels')
            : tComposablesVoice('vcpNativeVerified')
        }
        return
      }
      if (!isTtsEngine(data.engineId)) throw new Error(tComposablesVoice('vcpConfirmEngineFailed'))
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
          setupError.value = tComposablesVoice('vcpPrepMismatch')
        } else if (!ready || !planVerified) {
          setupError.value = tComposablesVoice('vcpPrepPartial')
        } else {
          notice.value = tComposablesVoice('vcpPrepEnabled', { engine: ENGINE_LABELS[data.engineId] })
        }
        return
      }
      syncApiFields(data.ttsApi)
      initialSynced = true
    } catch (error) {
      if (!read.signal.aborted) setupError.value = readError(error, receipt ? tComposablesVoice('vcpRecheckFailed') : tComposablesVoice('vcpReadStatusFailed'))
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
        ? [!check.loraWeights.present && tComposablesVoice('vcpLoraWeights'), check.loraConfigPresent === false && 'lora_config.json',
            !check.refAudio.present && tComposablesVoice('vcpRefAudio'), !check.promptText && tComposablesVoice('vcpRefText')].filter(Boolean).join('、')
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
        label: tComposablesVoice('vcpGroupDefault'),
        options: [
          { value: 'auto', label: tComposablesVoice('vcpTargetAuto') },
          { value: 'nene', label: tComposablesVoice('vcpTargetNene') },
          { value: 'natsume', label: tComposablesVoice('vcpTargetNatsume') },
        ],
      },
    ]
    const extraProfiles = profileEntries.value.filter(item => !item.builtin)
    if (extraProfiles.length) {
      groups.push({
        label: tComposablesVoice('vcpGroupExtra'),
        options: extraProfiles.map(item => ({
          value: item.id,
          label: `${item.displayName}（${item.id}）`,
        })),
      })
    }
    if (catalogCharacters.value.length) {
      groups.push({
        label: tComposablesVoice('vcpGroupCatalog', { count: catalogCharacters.value.length }),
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
        if (!isLocalStudioHost() || extraApi || imported) throw new Error(tComposablesVoice('vcpIrodoriLocalOnly'))
        const previous = currentEngine.value
        const fresh = await reloadIrodoriStatus()
        if (owner !== runtimeResourceIdentity()) return
        const check = readIrodoriVoiceSetup(fresh?.irodori)
        if (!fresh || fresh.engineId !== previous || !irodoriRuntimeReady(check)
          || !Object.values(check?.profileCandidates ?? {}).some(profile => profile.enabled && profile.eligible)) {
          localError.value = tComposablesVoice('vcpLocalNotVerified')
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
      if (!isTtsEngine(confirmed)) throw new Error(tComposablesVoice('vcpInvalidReceipt'))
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
        localError.value = tComposablesVoice('vcpModeMismatch')
        return
      }
      if (engine === IRODORI_ENGINE && (setupError.value || !irodoriRuntimeReady(setupStatus.value?.irodori))) {
        notice.value = tComposablesVoice('vcpIrodoriUnconfirmed')
        return
      }
      notice.value = imported
        ? tComposablesVoice('vcpImportedAndSwitched', { engine: ENGINE_LABELS[engine] })
        : tComposablesVoice('vcpSwitchedImmediate', { engine: ENGINE_LABELS[engine] })
      if (extraApi && savedApiRevision !== apiRevision) notice.value += tComposablesVoice('vcpUnsavedChanges')
    } catch (error) {
      if (owner !== runtimeResourceIdentity()) return
      if (error instanceof ApiClientError && error.kind === 'http' && error.responseBody?.ok === false) {
        localError.value = readError(error, tComposablesVoice('vcpSaveFailed'))
      } else {
        // A broken connection is not proof that the server rejected the write.
        setupRead?.abort()
        receiptMissing.value = true
        localError.value = tComposablesVoice('vcpNoSaveReceipt')
      }
      if (imported) {
        localError.value = tComposablesVoice('vcpImportedWithError', { error: localError.value })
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
      localError.value = tComposablesVoice('vcpSystemSpeechUnsupported')
      return
    }
    systemPreview?.cancel()
    systemPreviewBusy.value = id
    const text = id === 'nene'
      // i18n-ignore: Chinese system TTS test utterance (language: 'zh')
      ? '你好，我是绫地宁宁。现在的系统朗读已经准备好了。'
      // i18n-ignore: Chinese system TTS test utterance (language: 'zh')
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
      if (reason === 'play-error') localError.value = tComposablesVoice('vcpSystemPreviewError')
      if (reason === 'load-timeout' || reason === 'play-timeout') localError.value = tComposablesVoice('vcpSystemPreviewTimeout')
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
      localError.value = tComposablesVoice('vcpApiMissingFields')
      return
    }
    await applyEngine('openai-tts', collectApiPatch())
  }

  async function testOpenAiTts() {
    if (saving.value || apiTesting.value) return
    clearApiTest()
    if (!apiBaseUrl.value.trim() || !apiModel.value.trim()) {
      apiTestError.value = tComposablesVoice('vcpApiTestMissingFields')
      return
    }
    const request = testRequest.value = new AbortController()
    try {
      const result = await voiceApi.testApi({
        ...collectApiPatch(),
        voice: apiVoiceNene.value.trim() || apiDefaultVoice.value.trim() || 'alloy',
        text: tComposablesVoice('vcpApiTestUtterance'),
      }, { signal: request.signal })
      if (request.signal.aborted) return
      apiTestAudio.value = {
        url: base64ToBlobUrl(result.audioBase64, result.contentType),
        kb: Math.max(1, Math.round(result.bytes / 1024)),
      }
    } catch (error) {
      if (!request.signal.aborted) apiTestError.value = readError(error, tComposablesVoice('vcpApiTestFailed'))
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
    if (!entries.length) throw new Error(tComposablesVoice('vcpNoRecognizedProfiles'))
    const previous = new Map(packPrompts.value.map(row => [row.id, row]))
    packPreview.value = result
    packPrompts.value = entries.flatMap(([id, profile]) => {
      const refAudioPath = profile?.refAudioPath
      if (!refAudioPath?.trim() || profile?.promptText?.trim()) return []
      const draft = previous.get(id)
      return [draft?.refAudioPath === refAudioPath ? draft : { id, refAudioPath, text: '' }]
    })
    if (applying && [...previous.values()].some(row => row.text.trim() && result.voices[row.id]?.refAudioPath !== row.refAudioPath)) {
      throw new Error(tComposablesVoice('vcpRefAudioChanged'))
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
      localError.value = readError(error, tComposablesVoice('vcpFolderPickerFailed'))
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
      localError.value = tComposablesVoice('vcpPackPathRequired')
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
          notice.value = tComposablesVoice('vcpScannedCount', { count: scan.detectedFiles.length })
          return
        }
      }

      const blank = packPrompts.value.filter(row => !row.text.trim())
      if (blank.length) {
        const { voices } = await controlApi.savedVoiceProfiles()
        if (stale()) return
        const conflict = blank.find(({ id, refAudioPath }) =>
          voices[id]?.promptText?.trim() && voices[id]?.refAudioPath !== refAudioPath)
        if (conflict) throw new Error(tComposablesVoice('vcpMissingTranscript', { id: conflict.id }))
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
      if (!result.applied) throw new Error(tComposablesVoice('vcpPackUnconfirmed'))
      importState = 'applied'
      if (previewId && (result.previewId !== previewId ||
        Object.entries(prompts).some(([id, text]) => result.voices[id]?.promptText !== text))) {
        throw new Error(tComposablesVoice('vcpPackMismatch'))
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
        if (!saved || saved.refAudioPath !== refAudioPath) throw new Error(tComposablesVoice('vcpProfileChanged'))
        voices[id] = { ...saved, promptText: text.trim(), promptLang: saved.promptLang || 'ja' }
      }
      await applyEngine(engine, undefined, { voices })
      if (!stale() && notice.value && !setupError.value && !localError.value &&
        packPrompts.value.some(row => !row.text.trim() && setupStatus.value?.profiles[row.id]?.configured === false)) {
        notice.value += tComposablesVoice('vcpSomeMissingTranscript')
      }
    } catch (error) {
      if (stale()) return
      const rejected = error instanceof ApiClientError && error.kind === 'http' && error.responseBody?.ok === false
      if (importState === 'submitted' && !rejected) {
        localError.value = tComposablesVoice('vcpNoImportReceipt')
        await syncAfterVoiceMutation()
        return
      }
      const message = readError(error, apply ? tComposablesVoice('vcpImportPackFailed') : tComposablesVoice('vcpScanPackFailed'))
      localError.value = importState === 'applied' ? tComposablesVoice('vcpImportedEnableFailed', { message }) : message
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
      notice.value = tComposablesVoice('vcpProfileRemoved', { id })
    } catch (error) {
      localError.value = readError(error, tComposablesVoice('vcpRemoveProfileFailed'))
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
