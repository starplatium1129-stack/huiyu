import { normalizeMangaPreview } from '../../utils/mangaPixelPreview'
import { computed, onScopeDispose, ref, shallowReactive, shallowRef, watch, type Ref } from 'vue'
import {
  mangaManifest, type MangaJob, type MangaLinePolarity, fetchMangaTaskResult, mangaLineIndex,
} from '@/api/mangaApi'
import { downloadDrawingPng, inspectDrawingImage, type DrawingImage } from '../../utils/drawingImage'
import { blobArtworkResult } from '../tasks/taskArtwork'
import type { ArtworkRecord } from '@/types/artwork'
import { createImageTaskArchiver } from '@/composables/tasks/useImageTaskSession'
import { tComposablesMedia } from '@/i18n/composablesMedia'

/** Local import preview only. Raw bytes and polarity are sent separately to the native worker. */
async function previewMangaLines(image: DrawingImage, polarity: MangaLinePolarity, signal: AbortSignal): Promise<Blob> {
  const inverted = polarity !== 'black-on-white'
  const processed = await import('@/workers/offscreenImages').then(worker => worker.runOffscreenImage({
    kind:'line-preview', blob:image.blob, width:image.width, height:image.height, inverted,
  }, signal)).catch(() => null)
  signal.throwIfAborted()
  if (processed) return processed.blob
  const bitmap = await createImageBitmap(image.blob)
  try {
    signal.throwIfAborted()
    const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error(tComposablesMedia('mangaLinePreviewFailed'))
    ctx.fillStyle = polarity === 'black-on-white' ? '#fff' : '#000'
    ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.drawImage(bitmap, 0, 0)
    return await normalizeMangaPreview(canvas, ctx, polarity !== 'black-on-white')
  } finally { bitmap.close() }
}
/** Imported previews have no task; retain their upload identity on save retries. */
function mangaLineResult(blob: Blob, details: {id:string; width:number; height:number; metadata:Record<string, unknown>; name?:string}, checkInput: () => void, source?: ArtworkRecord) {
  const record: ArtworkRecord = {
    id: `manga-lineart-${details.id}`, timestamp: Date.now(), engine: 'manga-screen', provider: 'local', artifactKind: 'lineart',
    sceneTitle: tComposablesMedia('mangaLineTitle', { title: source?.sceneTitle || details.name || tComposablesMedia('mangaImageFallback') }), parent_id: source?.id ?? null,
    character: source?.character ?? '', characterId: source?.characterId, subject: source?.subject,
    outfitId: source?.outfitId, blueprintId: source?.blueprintId, project: source?.project ?? '',
    width: details.width, height: details.height,
    size: `${details.width} × ${details.height}`, image_url: '', favorite: false, version: 1,
    // i18n-ignore: persisted artwork tag identifier
    prompt: '', manual_tags: ['线稿'], postprocess: structuredClone(details.metadata),
  }
  return blobArtworkResult(blob, record, checkInput)
}

interface ImportedPreview {
  url: string
  result: ReturnType<typeof mangaLineResult>
  saveState: Ref<'new' | 'pending' | 'saved'>
}

