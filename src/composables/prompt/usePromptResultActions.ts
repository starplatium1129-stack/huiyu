import { ANIMA_HIRES_PRESET, animaResultSize } from '@/config/animaHires'
import type { KreaStyleLoraSelection } from '@/types/generation'
import type { SDParams } from '@/utils/promptBuilderPersistence'
import type { HistorySnapshot } from '@/types/prompt'
import { kreaStyleSnapshot, kreaStylesFromState } from '@/utils/kreaStyleSelection'
import { historyFromResultContext } from '@/utils/resultContext'
import { readStoryOrigin } from '@/utils/artworkNavigation'
import { ref, type ComputedRef, type Ref, onBeforeUnmount, onDeactivated, shallowRef } from 'vue'
import type { DrawEngine } from '@/storage/settingsRepository'
import type { AnimaJobMetadata, AnimaResultContext, AnimaGenerationState, AnimaResult } from '@/types/anima'
import type { ImageTask } from '@/api/runtimeTasks'
import type { GeneratedArtworkInput } from '@/application/artwork/artworkSaveInput'
import { hasRuntimeTasks, isRuntimeTaskId } from '@/platform/desktop/runtime'
import type { ArtworkRecord } from '@/types/artwork'
import type { ResultRestoreOwner } from '@/composables/generation/animaSessionContract'
import type { VideoTransferImage, VideoTransferOwner } from '@/composables/useVideoBridge'
import { confirmShotHandoff } from '@/storage/videoDraftStorage'
import { artworkRepository } from '@/storage/artworkRepository'
import { tempResultOwner } from '@/utils/tempResult'
import { runtimeFetch } from '@/platform/runtimeUrl'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

export type CompareSide = 'previous' | 'current'

type ResultSnapshotArchive =
  | {
      kind: 'anima'
      metadata: AnimaJobMetadata
      context: AnimaResultContext | null
      story: string
      scene: string | null
      taskId?: string
    }
  | {
      kind: 'sd'
      input: Omit<GeneratedArtworkInput, 'blob'>
    }
  | {
      kind: 'moss'
      task: ImageTask
    }

