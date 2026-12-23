import { computed, onScopeDispose, reactive, ref, shallowRef, watch } from 'vue'
import { ApiClientError } from '@/api/client'
import { AcceptedTaskTerminalError } from '@/application/artwork/taskResultIdentity'
import {
  defaultMangaParameters, mangaManifest, mangaStatus, uploadMangaImage, type MangaJob,
  type MangaOperation, type MangaRequest, type MangaStatus, type MangaRewrite,
  fetchMangaTaskResult, mangaTaskView,
} from '@/api/mangaApi'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { onRuntimeChange } from '@/platform/desktop/connection'
import {
  inspectDrawingImage, drawingInputSize, prepareDrawingImage, readDrawingSource, type DrawingImage,
  downloadDrawingPng,
} from '../../utils/drawingImage'
import { useMangaLines } from './useMangaLines'
import type { ArtworkRecord } from '@/types/artwork'
import { MANGA_REQUEST_DRAFT_KEY } from '@/utils/storageKeys'
import { createImageTaskArchiver, useImageTaskSession } from '@/composables/tasks/useImageTaskSession'
import { sameTempResultOwner, tempResultOwner } from '@/utils/tempResult'
import { mangaTaskContext } from '@/application/artwork/mangaTaskResult'
import { tComposablesMedia } from '@/i18n/composablesMedia'