export type MangaLineMode = 'none' | 'auto' | 'external'
const message = (e: unknown) => e instanceof Error ? e.message : tComposablesMedia('mangaLineOpFailed')
export function useMangaLines(options: { signal: AbortSignal; check: () => void; checkInput: () => void; locked: () => boolean; outputSaveLocked: () => boolean; loading: Ref<boolean>; exporting: Ref<boolean>;
  source: () => ArtworkRecord | undefined; onSaved: () => void }) {
  const archiveImage = createImageTaskArchiver(options.check, options.signal)
  const mode = ref<MangaLineMode>('auto'), polarity = ref<MangaLinePolarity>('black-on-white'), stretch = ref(false)
  const imported = shallowRef<DrawingImage | null>(null)
  // One import, at most two encoded previews. Each keeps its own save/retry identity.
  const inputs = shallowReactive(new Map<MangaLinePolarity, ImportedPreview>())
  const outputUrl = ref(''), outputBlob = shallowRef<Blob | null>(null), expected = shallowRef<MangaJob | null>(null)
  const selected = ref<'input' | 'output'>('input'), error = ref(''), notice = ref(''), downloaded = ref(false)
  const outputSaved = ref(false)
  const revision = ref(0), preparedPolarity = ref<MangaLinePolarity | null>(null)
  let sequence = 0
  const signature = computed(() => mode.value === 'external' ? `${revision.value}:${polarity.value}:${stretch.value}` : mode.value)
  const inputPreview = computed(() => preparedPolarity.value === polarity.value ? inputs.get(polarity.value) : undefined)
  const inputReady = computed(() => !!inputPreview.value)
  const previewUrl = computed(() => selected.value === 'input' ? inputPreview.value?.url ?? '' : outputUrl.value)
  const previewAvailable = computed(() => !!imported.value || !!expected.value)
  const saved = computed(() => selected.value === 'input' ? inputPreview.value?.saveState.value === 'saved' : outputSaved.value)
  const saveReady = computed(() => selected.value === 'input' ? inputReady.value
    : !!expected.value?.resultAvailable && expected.value.task.outputs.includes(mangaLineIndex(expected.value!)))
  const saveDisabled = computed(() => !saveReady.value || saved.value || (selected.value === 'output' ? options.outputSaveLocked() : options.locked()))
  const unsaved = computed(() => [...inputs.values()].some(input => input.saveState.value === 'pending'))
  const caption = computed(() => selected.value === 'input' ? imported.value
    ? tComposablesMedia('mangaLineImportPreviewMeta', { name: imported.value.name, width: imported.value.width, height: imported.value.height }) : tComposablesMedia('mangaLineNoImport')
    : expected.value?.lineart ? tComposablesMedia('mangaLineResultMeta', { label: expected.value.operation === 'lineart' ? tComposablesMedia('mangaLineExtractedLabel') : tComposablesMedia('mangaLineTaskLabel'), width: expected.value.lineart.width, height: expected.value.lineart.height }) : tComposablesMedia('mangaLineNoResult'))
  const choices = computed(() => [
    ...(imported.value ? [{value:'input',label:tComposablesMedia('mangaLineChoiceImport')}] : []),
    ...(expected.value ? [{value:'output',label:expected.value.operation === 'lineart' ? tComposablesMedia('mangaLineChoiceExtracted') : tComposablesMedia('mangaLineChoiceTask')}] : []),
  ])
  function setUrl(target: Ref<string>, blob: Blob | null) {
    if (target.value) URL.revokeObjectURL(target.value)
    target.value = blob ? URL.createObjectURL(blob) : ''
  }
  function clearInputs() {
    for (const input of inputs.values()) URL.revokeObjectURL(input.url)
    inputs.clear()
    preparedPolarity.value = null
    imported.value = null
  }
  async function prepare(file?: File) {
    if (options.locked()) return false
    const current = ++sequence
    options.loading.value = true; error.value = ''; notice.value = ''
    try {
      options.checkInput()
      const image = file ? await inspectDrawingImage(file, file.name) : imported.value
      if (!image) return false
      if (Math.max(image.width, image.height) > mangaManifest.maxInputSide || image.width * image.height > mangaManifest.maxInputPixels)
        throw new Error(tComposablesMedia('mangaLineSizeLimit'))
      const selectedPolarity = polarity.value
      if (file || !inputs.has(selectedPolarity)) {
        const blob = await previewMangaLines(image, selectedPolarity, options.signal)
        options.checkInput(); if (current !== sequence) return false
        const result = mangaLineResult(blob, {id:`import-${crypto.randomUUID()}`, width:image.width, height:image.height, name:image.name,
          metadata:{operation:'lineart-import', sourceName:image.name, sourcePolarity:selectedPolarity,
            // i18n-ignore: persisted postprocess metadata marker
            polarity:'black-on-white', stage:'import-preview', processorVersion:mangaManifest.schemaVersion, validation:'导入预览'}}, options.checkInput, options.source())
        const url = URL.createObjectURL(blob)
        // Do not discard a usable preview if a replacement failed to load.
        if (file) clearInputs()
        inputs.set(selectedPolarity, { url, result, saveState: ref('new') })
      }
      imported.value = image; preparedPolarity.value = selectedPolarity; selected.value = 'input'
      if (file) { revision.value++; stretch.value = false; mode.value = 'external' }
      return true
    } catch (e) { if (!options.signal.aborted) error.value = message(e); return false }
    finally { if (current === sequence) options.loading.value = false }
  }
  watch(polarity, () => { if (imported.value) void prepare() })
  function remove() {
    if (options.locked()) return
    clearInputs()
    revision.value++; stretch.value = false; error.value = ''; notice.value = ''
    if (mode.value === 'external') mode.value = 'none'
    if (selected.value === 'input' && expected.value) selected.value = 'output'
  }
  async function readOutput() {
    if (options.loading.value || !expected.value?.lineart) return
    const current = expected.value
    options.loading.value = true; error.value = ''; notice.value = ''
    try {
      options.check()
      const blob = await fetchMangaTaskResult(current, options.signal, 'lineart')
      const image = await inspectDrawingImage(blob, tComposablesMedia('mangaLineTaskName'))
      options.check()
      if (expected.value?.id !== current.id) return
      if (image.width !== current.lineart!.width || image.height !== current.lineart!.height) throw new Error(tComposablesMedia('mangaLineSizeMismatch'))
      outputBlob.value = blob; setUrl(outputUrl, blob)
    } catch (e) { if (!options.signal.aborted) error.value = tComposablesMedia('mangaLineReadRetry', { error: message(e) }) }
    finally { options.loading.value = false }
  }
  function accept(job: MangaJob) {
    if (!job.resultAvailable || !job.lineart || !job.task.outputs.includes(mangaLineIndex(job))) return false
    if (expected.value?.id !== job.id) {
      outputBlob.value = null; outputSaved.value = false
      setUrl(outputUrl, null); downloaded.value = false
    }
    expected.value = job; selected.value = 'output'
    return true
  }
  async function save() {
    if (saveDisabled.value) return
    const selection = selected.value, output = selection === 'output'
    const current = expected.value, input = inputPreview.value
    const isCurrent = () => output ? expected.value?.id === current!.id : inputPreview.value === input
    const isSelected = () => selected.value === selection && isCurrent()
    options.exporting.value = true; error.value = ''; notice.value = ''
    try {
      options.check()
      if (!output) input!.saveState.value = 'pending'
      if (output) await archiveImage(current!.task, outputBlob.value, mangaLineIndex(current!), options.source())
      else await input!.result.save()
      options.check()
      if (isCurrent()) { if (output) outputSaved.value = true; else input!.saveState.value = 'saved' }
      if (isSelected()) notice.value = tComposablesMedia('mangaLineSavedNotice')
      options.onSaved()
    } catch (e) { if (!options.signal.aborted && isSelected()) error.value = tComposablesMedia('mangaLineSaveRetry', { error: message(e) }) }
    finally { options.exporting.value = false }
  }
  async function download() {
    if (options.locked()) return
    const selection = selected.value, output = selection === 'output'
    const current = expected.value, input = inputPreview.value
    const blob = output ? outputBlob.value : input?.result.blob
    if (!blob) return
    const isCurrent = () => output ? expected.value?.id === current!.id : inputPreview.value === input
    const isSelected = () => selected.value === selection && isCurrent()
    options.exporting.value = true; error.value = ''; notice.value = ''
    try {
      options.check()
      const id = output ? current!.id.slice(0, 8) : tComposablesMedia('mangaLineImportCopyId')
      if (await downloadDrawingPng(blob, tComposablesMedia('mangaLineFileName', { id }))) {
        options.check()
        if (output && isCurrent()) downloaded.value = true
        if (isSelected()) notice.value = tComposablesMedia('mangaLineDownloadedNotice')
      }
    } catch (e) { if (!options.signal.aborted && isSelected()) error.value = message(e) }
    finally { options.exporting.value = false }
  }
  function reset() {
    sequence++; clearInputs(); outputBlob.value = null; expected.value = null
    setUrl(outputUrl, null); outputSaved.value = false; downloaded.value = false
    if (mode.value === 'external') mode.value = 'none'
    selected.value = 'input'; stretch.value = false; error.value = ''; notice.value = ''
  }
  onScopeDispose(() => { sequence++; clearInputs(); setUrl(outputUrl, null) })
  return {mode, polarity, stretch, imported, signature, selected, error, notice, expected, outputBlob, unsaved, saved, saveDisabled,
    previewUrl, previewAvailable, caption, choices, inputReady, prepare, remove, accept, readOutput, save, download, reset}
}