/** 模型会释放上一张结果的 URL。对比窗口独立持有两张快照，关闭或离页时回收。 */
export function useCompareSnapshots<T extends { url: string; sourceKey?: string; archived?: boolean; historyId?: string | number | null }>(options: {
  /** 同步冻结当前结果的业务元数据；轮转时再替换为保活 URL。 */
  build: (sourceUrl: string) => T
}) {
  const prevResult = ref<T | null>(null)
  const lastResult = ref<T | null>(null)
  const compareOpen = ref(false)

  const cloneUrls = new Set<string>()
  const pendingRelease = new Set<string>()
  const archivedBySource = new Map<string, string | number | true>()
  let rotateToken = 0
  let disposed = false

  function withArchived(snap: T, historyId: string | number | null): T {
    return { ...snap, archived: true, historyId: historyId ?? snap.historyId ?? null }
  }

  function markArchived(sourceKey: string, historyId: string | number | null = null) {
    if (!sourceKey) return
    archivedBySource.set(sourceKey, historyId ?? true)
    if (archivedBySource.size > 24) {
      const oldest = archivedBySource.keys().next().value
      if (oldest !== undefined) archivedBySource.delete(oldest)
    }
    if (lastResult.value?.sourceKey === sourceKey) {
      lastResult.value = withArchived(lastResult.value, historyId)
    }
    if (prevResult.value?.sourceKey === sourceKey) {
      prevResult.value = withArchived(prevResult.value, historyId)
    }
  }

  function markSideArchived(side: CompareSide, historyId: string | number | null = null) {
    const target = side === 'previous' ? prevResult.value : lastResult.value
    if (!target) return
    if (target.sourceKey) archivedBySource.set(target.sourceKey, historyId ?? true)
    const updated = withArchived(target, historyId)
    if (side === 'previous') prevResult.value = updated
    else lastResult.value = updated
  }

  async function persistUrl(url: string): Promise<string | null> {
    if (!url.startsWith('blob:')) return url
    try {
      const response = await runtimeFetch(url)
      if (!response.ok) return null
      const blob = await response.blob()
      if (disposed || !blob.size) return null
      const cloned = URL.createObjectURL(blob)
      cloneUrls.add(cloned)
      return cloned
    } catch {
      // Never publish a borrowed engine blob that may be revoked on the next result.
      return null
    }
  }

  function flushPendingRelease() {
    pendingRelease.forEach(url => {
      cloneUrls.delete(url)
      URL.revokeObjectURL(url)
    })
    pendingRelease.clear()
  }

  function discardUrl(url: string) {
    if (!cloneUrls.delete(url)) return
    pendingRelease.delete(url)
    URL.revokeObjectURL(url)
  }

  function release(snap: T | null) {
    if (!snap || !cloneUrls.has(snap.url)) return
    // 对比弹层打开时上一张可能正被引用，延迟到关闭时统一释放；
    // 弹层未打开则立即释放，避免长时间生成时内存持续增长。
    if (compareOpen.value) {
      pendingRelease.add(snap.url)
      if (pendingRelease.size > 8) flushPendingRelease()
    } else {
      discardUrl(snap.url)
    }
  }

  /** 在异步克隆前冻结元数据；连续出图时只发布最新快照。 */
  function rotate(sourceUrl: string) {
    if (disposed) return
    const token = ++rotateToken
    let snapshot: T
    try {
      snapshot = options.build(sourceUrl)
    } catch {
      return
    }
    void (async () => {
      const persistentUrl = await persistUrl(sourceUrl)
      if (!persistentUrl) return
      if (disposed || token !== rotateToken) {
        discardUrl(persistentUrl)
        return
      }
      try {
        release(prevResult.value)
        prevResult.value = lastResult.value
        const sourceKey = snapshot.sourceKey ?? sourceUrl
        const remembered = archivedBySource.get(sourceKey)
        const nextSnap: T = remembered !== undefined
          ? withArchived({ ...snapshot, url: persistentUrl }, remembered === true ? null : remembered)
          : { ...snapshot, url: persistentUrl }
        lastResult.value = nextSnap
      } catch {
        // 元数据构建失败时保留现有快照，并释放尚未展示的克隆。
        discardUrl(persistentUrl)
      }
    })()
  }

  function close() {
    compareOpen.value = false
    flushPendingRelease()
  }

  onDeactivated(close)

  function clear() {
    close()
    rotateToken += 1
    cloneUrls.forEach(url => URL.revokeObjectURL(url))
    cloneUrls.clear()
    pendingRelease.clear()
    archivedBySource.clear()
    prevResult.value = null
    lastResult.value = null
  }

  onBeforeUnmount(() => { disposed = true; clear() })

  return {
    prevResult: prevResult as Ref<T | null>,
    lastResult: lastResult as Ref<T | null>,
    compareOpen,
    rotate,
    markArchived,
    markSideArchived,
    release,
    close,
    clear,
  }
}