const message = (error: unknown) => error instanceof Error ? error.message : tComposablesMedia('mangaOpFailedRetry')
export function useMangaScreen(onSaved: () => void) {
  const parameters = reactive(defaultMangaParameters()), operation = ref<MangaOperation>('comic')
  const redraw = ref(true), randomSeed = ref(true)
  const lastRedraw = shallowRef<{ signature: string; seed: number } | null>(null)
  let submittedRedraw: { signature: string; seed: number } | null = null
  const rewrite = reactive<MangaRewrite>({modelId:mangaManifest.rewrite.defaultModel, prompt:mangaManifest.rewrite.defaultPrompt, width:1440, height:1440, seed:1})
  const source = shallowRef<DrawingImage | null>(null), sourceUrl = ref(''), resize = ref(false)
  const result = shallowRef<MangaJob | null>(null), resultBlob = shallowRef<Blob | null>(null), resultUrl = ref('')
  const status = shallowRef<MangaStatus | null>(null), statusError = ref(''), checking = ref(false)
  const error = ref(''), notice = ref(''), loading = ref(false), submitting = ref(false), observing = ref(false), cancelling = ref(false)
  const exporting = ref(false), saved = ref(false), downloaded = ref(false), acceptanceUnknown = ref(false)
  const preview = ref<'original' | 'lineart' | 'result' | 'compare'>('original')
  const lineLoading = ref(false)
  const lifetime = new AbortController()
  const inputOwner = imageMediaSession()
  let owner = inputOwner, inputCurrent = true
  // A reconnect must not revive preparation that crossed a disconnected visit.
  const stopRuntime = onRuntimeChange(() => {
    if (inputOwner !== imageMediaSession()) inputCurrent = false
  })
  watch(imageMediaSession, session => { if (session !== inputOwner) inputCurrent = false }, { flush:'sync' })
  let sourceRead: AbortController | null = null, parent: ArtworkRecord | undefined, cancelRequested = false, resultRecipe = '', submittedRecipe = '', lineRecipe = ''
  const awaitingResult = computed<boolean>(() => job.value?.status === 'succeeded' && (job.value.operation === 'lineart'
    ? lines.expected.value?.id !== job.value.id : result.value?.id !== job.value.id))
  const locked = computed(() => loading.value || lineLoading.value || submitting.value || pending.value || observing.value || cancelling.value || exporting.value || acceptanceUnknown.value || awaitingResult.value)
  const saveLocked = computed(() => loading.value || submitting.value || pending.value || cancelling.value || exporting.value || acceptanceUnknown.value)
  const check = () => {
    lifetime.signal.throwIfAborted()
    if (owner !== imageMediaSession()) throw new Error(tComposablesMedia('mangaSessionChanged'))
  }
  const archiveImage = createImageTaskArchiver(check, lifetime.signal)
  const session = useImageTaskSession({ slot: MANGA_REQUEST_DRAFT_KEY, family: 'manga', kinds: ['manga', 'lineart'], signal: lifetime.signal, check,
    validate: task => { mangaTaskView(task) }, onAccepted: () => { acceptanceUnknown.value = false } })
  const { request, task, settled: requestSettled } = session
  const job = computed(() => task.value ? mangaTaskView(task.value) : null)
  const pending = session.unresolved
  const checkInput = () => {
    check()
    if (!inputCurrent || inputOwner !== imageMediaSession()) throw new Error(tComposablesMedia('mangaInputSessionChanged'))
  }
  const lines = useMangaLines({signal:lifetime.signal, check, checkInput, locked:() => locked.value, outputSaveLocked:() => saveLocked.value, loading:lineLoading, exporting, source:() => parent, onSaved})
  const autoLines = computed(() => lines.mode.value === 'auto')
  // Mode changes keep visible switches consistent with the steps being submitted.
  watch(redraw, enabled => { if (enabled && operation.value !== 'finish') operation.value = 'comic' }, {flush:'sync'})
  watch(lines.mode, mode => { if (mode !== 'none' && !mangaManifest.operations[operation.value].includes('finish')) operation.value = 'lite' }, {flush:'sync'})
  watch(operation, value => {
    if (value !== 'comic' && value !== 'finish') redraw.value = false
    if (!mangaManifest.operations[value].includes('finish')) lines.mode.value = 'none'
  }, {flush:'sync'})
  watch(lines.previewAvailable, available => { if (!available && preview.value === 'lineart') preview.value = 'original' })
  const inputSize = computed(() => source.value ? drawingInputSize(source.value) : null)
  const resizeInWorker = computed(() => {
    const image = source.value
    return !!image && redraw.value && rewrite.modelId === 'qwen-image-2.1-manga-int8'
      && Math.max(image.width, image.height) <= mangaManifest.rewrite.maxSourceSide
      && image.width * image.height <= mangaManifest.rewrite.maxSourcePixels
  })
  const extractionIssue = computed(() => {
    if (!source.value) return tComposablesMedia('mangaNeedSource')
    if (!status.value?.available) return tComposablesMedia('mangaServiceUnavailable')
    if (!status.value.lineart.available) return status.value.lineart.unavailableReason || tComposablesMedia('mangaLineModelUnavailable')
    if (inputSize.value?.resized && !resize.value) return tComposablesMedia('mangaNeedResizeCheck')
    return ''
  })
  const lineMismatch = computed(() => !!lines.imported.value && !!inputSize.value &&
    (lines.imported.value.width !== inputSize.value.width || lines.imported.value.height !== inputSize.value.height))
  const lineIssue = computed(() => {
    if (autoLines.value && !status.value?.lineart.available) return tComposablesMedia('mangaLineModelUnavailableHint')
    if (lines.mode.value !== 'external') return ''
    if (redraw.value) return tComposablesMedia('mangaDisableRedrawFirst')
    if (!lines.imported.value) return tComposablesMedia('mangaImportLineImage')
    if (!lines.inputReady.value) return tComposablesMedia('mangaLinePreviewNotReady')
    if (lineMismatch.value && !lines.stretch.value) return tComposablesMedia('mangaLineSizeDiff')
    return ''
  })
  const recipe = computed(() => Object.fromEntries([
    ['operation', operation.value], ...mangaManifest.operations[operation.value].map(group => [group, parameters[group as keyof typeof parameters]]),
    ['autoLines', autoLines.value], ...(redraw.value ? [['rewrite', rewrite]] : []),
    ...(lines.mode.value === 'external' ? [['penLinesPolarity', lines.polarity.value], ['penLinesFit', lines.stretch.value ? 'stretch' : 'exact']] : []),
  ]) as Omit<MangaRequest, 'initImage'>)
  const recipeSignature = computed(() => JSON.stringify([recipe.value, lines.signature.value, redraw.value && randomSeed.value]))
  const redrawSignature = computed(() => JSON.stringify([rewrite.modelId, rewrite.prompt, rewrite.width, rewrite.height,
    resize.value, randomSeed.value, randomSeed.value ? null : rewrite.seed]))
  const reuseRedraw = computed(() => redraw.value && !!lastRedraw.value && lastRedraw.value.signature === redrawSignature.value)
  const modelIssue = computed(() => {
    const model = status.value?.rewrite.find(m => m.id === rewrite.modelId)
    if (redraw.value && !model?.available) return model?.unavailableReason || tComposablesMedia('mangaRedrawModelUnavailable')
    return ''
  })
  const dirty = computed(() => !!result.value && (recipeSignature.value !== resultRecipe || !!job.value && job.value.operation !== 'lineart' && result.value.id !== job.value.id))
  const lineDirty = computed(() => !!lines.expected.value && (lines.expected.value.id !== job.value?.id
    || lines.expected.value.operation !== 'lineart' && recipeSignature.value !== lineRecipe))
  const progress = computed(() => submitting.value || job.value?.progress == null ? null : Math.round(job.value.progress * 100))
  const startIssue = computed(() => {
    if (checking.value) return tComposablesMedia('mangaCheckingStatus')
    if (statusError.value) return statusError.value
    if (!status.value?.available) return status.value?.unavailableReason || tComposablesMedia('mangaNotReady')
    if (locked.value) return tComposablesMedia('mangaFinishCurrentFirst')
    if (!source.value) return error.value || tComposablesMedia('mangaNeedSource')
    if (modelIssue.value || lineIssue.value) return modelIssue.value || lineIssue.value
    if (inputSize.value?.resized && !resize.value) return tComposablesMedia('mangaNeedResizeBeforeRun')
    return ''
  })
  function setUrl(target: typeof sourceUrl, blob: Blob | null) {
    if (target.value) URL.revokeObjectURL(target.value)
    target.value = blob ? URL.createObjectURL(blob) : ''
  }
  async function refreshStatus() {
    if (checking.value) return
    checking.value = true; statusError.value = ''
    try {
      check()
      const value = await mangaStatus(lifetime.signal); check(); status.value = value
    }
    catch (e) { if (!lifetime.signal.aborted) {
      status.value = null
      statusError.value = e instanceof ApiClientError && e.status === 404
        ? tComposablesMedia('mangaEndpointMissing')
        : e instanceof ApiClientError && e.code === 'NATIVE_ENGINE_REQUIRED'
          ? tComposablesMedia('mangaNativeRequired') : message(e)
    } }
    finally { checking.value = false }
  }
  async function loadSource(input: File | { url: string; artwork?: ArtworkRecord }) {
    if (locked.value) return
    sourceRead?.abort(); const controller = new AbortController(); sourceRead = controller
    const signal = AbortSignal.any([controller.signal, lifetime.signal])
    loading.value = true; error.value = ''; notice.value = ''
    try {
      checkInput()
      const artwork = input instanceof File ? undefined : input.artwork
      const blob = input instanceof File ? input : await readDrawingSource(input.url, artwork, signal)
      const image = await inspectDrawingImage(blob, input instanceof File ? input.name : artwork?.sceneTitle || tComposablesMedia('mangaCurrentArtwork'))
      signal.throwIfAborted(); checkInput()
      await session.release(); checkInput()
      source.value = image; parent = artwork ? structuredClone(artwork) : undefined; resize.value = false
      lastRedraw.value = null; submittedRedraw = null
      const { alignment, minSize, maxSize } = mangaManifest.rewrite
      const scale = Math.sqrt(mangaManifest.maxInputPixels / (image.width * image.height))
      // The upstream 2 MP target is applied before rounding each side to 32.
      const side = (pixels: number) => {
        const units = pixels * scale / alignment
        const lower = Math.floor(units)
        // Python's round chooses the even grid coordinate when exactly between two.
        const nearest = units - lower === 0.5 && lower % 2 === 0 ? lower : Math.round(units)
        return Math.max(minSize, Math.min(maxSize, nearest * alignment))
      }
      rewrite.width = side(image.width); rewrite.height = side(image.height)
      setUrl(sourceUrl, blob); setUrl(resultUrl, null); result.value = null; resultBlob.value = null; task.value = null
      lines.reset()
      preview.value = 'original'; saved.value = false; downloaded.value = false
    } catch (e) { if (!signal.aborted) error.value = message(e) }
    finally { if (sourceRead === controller) { loading.value = false; sourceRead = null } }
  }
  function validate() {
    if (lineIssue.value) throw new Error(lineIssue.value)
    if (modelIssue.value) throw new Error(modelIssue.value)
    if (redraw.value) {
      if (!rewrite.prompt.trim() || rewrite.prompt.length > 12000) throw new Error(tComposablesMedia('mangaRewritePromptInvalid'))
      const { minSize, maxSize, alignment, maxPixels } = mangaManifest.rewrite
      if (![rewrite.width, rewrite.height].every(v => Number.isInteger(v) && v >= minSize && v <= maxSize && v % alignment === 0)
        || rewrite.width * rewrite.height > maxPixels) throw new Error(tComposablesMedia('mangaRewriteSizeInvalid', { min: minSize, max: maxSize, align: alignment, maxPixels }))
      if (!randomSeed.value && (!Number.isInteger(rewrite.seed) || rewrite.seed < 0 || rewrite.seed > 2147483647)) throw new Error(tComposablesMedia('mangaSeedInvalid'))
    }
    for (const group of mangaManifest.operations[operation.value]) {
      const rules = mangaManifest.parameters[group as keyof typeof parameters]
      for (const [key, rule] of Object.entries(rules)) {
        const value = parameters[group as keyof typeof parameters][key]
        if ('choices' in rule ? !(rule.choices as readonly unknown[]).includes(value) :
          typeof value !== 'number' || !Number.isFinite(value) || value < rule.min || value > rule.max || 'integer' in rule && !Number.isInteger(value))
          throw new Error(tComposablesMedia('mangaParamOutOfRange'))
      }
    }
    if (operation.value === 'levels' || operation.value === 'lite') {
      if (Number(parameters.levels.white) <= Number(parameters.levels.black)) throw new Error(tComposablesMedia('mangaLevelsInvalid'))
    }
    if (mangaManifest.operations[operation.value].includes('finish')) {
      if (Number(parameters.finish.white_point) <= Number(parameters.finish.black_point)) throw new Error(tComposablesMedia('mangaHalftoneLevelsInvalid'))
      if (Number(parameters.finish.dark_tone) < Number(parameters.finish.light_tone)) throw new Error(tComposablesMedia('mangaHalftoneDarkInvalid'))
    }
  }
  async function observe() {
    if (loading.value || observing.value || !job.value && !request.value) return
    observing.value = true; error.value = ''
    let terminalIssue = ''
    try {
      if (request.value) owner = imageMediaSession()
      try {
        await session.observe()
      } catch (e) {
        check()
        if (!(e instanceof AcceptedTaskTerminalError) || e.taskId !== job.value?.id || !job.value?.resultAvailable) throw e
        terminalIssue = message(e)
      }
      check()
      const current = job.value
      if (!current) throw new Error(tComposablesMedia('mangaOrigTaskMissing'))
      const mainReceived = current.operation !== 'lineart' && current.task.outputs.includes(0)
      if (mainReceived) {
        const width = current.metadata.width, height = current.metadata.height
        if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) throw new Error(tComposablesMedia('mangaResultSizeMissing'))
        if (result.value?.id !== current.id) {
          resultBlob.value = null; setUrl(resultUrl, null); saved.value = false; downloaded.value = false
        }
        // Archive admission comes from the durable task, independently of preview reads.
        result.value = current; resultRecipe = submittedRecipe
        if (current.status === 'succeeded' && submittedRedraw) lastRedraw.value = { ...submittedRedraw }
      }
      const lineReceived = lines.accept(current)
      if (lineReceived) lineRecipe = submittedRecipe
      if (!mainReceived && !lineReceived) throw new Error(terminalIssue || tComposablesMedia('mangaNoSaveableResult'))
      preview.value = mainReceived ? 'result' : 'lineart'; error.value = terminalIssue
      if (lineReceived && !lines.outputBlob.value) { await lines.readOutput(); check() }
      if (mainReceived) {
        const blob = await fetchMangaTaskResult(current, lifetime.signal); check()
        resultBlob.value = blob; setUrl(resultUrl, blob)
      }
      notice.value = tComposablesMedia('mangaResultReceivedNotice')
    } catch (e) {
      if (!lifetime.signal.aborted) {
        if (job.value?.status === 'cancelled' && !job.value.resultAvailable) notice.value = tComposablesMedia('mangaCancelConfirmed')
        else error.value = [terminalIssue, message(e)].filter(Boolean).join('；')
      }
    }
    finally { observing.value = false }
  }
  async function cancel() {
    cancelRequested = true
    if (cancelling.value) return
    notice.value = tComposablesMedia('mangaCancelRequested')
    const owned = request.value
    if (!owned || requestSettled.value) return
    const current = () => !lifetime.signal.aborted && request.value?.key === owned.key
    cancelling.value = true; error.value = ''
    try {
      owner = imageMediaSession()
      const receipt = await session.cancel()
      if (!receipt) {
        acceptanceUnknown.value = false; notice.value = tComposablesMedia('mangaCancelSavedUnsubmitted'); return
      }
      if (requestSettled.value) {
        if (job.value?.status === 'cancelled') notice.value = tComposablesMedia('mangaCancelConfirmed')
        if (!observing.value && (job.value?.status !== 'cancelled' || job.value.resultAvailable)) void observe()
        return
      }
      notice.value = tComposablesMedia('mangaCancelWaitingBackend'); if (!observing.value) void observe()
    }
    catch (e) { if (current() && !requestSettled.value) error.value = tComposablesMedia('mangaCancelUnconfirmed', { error: message(e) }) }
    finally { cancelling.value = false }
  }
  async function run(kind: 'manga' | 'lineart' = 'manga', newRedraw = false) {
    if (locked.value || !source.value || !status.value?.available) return
    if (kind === 'manga' && startIssue.value) { error.value = startIssue.value; return }
    error.value = ''; notice.value = ''; lines.notice.value = ''; submitting.value = true; cancelRequested = false
    try {
      checkInput()
      const sourceOwner = tempResultOwner()
      if (request.value) {
        if (!requestSettled.value) throw new Error(tComposablesMedia('mangaCheckPrevTaskFirst'))
        await session.release(); checkInput()
      }
      if (kind === 'lineart') { if (extractionIssue.value) throw new Error(extractionIssue.value) }
      else validate()
      const recipeSnapshot: Omit<MangaRequest, 'initImage'> = kind === 'lineart'
        ? {operation:'lineart', autoLines:true} : JSON.parse(JSON.stringify(recipe.value))
      const signature = recipeSignature.value
      if (recipeSnapshot.rewrite && randomSeed.value) {
        let seed = !newRedraw && reuseRedraw.value ? lastRedraw.value!.seed : crypto.getRandomValues(new Uint32Array(1))[0]! & 0x7fffffff
        if (newRedraw && seed === lastRedraw.value?.seed) seed ^= 1
        recipeSnapshot.rewrite.seed = seed
      }
      const blob = await prepareDrawingImage(source.value, resize.value, !!recipeSnapshot.rewrite && resizeInWorker.value, lifetime.signal); checkInput()
      if (cancelRequested) { notice.value = tComposablesMedia('mangaCancelledBeforeSubmit'); return }
      const name = await uploadMangaImage(blob, lifetime.signal); checkInput()
      if (cancelRequested) { notice.value = tComposablesMedia('mangaCancelledBeforeSubmit'); return }
      const payload: MangaRequest = { ...recipeSnapshot, initImage:name }
      if (kind !== 'lineart' && lines.mode.value === 'external' && lines.imported.value) {
        payload.penLines = await uploadMangaImage(lines.imported.value.blob, lifetime.signal); checkInput()
        if (cancelRequested) { notice.value = tComposablesMedia('mangaCancelledBeforeSubmit'); return }
      }
      submittedRecipe = signature; task.value = null
      submittedRedraw = recipeSnapshot.rewrite ? { signature: redrawSignature.value, seed: recipeSnapshot.rewrite.seed } : null
      const input = {...payload}
      if (!sameTempResultOwner(sourceOwner)) throw new Error(tComposablesMedia('mangaWorkspaceChanged'))
      await session.submit(kind, input, mangaTaskContext(parent), { recipe: signature }, () => cancelRequested)
      if (cancelRequested) await cancel()
      void observe()
    } catch (e) {
      if (!lifetime.signal.aborted) {
        acceptanceUnknown.value = Boolean(request.value && !requestSettled.value)
        error.value = acceptanceUnknown.value ? tComposablesMedia('mangaAcceptanceUnknown', { error: message(e) }) : message(e)
      }
    } finally { submitting.value = false }
  }
  async function exportResult(kind: 'save' | 'download') {
    const current = result.value, blob = resultBlob.value
    if (!current || (kind === 'save' ? saveLocked.value || saved.value : locked.value || !blob)) return
    exporting.value = true; error.value = ''
    try {
      check()
      if (kind === 'save') {
        await archiveImage(current.task, blob, 0, parent); check()
        if (result.value?.id === current.id) { saved.value = true; notice.value = tComposablesMedia('mangaSavedNotice') }
        onSaved()
      }
      else if (await downloadDrawingPng(blob!, tComposablesMedia('mangaFileName', { id: current.id.slice(0, 8) }))) {
        check()
        if (result.value?.id === current.id) { downloaded.value = true; notice.value = tComposablesMedia('mangaDownloadedNotice') }
      }
      check()
    } catch (e) { if (!lifetime.signal.aborted && result.value?.id === current.id) error.value = message(e) }
    finally { exporting.value = false }
  }
  function beforeUnload(event: BeforeUnloadEvent) {
    if (exporting.value || lines.unsaved.value) {
      event.preventDefault(); event.returnValue = ''
    }
  }
  window.addEventListener('beforeunload', beforeUnload)
  onScopeDispose(() => {
    window.removeEventListener('beforeunload', beforeUnload)
    stopRuntime(); lifetime.abort(); sourceRead?.abort(); setUrl(sourceUrl, null); setUrl(resultUrl, null)
  })
  async function importLine(file: File) { if (await lines.prepare(file)) preview.value = 'lineart' }
  function restoreRequest(): boolean {
    try {
      session.restore()
      if (!request.value) return false
      submittedRecipe = typeof request.value.details?.recipe === 'string' ? request.value.details.recipe : ''
      acceptanceUnknown.value = true
      notice.value = tComposablesMedia('mangaRestoringNotice')
    } catch (e) { acceptanceUnknown.value = true; error.value = message(e) }
    return true
  }
  const canStartNew = computed(() => requestSettled.value && !submitting.value && !observing.value && !cancelling.value && !exporting.value)
  async function startNew() {
    if (!canStartNew.value || !request.value) return
    try {
      await session.release(); check()
      request.value = null; task.value = null; acceptanceUnknown.value = false
      lastRedraw.value = null; submittedRedraw = null
      result.value = null; resultBlob.value = null; setUrl(resultUrl, null); lines.reset(); preview.value = 'original'
      notice.value = tComposablesMedia('mangaNewTaskNotice')
    } catch (e) { error.value = message(e) }
  }
  return { parameters, operation, redraw, randomSeed, rewrite, reuseRedraw, modelIssue, lines, lineLoading, lineMismatch, lineIssue, lineDirty, extractionIssue, importLine, source, sourceUrl, resize, resizeInWorker, inputSize, result, resultBlob, resultUrl, status, statusError, checking,
    error, notice, loading, submitting, observing, cancelling, exporting, saved, downloaded, acceptanceUnknown, job, preview,
    pending, locked, saveLocked, dirty, progress, startIssue, refreshStatus, loadSource, restoreRequest, canStartNew, startNew, observe, cancel, run, exportResult }
}
