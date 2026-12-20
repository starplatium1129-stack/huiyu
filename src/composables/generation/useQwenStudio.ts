import { drawingDraftStatusText as draftText } from '@/i18n/drawingDraftStatus'
import { buildDirectImageRequest, directImageEngines } from '@/application/engines/directImageRequest'
import { computed, onScopeDispose, reactive, ref, shallowRef, watch } from 'vue'
import { qwenStatus, uploadQwenImage, readQwenTaskInput, mossStatusWithRuntime, releaseVoiceForMoss } from '@/api/directModelApi'
import { MOSS_MODEL_ID, MOSS_DEFAULT_ACCELERATION, MOSS_DEFAULT_FLEX_WINDOW, MOSS_SAMPLING, mossSamplingDefaults, qwenModels, qwenFixedSampling, qwenSteps, qwenStandardSteps,
  isMossAcceleration, isMossMemoryMode, isMossSampler, validMossSpectrumFlexWindow, type DirectImageModelStatus, type MossAcceleration, type MossMemoryMode, type MossRuntimeStatus, type MossSampler } from '@/config/directImageModels'
import { effectiveMossTextPrecision, effectiveMossWeightPrecision } from '@/application/artwork/mossArtworkMetadata'
import { MOSS_NEGATIVE, MOSS_REALSKIN_NEGATIVE, mossDefaultNegative } from '@/utils/mossPrompt'
import { createImageTaskArchiver, imageTaskArtworkId, settledCanvasResult, useImageTaskSession } from '@/composables/tasks/useImageTaskSession'
import { runtimeTasks } from '@/stores/runtimeTaskState'
import { taskMessage, imageTaskSettled as terminal, imageTaskMessage, imageTaskProgress, fetchImageTaskResult, type ImageTask } from '@/api/runtimeTasks'
import { MOSS_REQUEST_DRAFT_KEY, QWEN_REQUEST_DRAFT_KEY, QWEN_EDITOR_REQUEST_DRAFT_KEY } from '@/utils/storageKeys'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { onRuntimeChange } from '@/platform/desktop/connection'
import {
  inspectDrawingImage, drawingInputSize, prepareDrawingImage, type DrawingImage, downloadDrawingPng,
} from '@/utils/drawingImage'
import { createQwenDraftStorage, qwenParentId, type QwenDraftState } from '@/storage/qwenStudioDraft'
import { directModelSlot, readDirectModelMemory, saveDirectModelMemory, type DirectModelMemory } from '@/storage/directModelMemory'
import { artworkRepository } from '@/storage/artworkRepository'
import { usePromptHistoryStore } from '@/stores/promptHistoryStore'