export interface ResultSnapshot {
  url: string
  sourceKey: string
  engineLabel?: string
  seed: number | null
  styleLoraId: string | null
  styleLoraStrength?: number
  styleLoras?: KreaStyleLoraSelection[]
  size: string
  sampler: string
  cfg: number
  steps: number
  hires: string
  at: string
  archived?: boolean
  historyId?: string | number | null
  archive?: ResultSnapshotArchive | null
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function snapshotResult(ctx: {
  animaState: Readonly<Ref<AnimaGenerationState>>
  drawEngine: Readonly<Ref<DrawEngine>>
  pb: { sdParams: SDParams; story?: string; sceneId?: string | null }
  sdSize: Readonly<Ref<string>>
  sd: { samplers: Readonly<Ref<readonly string[]>>; resultPrompt?: Readonly<Ref<string | undefined>>; resultTaskId?: Readonly<Ref<string | null | undefined>> }
  displayResultSeed: Readonly<Ref<number | null>>
  resultContext?: Readonly<Ref<AnimaResultContext | null>>
  livePrompt?: Readonly<Ref<string>>
  negativePrompt?: Readonly<Ref<string>>
  legacyResultFields?: () => Partial<GeneratedArtworkInput>
  archivedHistoryId?: string | number | null
}, sourceUrl: string): ResultSnapshot {
  const { animaState, drawEngine, displayResultSeed, pb, sdSize, sd } = ctx
  const metadata = animaState.value.result?.metadata
  const isComfy = drawEngine.value !== 'sd'
  const upscaleOnly = isComfy && metadata?.hiresOnly === true
  const ultraSharp = upscaleOnly && metadata?.hiresUpscaler === '4x-UltraSharp'

  let archive: ResultSnapshotArchive | null = null
  if (isComfy && metadata) {
    const taskId = hasRuntimeTasks() && isRuntimeTaskId(metadata.id) ? metadata.id : undefined
    archive = {
      kind: 'anima',
      metadata: cloneJson(metadata),
      context: animaState.value.resultContext ? cloneJson(animaState.value.resultContext) : null,
      story: String(pb.story || '').trim(),
      scene: pb.sceneId ?? null,
      taskId,
    }
  } else if (!isComfy) {
    const frozenContext = ctx.resultContext?.value ? cloneJson(ctx.resultContext.value) : null
    const legacy = ctx.legacyResultFields ? cloneJson(ctx.legacyResultFields()) : {}
    const taskId = hasRuntimeTasks() && sd.resultTaskId?.value ? sd.resultTaskId.value : undefined
    archive = {
      kind: 'sd',
      input: {
        ...legacy,
        taskId,
        context: frozenContext,
        seed: displayResultSeed.value ?? undefined,
        story: frozenContext?.story,
        scene: frozenContext ? (frozenContext.sceneId ?? null) : undefined,
        parentId: frozenContext?.parentId,
        prompt: sd.resultPrompt?.value || frozenContext?.history?.prompt || ctx.livePrompt?.value || '',
        negative: frozenContext?.history?.negative ?? ctx.negativePrompt?.value ?? '',
      },
    }
  }

  return {
    url: sourceUrl,
    sourceKey: sourceUrl,
    engineLabel: drawEngine.value === 'krea2' ? 'Krea 2' : drawEngine.value === 'anima' ? 'Anima' : 'SD',
    seed: displayResultSeed.value ?? (isComfy ? metadata?.seed ?? null : (pb.sdParams.seedLock && pb.sdParams.seed >= 0 ? pb.sdParams.seed : null)),
    ...kreaStyleSnapshot(isComfy ? metadata ?? { styleLoras: kreaStylesFromState(animaState.value) } : null),
    size: isComfy ? animaResultSize(metadata ?? animaState.value) : sdSize.value,
    sampler: upscaleOnly ? (ultraSharp ? 'euler' : 'Remacri') : isComfy ? (metadata?.sampler ?? animaState.value.sampler) : (pb.sdParams.sampler || sd.samplers.value[0] || '—'),
    cfg: upscaleOnly ? (ultraSharp ? metadata?.hiresCfg ?? ANIMA_HIRES_PRESET.hiresCfg : 0) : isComfy ? (metadata?.cfg ?? animaState.value.cfg) : pb.sdParams.cfg,
    steps: upscaleOnly ? (ultraSharp ? metadata?.hiresSteps ?? ANIMA_HIRES_PRESET.hiresSteps : 0) : isComfy ? (metadata?.steps ?? animaState.value.steps) : pb.sdParams.steps,
    hires: isComfy ? (metadata?.hiresFix === true
      ? (typeof metadata.hiresScale === 'number' ? `×${metadata.hiresScale}` : tComposablesPrompt('ndSwitchOn'))
      : metadata?.hiresFix === false ? tComposablesPrompt('ndSwitchOff') : '—') : (pb.sdParams.hiresFix ? `×${pb.sdParams.hiresScale ?? 1.5}` : tComposablesPrompt('ndSwitchOff')),
    at: new Date().toLocaleTimeString(),
    archived: ctx.archivedHistoryId != null,
    historyId: ctx.archivedHistoryId ?? null,
    archive,
  }
}

export interface GeneratedSceneCapture {
  recipe: HistorySnapshot
  image: Blob
  previewUrl: string
}

interface CapturedSceneFacts {
  context: AnimaResultContext
  meta?: AnimaResult['metadata']
  prompt: string
}

interface SceneCaptureDeps {
  engine: Ref<DrawEngine>
  url: Ref<string>
  busy: Ref<boolean>
  anima: Ref<AnimaGenerationState>
  sdContext: Ref<AnimaResultContext | null>
  sdPrompt: Ref<string | undefined>
  flash: (message: string) => void
}

async function loadGeneratedSceneCapture(facts: CapturedSceneFacts, url: string,
  signal: AbortSignal, image?: Blob): Promise<{ recipe: HistorySnapshot; image: Blob } | null> {
  if (signal.aborted) return null
  const { context, meta, prompt } = facts
  const recipe: HistorySnapshot = {
    ...historyFromResultContext(context),
    ...(meta ? {
      engine: meta.engine, model: meta.modelId, profile: meta.profileId,
      seed: meta.seed, prompt: meta.prompt, negative: meta.negative,
      cfg: meta.cfg, steps: meta.steps, sampler: meta.sampler, scheduler: meta.scheduler,
      width: meta.width, height: meta.height, size: `${meta.width}x${meta.height}`,
      lora: meta.loraId, loraId: meta.loraId, loraStrength: meta.loraStrength,
      loras: meta.loras, ...kreaStyleSnapshot(meta),
      hiresFix: meta.hiresFix, hiresScale: meta.hiresScale, hiresDenoise: meta.hiresDenoise,
      hiresUpscaler: meta.hiresUpscaler ?? undefined, hiresSteps: meta.hiresSteps, hiresCfg: meta.hiresCfg,
    } : { engine: 'sd', prompt }),
  }
  if (!image) {
    const response = await runtimeFetch(url, { signal })
    if (!response.ok) throw new Error(tComposablesPrompt('praReadOutputFailed'))
    image = await response.blob()
  }
  if (signal.aborted) return null
  if (!image.size || !image.type.startsWith('image/')) throw new Error(tComposablesPrompt('praOutputImageExpired'))
  return { recipe, image }
}

/** Own the clicked result, including its image, independently of later form edits. */
export function useGeneratedSceneCapture(deps: SceneCaptureDeps) {
  const capturedScene = shallowRef<GeneratedSceneCapture | null>(null)
  const capturingScene = ref(false)
  let controller: AbortController | null = null

  function closeSceneCapture() {
    controller?.abort()
    controller = null
    if (capturedScene.value) URL.revokeObjectURL(capturedScene.value.previewUrl)
    capturedScene.value = null
  }
  onBeforeUnmount(closeSceneCapture)
  onDeactivated(closeSceneCapture)

  async function captureScene() {
    if (capturingScene.value || capturedScene.value || deps.busy.value || !deps.url.value) return
    const url = deps.url.value
    const engine = deps.engine.value
    const result = engine === 'sd' ? null : deps.anima.value.result
    const context = engine === 'sd' ? deps.sdContext.value : deps.anima.value.resultContext
    const meta = result?.metadata
    const prompt = engine === 'sd' ? deps.sdPrompt.value : meta?.prompt
    // Never substitute current panel settings for missing result facts.
    if (!context || !prompt || (engine !== 'sd' && (!result || !meta))) {
      deps.flash(tComposablesPrompt('praMissingRecordForScene'))
      return
    }
    // Freeze before async capture; panel edits during fetch must not change the selected result's identity or recipe.
    const facts: CapturedSceneFacts = JSON.parse(JSON.stringify({ context, meta, prompt }))
    const imageBlob = result?.blob
    const abort = new AbortController()
    controller = abort
    capturingScene.value = true
    const timeout = setTimeout(() => abort.abort(), 30_000)
    try {
      const captured = await loadGeneratedSceneCapture(facts, url, abort.signal, imageBlob)
      if (!captured || abort.signal.aborted) return
      capturedScene.value = { ...captured, previewUrl: URL.createObjectURL(captured.image) }
    } catch (error) {
      if (controller === abort) deps.flash(error instanceof Error ? error.message : tComposablesPrompt('praCannotReadOutput'))
    } finally {
      clearTimeout(timeout)
      if (controller === abort) controller = null
      capturingScene.value = false
    }
  }
  return { capturedScene, capturingScene, captureScene, closeSceneCapture }
}

type PromptVideoSnapshot = VideoTransferImage
type HistoryVideoSnapshot = Readonly<Pick<ArtworkRecord,
  'image_id' | 'prompt' | 'story' | 'storyOrigin' | 'blueprintId' | 'characterId' | 'outfitId' | 'scene'>>

interface PromptVideoBridgeDeps {
  displayResultUrl: ComputedRef<string> | Ref<string>
  drawEngine: Ref<DrawEngine>
  livePrompt: ComputedRef<string> | Ref<string>
  sdResultPrompt: Ref<string | undefined>
  animaState: Ref<{ result?: { blob?: Blob | null; metadata?: { prompt?: string } } | null }>
  story: () => string
  sceneId: () => string | null
  subject: () => { kind: string; blueprintId?: string | null; characterId?: string; outfitId?: string }
  resultContext: () => AnimaResultContext | null
  getRestoreOwner: () => ResultRestoreOwner
  flash: (message: string) => void
}

async function createPromptVideoActions(flash: PromptVideoBridgeDeps['flash'], shotsPending: Ref<number>) {
  const { createVideoTransfer, checkVideoTransfer, readShotsCount, tagsToVideoProse } = await import('@/composables/useVideoBridge')
  const transfer = createVideoTransfer()
  async function resumePending(owner: VideoTransferOwner) {
    const destination = await transfer.resumePending(owner)
    if (!destination) return false
    checkVideoTransfer(owner)
    shotsPending.value = readShotsCount()
    flash(destination === 'video' ? tComposablesPrompt('praOrigVideoFrameHandoffConfirmed') : tComposablesPrompt('praOrigStoryboardHandoffConfirmed'))
    return true
  }
  async function goToVideo(snapshot: PromptVideoSnapshot, push: (path: string) => Promise<unknown> | void, owner: VideoTransferOwner) {
    const result = await transfer.publish({ ...snapshot, prompt: tagsToVideoProse(snapshot.prompt) }, 'video', owner)
    checkVideoTransfer(owner)
    if (result.reused) flash(tComposablesPrompt('praReusedPendingFrame'))
    await push('/video-studio')
  }
  async function addToShots(snapshot: PromptVideoSnapshot, owner: VideoTransferOwner) {
    const result = await transfer.publish({ ...snapshot, prompt: tagsToVideoProse(snapshot.prompt) }, 'shots', owner)
    checkVideoTransfer(owner)
    shotsPending.value = result.count
    flash(tComposablesPrompt('praAddedToStoryboard', { count: result.count }))
  }
  async function goToShots(push: (path: string) => Promise<unknown> | void, owner: VideoTransferOwner) {
    checkVideoTransfer(owner)
    if (!readShotsCount()) { flash(tComposablesPrompt('praNoShotsYet')); return }
    await confirmShotHandoff()
    checkVideoTransfer(owner)
    await push('/video-studio?mode=shots')
  }
  async function historyImage(entry: HistoryVideoSnapshot, owner: VideoTransferOwner): Promise<PromptVideoSnapshot> {
    checkVideoTransfer(owner)
    const blob = await owner.repository.getImage(entry.image_id || '', owner.signal)
    checkVideoTransfer(owner)
    if (!blob?.size) throw new Error(tComposablesPrompt('praHistoryUnreadable'))
    return {
      blob, prompt: tagsToVideoProse(entry.prompt || entry.story || ''), story: entry.story || '', storyOrigin: entry.storyOrigin,
      blueprintId: entry.blueprintId ?? null, characterId: entry.characterId || entry.storyOrigin?.characterId || '',
      outfitId: entry.outfitId ?? null, sceneId: entry.scene ?? null,
    }
  }
  async function handleHistoryToShots(entry: HistoryVideoSnapshot, owner: VideoTransferOwner) {
    const result = await transfer.publish(await historyImage(entry, owner), 'shots', owner)
    checkVideoTransfer(owner)
    shotsPending.value = result.count
    flash(tComposablesPrompt('praAddedToStoryboard', { count: result.count }))
  }
  async function handleHistoryToShotsBatch(entries: ReadonlyArray<HistoryVideoSnapshot>, owner: VideoTransferOwner) {
    if (!entries.length) return
    let added = 0, unreadable = 0
    for (const entry of entries) {
      checkVideoTransfer(owner)
      let image: PromptVideoSnapshot
      try { image = await historyImage(entry, owner) }
      catch (error) { checkVideoTransfer(owner); unreadable++; console.warn(error); continue }
      // Unknown publication stops here; already confirmed predecessors stay saved.
      try {
        const result = await transfer.publish(image, 'shots', owner)
        checkVideoTransfer(owner)
        shotsPending.value = result.count
      } catch (error) {
        throw new Error(tComposablesPrompt('praBatchPartialError', { added, reason: error instanceof Error ? error.message : '' }), { cause: error })
      }
      added++
    }
    checkVideoTransfer(owner)
    shotsPending.value = readShotsCount()
    flash(unreadable ? tComposablesPrompt('praBatchAddedWithUnreadable', { added, unreadable }) : tComposablesPrompt('praBatchAddedTotal', { added, total: shotsPending.value }))
  }
  return { resumePending, goToVideo, addToShots, goToShots, handleHistoryToShots, handleHistoryToShotsBatch }
}

/** Capture admission before any media read or lazy import. The existing visit
 * owner invalidates on route/session changes, including same-field reconnects. */
export function usePromptVideoBridge(deps: PromptVideoBridgeDeps) {
  const shotsPending = ref(0), transferBusy = ref(false)
  type Actions = Awaited<ReturnType<typeof createPromptVideoActions>>
  let actions: Promise<Actions> | null = null
  function loadActions() {
    return actions ??= createPromptVideoActions(deps.flash, shotsPending)
      .catch(error => { actions = null; throw error })
  }
  async function runTransfer(work: (owner: VideoTransferOwner, actions: Promise<Actions>) => Promise<void>) {
    if (transferBusy.value) return
    transferBusy.value = true
    const controller = new AbortController()
    let owner: VideoTransferOwner | undefined
    try {
      const visit = deps.getRestoreOwner(), repository = artworkRepository
      const signal = AbortSignal.any([visit.signal, controller.signal])
      owner = {
        repository, logicalOwner: tempResultOwner(), signal,
        current: () => !signal.aborted && visit.current() && repository === artworkRepository,
      }
      if (!owner.current()) return
      await work(owner, loadActions())
    } catch (error) {
      if (!owner || owner.current()) {
        deps.flash(error instanceof Error ? error.message : tComposablesPrompt('praHandoffFailed'))
        console.warn(error)
      }
    } finally { controller.abort(); transferBusy.value = false }
  }
  async function captureResult(owner: VideoTransferOwner): Promise<PromptVideoSnapshot | null> {
    const displayUrl = deps.displayResultUrl.value, engine = deps.drawEngine.value
    if (!displayUrl) { deps.flash(tComposablesPrompt('praNoOutputForVideo')); return null }
    const result = engine === 'sd' ? null : deps.animaState.value.result
    if (engine !== 'sd' && !result) { deps.flash(tComposablesPrompt('praOutputUnreadableRestore')); return null }
    const subject = deps.subject(), context = deps.resultContext()
    const snapshot = {
      prompt: (engine === 'sd' ? deps.sdResultPrompt.value : result?.metadata?.prompt) || deps.livePrompt.value || '',
      story: context?.story ?? (deps.story() || ''),
      storyOrigin: readStoryOrigin(context?.history?.storyOrigin),
      blueprintId: context ? (context.blueprintId ?? null)
        : (subject.kind === 'popular' ? (subject.blueprintId ?? null) : deps.sceneId()),
      characterId: context ? (context.characterId || context.char || '') : (subject.kind === 'popular' ? subject.characterId ?? '' : ''),
      outfitId: context ? (context.outfitId ?? null) : (subject.kind === 'popular' ? (subject.outfitId ?? null) : null),
      sceneId: context ? (context.sceneId ?? null) : deps.sceneId(),
    }
    if (result?.blob) return { ...snapshot, blob: result.blob }
    // Start URL-only reads now; a later canvas clear can revoke its Blob URL.
    try {
      const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(30_000)])
      const response = await runtimeFetch(displayUrl, { cache: 'no-store', signal })
      if (!owner.current()) return null
      if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw new Error(tComposablesPrompt('praOutputRespUnreadable'))
      const blob = await response.blob()
      if (!owner.current()) return null
      if (!blob.size) throw new Error(tComposablesPrompt('praOutputDataUnreadable'))
      return { ...snapshot, blob }
    } catch (error) {
      if (owner.current()) { deps.flash(tComposablesPrompt('praOutputProcessFailed')); console.warn(error) }
      return null
    }
  }
  function captureHistory(entry: ArtworkRecord): HistoryVideoSnapshot {
    return {
      image_id: entry.image_id, prompt: entry.prompt, story: entry.story, storyOrigin: readStoryOrigin(entry.storyOrigin),
      blueprintId: entry.blueprintId, characterId: entry.characterId, outfitId: entry.outfitId, scene: entry.scene,
    }
  }
  function goToVideo(push: (path: string) => Promise<unknown> | void) {
    return runTransfer(async (owner, loading) => {
      const reading = captureResult(owner), tools = await loading
      if (!owner.current() || await tools.resumePending(owner)) return
      const snapshot = await reading
      if (snapshot && owner.current()) await tools.goToVideo(snapshot, push, owner)
    })
  }
  function addToShots() {
    return runTransfer(async (owner, loading) => {
      const reading = captureResult(owner), tools = await loading
      if (!owner.current() || await tools.resumePending(owner)) return
      const snapshot = await reading
      if (snapshot && owner.current()) await tools.addToShots(snapshot, owner)
    })
  }
  function goToShots(push: (path: string) => Promise<unknown> | void) {
    return runTransfer(async (owner, loading) => { await (await loading).goToShots(push, owner) })
  }
  function handleHistoryToShots(entry: ArtworkRecord) {
    return runTransfer(async (owner, loading) => {
      const snapshot = captureHistory(entry), tools = await loading
      if (owner.current() && !await tools.resumePending(owner)) await tools.handleHistoryToShots(snapshot, owner)
    })
  }
  function handleHistoryToShotsBatch(entries: ArtworkRecord[]) {
    return runTransfer(async (owner, loading) => {
      const snapshots = entries.map(captureHistory), tools = await loading
      if (owner.current() && !await tools.resumePending(owner)) await tools.handleHistoryToShotsBatch(snapshots, owner)
    })
  }
  async function refreshShotsPending() {
    const owner = deps.getRestoreOwner()
    try {
      const { readShotsCount } = await import('@/composables/useVideoBridge')
      if (owner.current()) shotsPending.value = readShotsCount()
    } catch { /* Preserve the last count when storage is unavailable. */ }
  }
  return { shotsPending, transferBusy, refreshShotsPending, goToVideo, addToShots, goToShots, handleHistoryToShots, handleHistoryToShotsBatch }
}