const message = (cause: unknown) => cause instanceof Error && cause.message.trim() ? cause.message : '操作未完成，请重试'
export function useQwenStudio(mode: 'qwen' | 'moss' = 'qwen', editor = false) {
  const moss = mode === 'moss'
  const { family, label, modelOptions, alignment, maxSize } = directImageEngines[mode]
  const slot = editor ? QWEN_EDITOR_REQUEST_DRAFT_KEY : moss ? MOSS_REQUEST_DRAFT_KEY : QWEN_REQUEST_DRAFT_KEY
  const form = reactive({ modelId: moss ? MOSS_MODEL_ID : 'qwen-image-2.1-turbo', prompt: '', negative: moss ? MOSS_NEGATIVE : '',
    width: moss ? 768 : 1024, height: moss ? 1280 : 1024, steps: moss ? MOSS_SAMPLING.euler.steps : qwenStandardSteps, cfg: moss ? MOSS_SAMPLING.euler.cfg : 4, seed: 0,
    mossSampler: 'euler' as MossSampler,
    mossAcceleration: MOSS_DEFAULT_ACCELERATION as MossAcceleration, mossMemoryMode: 'auto' as MossMemoryMode, mossTextPrecision: 'auto' as 'auto' | 'bf16' | 'fp8' | 'int8', mossCompile: false,
    mossSpectrumFlexWindow: MOSS_DEFAULT_FLEX_WINDOW,
    mossWeightPrecision: 'auto' as 'auto' | 'fp16' | 'int8', ...(moss ? { mossLayout: '', mossLayoutContext: undefined as string | undefined, mossUseTaskPrompt: false } : {}) })
  const randomSeed = ref(true), resize = ref(false), source = shallowRef<DrawingImage | null>(null), sourceUrl = ref('')
  const references = shallowRef<{ id: string; image: DrawingImage; url: string }[]>([])
  const restoredInputMissing = ref(false), parentId = ref<string | number | null>(null)
  const draftState = shallowRef<
    | { key: 'savingDraft' | 'savedDraft' | 'pendingDraft' | 'restoredDraft' | 'savedRecovery' | 'pendingRecovery' }
    | { key: 'failedDraft'; reason: string }
  >()
  const draftSaved = computed(() => draftState.value?.key === 'savedDraft')
  const draftStatus = computed(() => {
    const state = draftState.value
    return !state ? '' : state.key === 'failedDraft' ? draftText(state.key, { reason: state.reason }) : draftText(state.key)
  })
  const draftFailed = ref(false), draftRecoveryNeeded = ref(false), draftRecoveryError = ref('')
  const draftStorage = createQwenDraftStorage(mode, editor)
  const memoryCache = new Map<string, DirectModelMemory>()
  let draftTimer: ReturnType<typeof setTimeout> | undefined, draftActive = false, draftVersion = 0, reconcilingMemory = false
  let trackedModelId = form.modelId
  function snapshotDirectMemory(): DirectModelMemory {
    return {
      width: form.width,
      height: form.height,
      steps: form.steps,
      cfg: form.cfg,
      ...(moss
        ? {
            mossAcceleration: form.mossAcceleration,
            mossMemoryMode: form.mossMemoryMode,
            mossSpectrumFlexWindow: form.mossSpectrumFlexWindow,
            mossWeightPrecision: form.mossWeightPrecision,
            mossTextPrecision: form.mossTextPrecision,
            mossCompile: form.mossCompile,
          }
        : {}),
    }
  }
  function rememberDirectSlot(modelId = form.modelId, sampler: MossSampler = form.mossSampler, persist = true) {
    if (!modelId) return
    const snapshot = snapshotDirectMemory()
    memoryCache.set(directModelSlot(mode, modelId, sampler), snapshot)
    if (persist) void saveDirectModelMemory(mode, modelId, sampler, snapshot)
  }
  function loadDirectSlot(modelId: string, sampler: MossSampler): DirectModelMemory | null {
    const key = directModelSlot(mode, modelId, sampler)
    const cached = memoryCache.get(key)
    if (cached) return cached
    const stored = readDirectModelMemory(mode, modelId, sampler)
    if (stored) memoryCache.set(key, stored)
    return stored
  }
  function fitDirectDimension(value: number) {
    return Math.max(512, Math.min(maxSize, Math.round(value / alignment) * alignment))
  }
  function applyDirectSlot(modelId: string, sampler: MossSampler) {
    const remembered = loadDirectSlot(modelId, sampler)
    const targetModel = models.value.find(item => item.id === modelId)
    reconcilingMemory = true
    try {
      // Presets only remember sampling controls. Move the built-in prompt with
      // the model, but keep custom exclusions (including an intentional blank).
      if (moss) {
        const negative = form.negative.trim()
        if (negative === MOSS_NEGATIVE || negative === MOSS_REALSKIN_NEGATIVE) form.negative = mossDefaultNegative(modelId)
      }
      if (remembered) {
        form.width = fitDirectDimension(remembered.width)
        form.height = fitDirectDimension(remembered.height)
        form.steps = remembered.steps
        form.cfg = remembered.cfg
        if (moss) {
          const desiredAcc = remembered.mossAcceleration ?? (sampler === 'euler' && targetModel?.mossSpectrum ? MOSS_DEFAULT_ACCELERATION : 'off')
          form.mossAcceleration = desiredAcc === 'spectrum' && targetModel && !targetModel.mossSpectrum
            ? 'off'
            : desiredAcc === 'spectrum-adaptive' && targetModel && !targetModel.mossAdaptiveSpectrum
              ? (targetModel.mossSpectrum ? 'spectrum' : 'off')
              : desiredAcc
          form.mossSpectrumFlexWindow = remembered.mossSpectrumFlexWindow ?? MOSS_DEFAULT_FLEX_WINDOW
          form.mossMemoryMode = isMossMemoryMode(remembered.mossMemoryMode) ? remembered.mossMemoryMode : 'auto'
          const desiredWeight = remembered.mossWeightPrecision ?? 'auto'
          form.mossWeightPrecision = desiredWeight === 'fp16' && targetModel && !targetModel.mossFp16Ready
            || desiredWeight === 'int8' && targetModel && !targetModel.mossInt8Ready
            ? 'auto'
            : desiredWeight
          const desiredText = remembered.mossTextPrecision ?? 'auto'
          form.mossTextPrecision = desiredText === 'bf16' && targetModel?.mossTextBf16Ready === false
            || desiredText === 'fp8' && targetModel && !targetModel.mossFp8
            || desiredText === 'int8' && targetModel && !targetModel.mossTextInt8Ready
            ? 'auto'
            : desiredText
          form.mossCompile = Boolean(remembered.mossCompile && (!targetModel || targetModel.mossCompile))
        }
        return
      }
      if (moss) {
        Object.assign(form, mossSamplingDefaults(modelId, sampler), {
          mossAcceleration: sampler === 'euler' && (targetModel ? targetModel.mossSpectrum : true) ? MOSS_DEFAULT_ACCELERATION : 'off',
          mossSpectrumFlexWindow: MOSS_DEFAULT_FLEX_WINDOW,
        })
      } else if (!qwenFixedSampling(modelId)) {
        form.steps = qwenSteps(modelId)
        form.cfg = 4
      }
    } finally {
      reconcilingMemory = false
    }
  }
  function resetModelDefaults() {
    if (locked.value) return false
    reconcilingMemory = true
    try {
      if (moss) {
        const sampler = form.mossSampler
        Object.assign(form, mossSamplingDefaults(form.modelId, sampler), {
          width: 768,
          height: 1280,
          negative: mossDefaultNegative(form.modelId),
          mossAcceleration: sampler === 'euler' && (selected.value ? selected.value.mossSpectrum : true) ? MOSS_DEFAULT_ACCELERATION : 'off',
          mossMemoryMode: 'auto',
          mossSpectrumFlexWindow: MOSS_DEFAULT_FLEX_WINDOW,
          mossWeightPrecision: 'auto',
          mossTextPrecision: 'auto',
          mossCompile: false,
        })
      } else {
        Object.assign(form, {
          width: 1024,
          height: 1024,
          steps: qwenSteps(form.modelId),
          cfg: 4,
        })
      }
    } finally {
      reconcilingMemory = false
    }
    rememberDirectSlot(form.modelId, form.mossSampler, true)
    notice.value = moss
      ? `已恢复 ${form.mossSampler === 'er-sde' ? 'ER-SDE' : 'Euler'} 的推荐参数`
      : '已恢复当前模型的推荐参数'
    return true
  }
  // A failed status read must not erase the only link to a saved result on autosave.
  const pendingDraftResult = ref<string | null>(null)
  // While another MOSS request owns the session, the draft can still point to
  // the last displayed PNG. Do not replace it with a running or cancelled job.
  let previousMossResult: string | null = null
  const draftResultTaskId = () => result.value?.taskId || previousMossResult || task.value?.taskId || pendingDraftResult.value
  const persistDraft = async () => {
    clearTimeout(draftTimer)
    if (!draftActive || sourceChanged.value) return false
    // Concurrent saves of unchanged inputs confirm the same revision.
    // Only the input watcher invalidates an in-flight snapshot.
    const version = draftVersion
    draftState.value = { key: 'savingDraft' }
    try {
      await draftStorage.save({ form: { ...form }, randomSeed: randomSeed.value, resize: resize.value, parentId: parentId.value,
        resultTaskId: draftResultTaskId(), source: source.value, references: references.value.map(value => ({ id: value.id, image: value.image })) })
      rememberDirectSlot(form.modelId, form.mossSampler, true)
      if (version === draftVersion) { draftFailed.value = false; draftState.value = { key: 'savedDraft' } }
      return version === draftVersion && !lifetime.signal.aborted
    } catch (cause) {
      if (version === draftVersion) { draftFailed.value = true; draftState.value = { key: 'failedDraft', reason: message(cause) } }
      return false
    }
  }
  const models = shallowRef<DirectImageModelStatus[]>([]), mossRuntime = shallowRef<MossRuntimeStatus | null>(null), releasingVoice = ref(false), checking = ref(false), modelsChecked = ref(false), ready = ref(false), initializing = ref(false), statusError = ref('')
  const result = shallowRef<ImageTask | null>(null), resultBlob = shallowRef<Blob | null>(null), resultUrl = ref('')
  const resultReadFailed = ref(false)
  const busy = ref(false), importing = ref(false), observing = ref(false), cancelling = ref(false), saving = ref(false), saved = ref(false)
  const error = ref(''), notice = ref(''), sourceChanged = ref(false)
  const lifetime = new AbortController(), owner = imageMediaSession()
  let cancelled = false
  const invalidateSource = () => { if (imageMediaSession() !== owner) sourceChanged.value = true }
  // Workspace and connection publications are not Vue refs; reconnect cannot revive this visit.
  const stopRuntime = onRuntimeChange(invalidateSource)
  watch(imageMediaSession, invalidateSource, { flush: 'sync' })
  const check = () => {
    lifetime.signal.throwIfAborted()
    if (sourceChanged.value || imageMediaSession() !== owner) throw new Error('工作区或运行时连接已变化，请重新打开页面；原任务仍保留在任务中心')
  }
  const session = useImageTaskSession({ slot, family: mode, kinds: [mode], signal: lifetime.signal, check, validate: validateTask })
  const archiveImage = createImageTaskArchiver(check, lifetime.signal)
  const { task, request, unresolved, accept, release: releaseRequest } = session
  watch(() => form.modelId, (next, previous) => {
    const oldModelId = previous || trackedModelId
    trackedModelId = next
    if (!ready.value || reconcilingMemory || !oldModelId || !next || next === oldModelId) return
    rememberDirectSlot(oldModelId, form.mossSampler, true)
    applyDirectSlot(next, form.mossSampler)
  }, { flush: 'sync' })
  watch([form, randomSeed, resize, source, references, parentId, result], () => {
    if (!draftActive) return
    if (ready.value && !reconcilingMemory && form.modelId === trackedModelId) rememberDirectSlot(form.modelId, form.mossSampler, false)
    clearTimeout(draftTimer); draftVersion++; draftState.value = { key: 'pendingDraft' }
    draftTimer = setTimeout(() => { void persistDraft() }, 400)
  }, { deep: true, flush: 'sync' })
  const selected = computed(() => models.value.find(model => model.id === form.modelId))
  function selectMossSampler(value: unknown) {
    if (!moss || locked.value || value === form.mossSampler || !isMossSampler(value)) return
    if (value === 'er-sde' && !selected.value?.mossErSde) return
    rememberDirectSlot(form.modelId, form.mossSampler, true)
    reconcilingMemory = true
    try { form.mossSampler = value } finally { reconcilingMemory = false }
    applyDirectSlot(form.modelId, value)
  }
  if (moss) watch([selected, () => form.mossTextPrecision], ([model, precision]) => {
    if (!model?.available || form.mossUseTaskPrompt) return
    if (precision === 'bf16' && model.mossTextBf16Ready === false || precision === 'fp8' && !model.mossFp8 || precision === 'int8' && !model.mossTextInt8Ready) {
      form.mossTextPrecision = 'auto'
    }
  })
  const turbo = computed(() => qwenFixedSampling(form.modelId))
  const locked = computed(() => !ready.value || busy.value || importing.value || observing.value || saving.value || cancelling.value || unresolved.value)
  const inputSize = computed(() => source.value ? drawingInputSize(source.value) : null)
  const needsResize = computed(() => inputSize.value?.resized || references.value.some(value => drawingInputSize(value.image).resized))
  const issue = computed(() => sourceChanged.value ? draftText('reopenWorkspace')
    : !selected.value?.available ? selected.value?.unavailableReason || statusError.value || draftText('prepareSelected', { model: label })
      : restoredInputMissing.value ? draftText('inputNotRestored')
        : !form.prompt.trim() ? draftText('enterPrompt') : needsResize.value && !resize.value ? draftText('enableResize') : '')
  const canRun = computed(() => !locked.value && !issue.value)
  const canUpscale = computed(() => moss && !locked.value && selected.value?.mossRemacri === true && !!resultBlob.value && !!result.value && !result.value.input.mossUpscaleScale)
  const progress = computed(() => {
    const value = imageTaskProgress(task.value)
    return value === null ? null : Math.round(value * 100)
  })
  const taskText = computed(() => task.value ? imageTaskMessage(task.value) : request.value ? draftText('pendingReceipt') : '')
  function setUrl(target: typeof sourceUrl, blob: Blob | null) {
    if (target.value) URL.revokeObjectURL(target.value)
    target.value = blob ? URL.createObjectURL(blob) : ''
  }
  function validateTask(value: ImageTask) {
    if (value.kind !== mode || value.provider !== 'native' || value.input.family !== family) throw new Error(`任务类型与 ${label} 创作不符`)
    const context = value.metadata.context
    if (context !== undefined && context !== null && (typeof context !== 'object' || Array.isArray(context))) throw new Error('图像任务来源信息无效')
    const parent = (context as Record<string, unknown> | null | undefined)?.parentId
    if (parent !== undefined && parent !== null && !qwenParentId(parent)) throw new Error('来源作品身份无效')
  }
  async function refresh() {
    if (checking.value) return
    checking.value = true; statusError.value = ''
    try {
      check()
      if (moss) {
        const snapshot = await mossStatusWithRuntime(lifetime.signal); check()
        models.value = snapshot.models
        mossRuntime.value = snapshot.runtime
      } else {
        const values = await qwenStatus(lifetime.signal); check()
        models.value = values
      }
    }
    catch (cause) { if (!lifetime.signal.aborted) { models.value = []; statusError.value = message(cause) } }
    finally { checking.value = false; modelsChecked.value = true }
  }
  async function releaseVoiceForSpeed() {
    if (!moss || releasingVoice.value || locked.value) return
    releasingVoice.value = true; error.value = ''
    try {
      check()
      const updated = await releaseVoiceForMoss(lifetime.signal); check()
      if (updated) mossRuntime.value = updated
      else await refresh()
      notice.value = '已释放本地语音显存，MOSS 档位已刷新'
    } catch (cause) {
      if (!lifetime.signal.aborted) error.value = message(cause)
    } finally {
      releasingVoice.value = false
    }
  }
  async function loadSource(file: File) {
    if (moss || locked.value) return
    importing.value = true; error.value = ''
    try { check(); const image = await inspectDrawingImage(file, file.name); check(); source.value = image; parentId.value = null; draftActive = !draftRecoveryNeeded.value; restoredInputMissing.value = false; resize.value = false; setUrl(sourceUrl, image.blob) }
    catch (cause) { if (!lifetime.signal.aborted) error.value = message(cause) }
    finally { importing.value = false; if (draftActive) void persistDraft() }
  }
  function removeReference(id: string) {
    if (locked.value) return
    const removed = references.value.find(value => value.id === id)
    if (removed) URL.revokeObjectURL(removed.url)
    references.value = references.value.filter(value => value.id !== id)
  }
  function removeSource() {
    if (locked.value) return
    for (const value of references.value) URL.revokeObjectURL(value.url)
    references.value = []; source.value = null; parentId.value = null; draftActive = !draftRecoveryNeeded.value; restoredInputMissing.value = false; resize.value = false; setUrl(sourceUrl, null); void persistDraft()
  }
  function moveReference(id: string, offset: -1 | 1) {
    if (locked.value) return
    const index = references.value.findIndex(value => value.id === id), destination = index + offset
    if (index < 0 || destination < 0 || destination >= references.value.length) return
    const next = [...references.value], [value] = next.splice(index, 1)
    next.splice(destination, 0, value!); references.value = next
    notice.value = `参考图已移至图 ${destination + 2}`
  }
  async function restoreTaskInputs(value: ImageTask) {
    if (!value.input.initImage || value.input.mossUpscaleScale) {
      for (const item of references.value) URL.revokeObjectURL(item.url)
      references.value = []; source.value = null; setUrl(sourceUrl, null); restoredInputMissing.value = false
      return
    }
    restoredInputMissing.value = true
    if (!value.runtimeTask) {
      if (source.value && references.value.length === (Array.isArray(value.input.referenceImages) ? value.input.referenceImages.length : 0)) { restoredInputMissing.value = false; return }
      throw new Error('请重新导入原图及参考图；原任务和结果保留')
    }
    const images: DrawingImage[] = []
    const count = 1 + (Array.isArray(value.input.referenceImages) ? value.input.referenceImages.length : 0)
    if (count > 4) throw new Error('原任务输入数量无效')
    for (let index = 0; index < count; index++) {
      const blob = await readQwenTaskInput(value.runtimeTask, index, lifetime.signal); check()
      images.push(await inspectDrawingImage(blob, index === 0 ? '原任务原图' : `原任务参考图 ${index}`)); check()
    }
    for (const item of references.value) URL.revokeObjectURL(item.url)
    source.value = images[0]!; setUrl(sourceUrl, source.value.blob)
    references.value = images.slice(1).map(image => ({ id: crypto.randomUUID(), image, url: URL.createObjectURL(image.blob) }))
    restoredInputMissing.value = false
  }
  async function retryInputs() {
    if (!task.value || importing.value || busy.value) return
    importing.value = true; error.value = ''
    try { check(); await restoreTaskInputs(task.value); draftActive = !draftRecoveryNeeded.value; void persistDraft(); notice.value = '已恢复原任务的原图及参考图' }
    catch (cause) { if (!lifetime.signal.aborted) error.value = message(cause) }
    finally { importing.value = false }
  }
  async function continueResult() {
    if (moss || locked.value || !result.value || !resultBlob.value) return
    importing.value = true; error.value = ''
    try {
      check(); const output = result.value, image = await inspectDrawingImage(resultBlob.value, '上一轮编辑结果'); check()
      await releaseRequest(); check()
      for (const value of references.value) URL.revokeObjectURL(value.url)
      references.value = []; source.value = image; setUrl(sourceUrl, image.blob); restoredInputMissing.value = false
      draftActive = !draftRecoveryNeeded.value; parentId.value = imageTaskArtworkId(output); form.prompt = ''; task.value = null; resize.value = false
      notice.value = '已将当前结果作为新原图，请填写下一步指令；上一轮结果仍可导出或入册'
    } catch (cause) { if (!lifetime.signal.aborted) error.value = message(cause) }
    finally { importing.value = false }
  }
  async function addReferences(files: File[]) {
    if (locked.value || !source.value || !files.length) return
    importing.value = true; error.value = ''
    try {
      check()
      if (files.length + references.value.length > 3) throw new Error('最多添加三张参考图，加上原图共四张；请减少选择后重试')
      const images: DrawingImage[] = []
      for (const file of files) { images.push(await inspectDrawingImage(file, file.name)); check() }
      references.value = [...references.value, ...images.map(image => ({ id: crypto.randomUUID(), image, url: URL.createObjectURL(image.blob) }))]
      resize.value = false
    } catch (cause) { if (!lifetime.signal.aborted) error.value = message(cause) }
    finally { importing.value = false }
  }
  async function canvasResultTask() {
    // A validated completion already identifies the image or its explicit removal.
    const current = task.value
    if (current?.status === 'succeeded' && session.settled.value
      && (current.runtimeTask ? settledCanvasResult(current.runtimeTask) : current.resultAvailable && current.outputs.includes(0))) return current
    const previous = previousMossResult
    if (!previous) return session.observe()

    if (current && terminal(current) && current.status !== 'succeeded') {
      error.value = imageTaskMessage(current)
    } else {
      try { return await session.observe() }
      catch (cause) {
        check()
        if (!terminal(task.value) || task.value?.status === 'succeeded') throw cause
        error.value = message(cause)
      }
    }

    // Recover only the previous canvas, never accept it as the current request.
    pendingDraftResult.value = previous
    const found = await session.load(previous)
    check(); validateTask(found)
    if (found.taskId !== previous || !terminal(found) || found.status !== 'succeeded' || !found.resultAvailable) {
      throw new Error('上次任务没有已确认的成片')
    }
    return found
  }
  function reportRemoval(image: ImageTask | null) {
    const original = image?.runtimeTask
    if (!original || !settledCanvasResult(original) || sourceChanged.value || imageMediaSession() !== owner) return false
    // The inbox may have already acknowledged removal while the PNG was in flight.
    // A later summary can only hide that exact settled image, never release a live job.
    const receipt = original.deliveryState === 'discarded' ? original : runtimeTasks.value.find(next =>
      next.taskId === original.taskId && next.requestKey === original.requestKey && next.kind === original.kind
      && next.workspaceId === original.workspaceId && next.principalId === original.principalId
      && next.runtimeEpoch === original.runtimeEpoch && next.revision > original.revision)
    if (!receipt || settledCanvasResult(receipt) !== 'discarded') return false
    notice.value = taskMessage(receipt)
    return true
  }
  async function observe() {
    if (observing.value || !request.value && !task.value && !pendingDraftResult.value) return
    observing.value = true; resultReadFailed.value = false; error.value = ''
    try {
      check()
      if (!request.value && !task.value && pendingDraftResult.value) {
        const found = await session.load(pendingDraftResult.value)
        check(); accept(found)
      }
      pendingDraftResult.value = null
      const completed = await canvasResultTask()
      check()
      if (reportRemoval(completed)) return
      if (completed.runtimeTask?.deliveryState === 'discarded' || !completed.outputs.includes(0)) throw new Error('任务尚无完整 PNG 结果')
      let blob: Blob
      try {
        blob = await fetchImageTaskResult(completed, lifetime.signal)
      } catch (firstReadError) {
        check()
        if (reportRemoval(completed)) return
        await new Promise<void>((resolve, reject) => {
          const stop = () => { clearTimeout(timer); lifetime.signal.removeEventListener('abort', stop); reject(lifetime.signal.reason) }
          const timer = setTimeout(() => { lifetime.signal.removeEventListener('abort', stop); resolve() }, 600)
          lifetime.signal.addEventListener('abort', stop, { once: true })
        })
        check()
        if (reportRemoval(completed)) return
        try { blob = await fetchImageTaskResult(completed, lifetime.signal) }
        catch { throw firstReadError }
      }
      check()
      if (reportRemoval(completed)) return
      if (!blob.size || blob.type.split(';')[0] !== 'image/png') throw new Error('结果不是有效的 PNG 图片')
      // Commit the canvas only after the original task's PNG has been read.
      if (result.value?.taskId !== completed.taskId) saved.value = false
      result.value = structuredClone(completed)
      resultBlob.value = blob; setUrl(resultUrl, blob)
      notice.value = completed.taskId === previousMossResult ? '本次未出图，已恢复上一张成片' : '可导出或存入我的作品'
      previousMossResult = null; pendingDraftResult.value = null
    } catch (cause) {
      if (!lifetime.signal.aborted) {
        if (pendingDraftResult.value) notice.value = '上次成片暂未读取，已保留原任务编号：' + message(cause)
        else if (!reportRemoval(task.value)) {
          resultReadFailed.value = task.value?.status === 'succeeded' && terminal(task.value)
          error.value = message(cause)
        }
      }
    }
    finally {
      observing.value = false
      if (moss && !lifetime.signal.aborted) void refresh()
    }
  }
  async function cancel() {
    cancelled = true
    const key = request.value?.key || task.value?.requestKey
    if (!key || cancelling.value || terminal(task.value)) return
    cancelling.value = true; error.value = ''
    try {
      const value = await session.cancel()
      if (value) { notice.value = '取消请求已记录，等待后端确认'; if (!observing.value) void observe() }
      else notice.value = '取消意图已保存，原请求不会再执行'
    } catch (cause) { if (!lifetime.signal.aborted) error.value = '取消尚未确认：' + message(cause) }
    finally { cancelling.value = false }
  }
  async function run(recipe?: { negative: string; context: Record<string, unknown> }) {
    if (!canRun.value) return
    busy.value = true; cancelled = false; error.value = ''; notice.value = ''
    try {
      check()
      const input = buildDirectImageRequest(mode, form, {
        selected: selected.value, randomSeed: randomSeed.value, recipe,
        hasImages: Boolean(source.value || references.value.length),
      })
      await releaseRequest(); task.value = null
      if (source.value) {
        const blob = await prepareDrawingImage(source.value, resize.value); check()
        if (cancelled) return
        input.initImage = await uploadQwenImage(blob, lifetime.signal); check()
        const names: string[] = []
        for (const value of references.value) {
          if (cancelled) break
          const reference = await prepareDrawingImage(value.image, resize.value); check()
          if (cancelled) break
          names.push(await uploadQwenImage(reference, lifetime.signal)); check()
        }
        if (names.length) input.referenceImages = names
      }
      if (cancelled) { notice.value = '已取消，尚未提交任务'; return }
      await session.submit(mode, input, { ...structuredClone(recipe?.context ?? {}), parentId: parentId.value, editor: !!source.value }, undefined, () => cancelled)
      if (cancelled) await cancel()
      void observe()
    } catch (cause) { if (!lifetime.signal.aborted) error.value = message(cause) }
    finally { busy.value = false }
  }
  async function archiveSnapshot(snapshotTask: ImageTask, blob: Blob) {
    check()
    try {
      return await archiveImage(snapshotTask, blob)
    } catch (cause) {
      if (!snapshotTask.runtimeTask) throw cause
      check()
      const detached: ImageTask = { ...snapshotTask, runtimeTask: undefined }
      return await archiveImage(detached, blob)
    }
  }
  async function exportResult(kind: 'save' | 'download') {
    const output = result.value, blob = resultBlob.value
    if (!output || saving.value || busy.value || importing.value || kind === 'save' && saved.value) return
    const isCurrent = () => result.value?.taskId === output.taskId
    saving.value = true; error.value = ''
    try {
      check()
      if (kind === 'save') {
        const history = usePromptHistoryStore()
        const entry = await archiveImage(output, blob)
        check()
        history.rememberArtwork(entry)
        if (isCurrent()) { saved.value = true; notice.value = '已存入我的作品' }
      } else if (blob) {
        const downloaded = await downloadDrawingPng(blob, `绘遇-${label}-${output.taskId}.png`); check()
        if (downloaded && isCurrent()) notice.value = 'PNG 已导出'
      }
    } catch (cause) { if (!lifetime.signal.aborted && isCurrent()) error.value = message(cause) }
    finally { saving.value = false }
  }
  async function upscaleResult(scale: 1.5 | 2) {
    const original = result.value, blob = resultBlob.value
    if (!canUpscale.value || !original || !blob) return
    busy.value = true; cancelled = false; error.value = ''
    try {
      check()
      const bitmap = await createImageBitmap(blob)
      const width = bitmap.width, height = bitmap.height; bitmap.close()
      if ([width, height].some(value => value < 512 || value > 1536 || value % 16)) throw new Error('Remacri 原图每边需为 512–1536 像素且是 16 的倍数')
      const uploaded = await uploadQwenImage(blob, lifetime.signal); check()
      if (cancelled) { notice.value = '已取消，原图保留'; return }
      await releaseRequest(); task.value = null
      const context = original.metadata.context
      await session.submit('moss', { modelId: original.input.modelId, prompt: String(original.input.prompt || ''), negative: '',
        width: width * scale, height: height * scale, steps: 0, cfg: 0, seed: typeof original.input.seed === 'number' ? original.input.seed : 0,
        initImage: uploaded, mossUpscaleScale: scale, mossUpscaleSourceTaskId: original.taskId },
        { ...(context && typeof context === 'object' ? structuredClone(context as Record<string, unknown>) : {}), parentId: imageTaskArtworkId(original) }, undefined, () => cancelled)
      if (cancelled) await cancel()
      void observe()
    } catch (cause) { if (!lifetime.signal.aborted) error.value = message(cause) }
    finally { busy.value = false }
  }
  async function clearResult() {
    if (locked.value) return
    try {
      await releaseRequest(); previousMossResult = null; pendingDraftResult.value = null; task.value = null; result.value = null; resultBlob.value = null; saved.value = false; setUrl(resultUrl, null)
      void persistDraft()
    } catch (cause) { if (!lifetime.signal.aborted) error.value = message(cause) }
  }
  function applyDraft(draft: QwenDraftState) {
    Object.assign(form, draft.form); randomSeed.value = draft.randomSeed; resize.value = draft.resize; parentId.value = draft.parentId
    source.value = draft.source; setUrl(sourceUrl, draft.source?.blob ?? null)
    for (const value of references.value) URL.revokeObjectURL(value.url)
    references.value = draft.references.map(value => ({ ...value, url: URL.createObjectURL(value.image.blob) }))
    restoredInputMissing.value = false; draftState.value = { key: 'restoredDraft' }
  }
  async function recoverDraft() {
    if (locked.value) return
    importing.value = true; draftActive = false
    try {
      check(); const draft = await draftStorage.restore(lifetime.signal); check()
      if (!draft) throw new Error('旧草稿记录不存在，可保留恢复槽后保存当前创作')
      await releaseRequest(); task.value = null; result.value = null; resultBlob.value = null; setUrl(resultUrl, null)
      applyDraft(draft); draftRecoveryNeeded.value = false; draftRecoveryError.value = ''; draftActive = true
      pendingDraftResult.value = draft.resultTaskId
      if (pendingDraftResult.value) void observe()
    } catch (cause) { if (!lifetime.signal.aborted) draftRecoveryError.value = message(cause) }
    finally { importing.value = false }
  }
  async function preserveAndSaveDraft() {
    if (locked.value || !draftRecoveryNeeded.value || restoredInputMissing.value) return
    importing.value = true
    try {
      check()
      await draftStorage.save({ form: { ...form }, randomSeed: randomSeed.value, resize: resize.value, parentId: parentId.value,
        resultTaskId: draftResultTaskId(), source: source.value,
        references: references.value.map(value => ({ id: value.id, image: value.image })) }, true)
      check(); draftRecoveryNeeded.value = false; draftRecoveryError.value = ''; draftFailed.value = false; draftActive = true
      draftState.value = { key: 'savedRecovery' }
    } catch (cause) { if (!lifetime.signal.aborted) draftRecoveryError.value = message(cause) }
    finally { importing.value = false }
  }
  async function initialize(modelId?: string, taskId?: string, artworkId?: string) {
    if (initializing.value || ready.value) return
    initializing.value = true; error.value = ''
    try {
      check()
      let draft: QwenDraftState | null = null
      try { draft = await draftStorage.restore(lifetime.signal); check() }
      catch (cause) {
        check(); draftRecoveryNeeded.value = true; draftRecoveryError.value = message(cause)
        draftState.value = { key: 'pendingRecovery' }
      }
      if (draft) applyDraft(draft)
      const preparedModel = modelOptions.find(model => model.value === modelId)?.value
      if (preparedModel) form.modelId = preparedModel
      session.restore()
      if (request.value) {
        await session.resolve()
        const restored = task.value
        if (moss && !taskId && !artworkId && draft?.resultTaskId && restored
          && restored.taskId !== draft.resultTaskId && restored.status !== 'succeeded') {
          previousMossResult = draft.resultTaskId
        }
        // A finished task is not a delivered PNG. Keep the accepted identity
        // across navigation even if the canvas draft is missing or slow to save.
        // An explicit request to open another job or artwork still takes precedence.
        if (terminal(restored) && (restored?.status !== 'succeeded' || artworkId || taskId && taskId !== restored.taskId)) {
          await releaseRequest()
        }
      }
      if (!taskId && !artworkId && !task.value && !request.value && draft?.resultTaskId) {
        pendingDraftResult.value = draft.resultTaskId
      }
      if (taskId && !request.value) {
        const found = await session.load(taskId); check(); accept(found)
      } else if (taskId && taskId !== task.value?.taskId) {
        notice.value = '上次操作尚未确认，已恢复原请求；其他结果可在任务中心查看'
      }
      const input = request.value && !terminal(task.value) ? request.value.input
        : taskId || !draft ? task.value?.input : undefined
      if (input) {
        if (!input.mossUpscaleScale) {
          for (const key of Object.keys(form) as (keyof typeof form)[]) {
            const value = input[key]
            if (typeof value === typeof form[key]) Object.assign(form, { [key]: value })
          }
          randomSeed.value = typeof input.seed !== 'number'
          if (moss) {
            const rawSampler = isMossSampler(input.mossSampler) ? input.mossSampler : isMossSampler(input.sampler) ? input.sampler : 'euler'
            form.mossSampler = rawSampler
            form.mossAcceleration = isMossAcceleration(input.mossAcceleration) ? input.mossAcceleration : 'off'
            form.mossMemoryMode = isMossMemoryMode(input.mossMemoryMode) ? input.mossMemoryMode : 'auto'
            form.mossSpectrumFlexWindow = validMossSpectrumFlexWindow(input.mossSpectrumFlexWindow) ? input.mossSpectrumFlexWindow : MOSS_DEFAULT_FLEX_WINDOW
            form.mossCompile = input.mossCompile === true
            const runtime = request.value ? input.nativeRuntime : task.value?.metadata.nativeRuntime ?? input.nativeRuntime
            form.mossTextPrecision = effectiveMossTextPrecision(runtime)
              ?? (input.mossTextPrecision === 'int8' || input.mossTextPrecision === 'fp8' || input.mossTextPrecision === 'bf16' ? input.mossTextPrecision : 'auto')
            form.mossWeightPrecision = effectiveMossWeightPrecision(runtime)
              ?? (input.mossWeightPrecision === 'int8' ? 'int8' : input.mossWeightPrecision === 'auto' ? 'auto' : 'fp16')
            if (typeof input.prompt === 'string' && (taskId && task.value?.taskId === taskId || !draft)) {
              form.mossLayout = ''
              form.mossUseTaskPrompt = Boolean(input.prompt.trim())
            }
          }
        }
        const context = request.value?.context || task.value?.metadata.context
        parentId.value = context && typeof context === 'object' && qwenParentId((context as Record<string, unknown>).parentId)
          ? (context as Record<string, unknown>).parentId as string | number : null
        if (task.value) {
          try { await restoreTaskInputs(task.value) }
          catch (cause) { check(); restoredInputMissing.value = !!input.initImage; error.value = message(cause) }
        } else if (input.initImage && !input.mossUpscaleScale && !source.value) restoredInputMissing.value = true
      }
      if (artworkId && !moss) {
        if (unresolved.value) notice.value = '上次操作尚未确认，已恢复原请求；结束后可从作品册再次打开编辑'
        else {
          try {
            const artwork = await artworkRepository.readArtwork(artworkId); check()
            if (!artwork?.image_id) throw new Error('作品原图不可用，请重新导入本地图片')
            if (!qwenParentId(artwork.id)) throw new Error('来源作品身份无效，请在作品册核对')
            const blob = await artworkRepository.getImage(artwork.image_id, lifetime.signal); check()
            if (!blob) throw new Error('作品原图无法读取，请重新导入本地图片')
            source.value = await inspectDrawingImage(blob, artwork.sceneTitle || '作品原图'); check()
            for (const value of references.value) URL.revokeObjectURL(value.url)
            references.value = []; parentId.value = artwork.id
            setUrl(sourceUrl, source.value.blob); restoredInputMissing.value = false; form.prompt = ''; task.value = null
            const checkpoint = qwenModels.find(model => model.value === artwork.checkpoint)?.value
            if (checkpoint) {
              form.modelId = checkpoint
              // The model watcher is still paused. Keep a matching editor draft;
              // otherwise restore this model's controls before the first autosave.
              if (checkpoint !== draft?.form.modelId && !draftRecoveryNeeded.value) applyDirectSlot(checkpoint, form.mossSampler)
            }
            notice.value = '已导入作品副本，请填写编辑指令；原作品保持不变'
          } catch (cause) { check(); error.value = message(cause) }
        }
      }
      const modelCheck = refresh()
      // The model watcher is paused during initialization. Treat a different
      // control-room selection like a manual switch, never a restored task.
      const selectPreset = preparedModel ? preparedModel !== draft?.form.modelId : !draft && !modelId
      if (!moss && preparedModel && selectPreset && !draftRecoveryNeeded.value && !taskId && !artworkId && !input) {
        // Qwen's preset is local. Restore it before autosave can write the old
        // draft's settings to the new slot, without waiting for a status probe.
        applyDirectSlot(preparedModel, form.mossSampler)
      }
      if (moss && selectPreset && !draftRecoveryNeeded.value && !taskId && !request.value && !task.value) {
        await modelCheck
        check()
        const target = preparedModel ?? models.value.find(model => model.id === `${MOSS_MODEL_ID}-sdcpp` && model.available && model.zeroPython)?.id
        if (target) {
          form.modelId = target
          applyDirectSlot(target, form.mossSampler)
        }
      }
      trackedModelId = form.modelId
      draftActive = !restoredInputMissing.value && !draftRecoveryNeeded.value; ready.value = true
      rememberDirectSlot(form.modelId, form.mossSampler, false)
      if (draftActive) void persistDraft()
      if (request.value || task.value || pendingDraftResult.value) void observe()
      if (modelId) await modelCheck
    } catch (cause) { if (!lifetime.signal.aborted) error.value = message(cause) }
    finally { initializing.value = false }
  }
  onScopeDispose(() => { stopRuntime(); clearTimeout(draftTimer); void persistDraft(); lifetime.abort(); setUrl(sourceUrl, null); setUrl(resultUrl, null); for (const value of references.value) URL.revokeObjectURL(value.url) })
  return { modelOptions, models, mossRuntime, releasingVoice, releaseVoiceForSpeed, alignment, maxSize, form, selectMossSampler, resetModelDefaults, randomSeed, resize, source, sourceUrl, references, needsResize, restoredInputMissing, selected, turbo, checking, modelsChecked, statusError, task, request, result, resultUrl, resultBlob,
    busy, importing, observing, cancelling, saving, saved, error, notice, locked, unresolved, issue, canRun, canUpscale, upscaleResult, inputSize, progress, taskText, resultReadFailed, pendingDraftResult,
    ready, initializing, draftRecoveryNeeded, draftRecoveryError, recoverDraft, preserveAndSaveDraft, draftStatus, draftSaved, draftFailed, persistDraft,
    continueResult, retryInputs, moveReference, refresh, loadSource, removeSource, addReferences, removeReference, run, cancel, observe, exportResult, archiveSnapshot, clearResult, initialize }
}
