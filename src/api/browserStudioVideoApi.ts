import { ApiClientError, apiClient } from './client'
import { tApiVideo } from '../i18n/apiVideo'
import { acceptVideoRequest, cancelVideoRequest, videoJobResponse } from './videoRequests'
import { fetchVideoStatus, uploadStudioDialogueAudio, uploadVideoImage, wan720DurationLimit, WAN_720_MAX_SECONDS, WAN_A14B_VIDEO_MODEL, type VideoJob } from './videoApi'
import { hasRuntimeTasks } from '../platform/desktop/runtime'
import {
  decodeStudioVideoBoard,
  gpuQueue,
  type StudioVideoBatch,
  type StudioVideoBoard,
  type StudioVideoPort,
  type StudioVideoRun,
  type StudioVideoTemplate,
} from './studioVideoApi'
import { kvGet, kvUpdate } from '@/platform/web/kvStore'
import { browserStudioVideoKey, recoverLegacyStudioClips } from '@/platform/web/legacyStudioClips'
import { runtimeFetch, runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { newTaskRequestDraft } from '@/storage/taskRequestDraft'
import { tempResultOwner, sameTempResultOwner } from '@/utils/tempResult'
import { imageBlobDigest } from '@/utils/imageMedia'
import type { StudioProjectRepository } from '@/storage/studioProjectRepository'

const wan = WAN_A14B_VIDEO_MODEL
const portrait = 'musetalk-1.5'
const modelFor = (mode: StudioVideoRun['settings']['mode']) => (mode === 'dialogue' ? portrait : wan)
const templates: StudioVideoTemplate[] = [
  { id: 'wan22-flf', version: 1, get label() { return tApiVideo('tplWanFlf') }, mode: 'first-last' },
  { id: 'wan22-i2v', version: 1, get label() { return tApiVideo('tplWanI2v') }, mode: 'first' },
  {
    id: 'dialogue-audio',
    version: 1,
    get label() { return tApiVideo('tplDialogue') },
    mode: 'dialogue',
    steps: { fast: 1, standard: 1, quality: 1 },
  },
]
const active = (r: StudioVideoRun) => r.status === 'queued' || r.status === 'running'
function rejected(message: string) {
  return new ApiClientError(message, { kind: 'http', status: 400, responseBody: { submissionNotAccepted: true } })
}

/** The GPU and receipt belong to the native service. IndexedDB keeps the frozen shot and the imported clip. */
export function captureBrowserStudioVideoApi(
  projectId: string,
  repo: StudioProjectRepository
): StudioVideoPort | null {
  let owner: ReturnType<typeof tempResultOwner>
  try {
    owner = tempResultOwner()
  } catch {
    return null
  }
  if (owner.kind !== 'web' || hasRuntimeTasks()) return null
  const resource = runtimeResourceIdentity()
  const key = browserStudioVideoKey(projectId, owner.sourceProfileId)
  function check(signal: AbortSignal) {
    signal.throwIfAborted()
    repo.assertCurrent()
    if (hasRuntimeTasks() || !sameTempResultOwner(owner) || runtimeResourceIdentity() !== resource)
      throw new Error(tApiVideo('browserOwnerChanged'))
  }
  function rows(value: unknown): StudioVideoRun[] {
    if (value === null) return []
    if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1 || !('runs' in value))
      throw new Error(tApiVideo('browserRunsUnreadable'))
    return decodeStudioVideoBoard({ templates, runs: value.runs }, projectId).runs
  }
  const read = async () => rows(await kvGet(key))
  async function change(signal: AbortSignal, edit: (saved: StudioVideoRun[]) => StudioVideoRun[]) {
    check(signal)
    return (
      await kvUpdate(key, (raw) => {
        check(signal)
        return { version: 1, runs: edit(rows(raw)) }
      })
    ).runs
  }
  function request(run: StudioVideoRun, input: Record<string, unknown> = {}) {
    return {
      ...newTaskRequestDraft('video', input, false),
      key: 'studio-video-' + run.batchId,
      submitted: true,
      ...(run.taskId ? { taskId: run.taskId } : {}),
    }
  }
  const availability = new Map<string, { checkedAt: number; reason: string }>()
  async function modelStatus(signal: AbortSignal, modelId: string) {
    const cached = availability.get(modelId)
    if (cached && Date.now() - cached.checkedAt < 20_000) return cached.reason
    try {
      const status = await fetchVideoStatus(signal, modelId)
      check(signal)
      const model = status.models.find((m) => m.id === modelId)
      const unavailable =
        status.provider !== 'native'
          ? tApiVideo('enableNativeEngine')
          : !model?.available || !model.executable
            ? model?.reason ||
              (modelId === portrait ? tApiVideo('prepareMuseTalk') : tApiVideo('prepareWanI2v'))
            : ''
      availability.set(modelId, { checkedAt: Date.now(), reason: unavailable })
      return unavailable
    } catch (e) {
      check(signal)
      return e instanceof Error ? e.message : tApiVideo('localModelUnreadable')
    }
  }
  async function settle(before: StudioVideoRun, next: StudioVideoRun, signal: AbortSignal) {
    if (
      before.status === next.status &&
      before.taskId === next.taskId &&
      before.clipVersionId === next.clipVersionId &&
      before.cancelRequested === next.cancelRequested &&
      before.gpuRetry?.attempt === next.gpuRetry?.attempt &&
      before.gpuRetry?.cause === next.gpuRetry?.cause &&
      before.error === next.error
    )
      return next
    const { liveProgress, ...durable } = next
    const saved = await change(signal, (current) =>
      current.map((r) => {
        if (r.id !== before.id || !active(r)) return r
        if (r.taskId && durable.taskId && r.taskId !== durable.taskId)
          throw new Error(tApiVideo('receiptIdMismatch'))
        if (r.status === 'running' && durable.status === 'queued') return r
        return {
          ...durable,
          taskId: r.taskId || durable.taskId,
          cancelRequested: r.cancelRequested || durable.cancelRequested,
        }
      })
    )
    const stored = saved.find((r) => r.id === before.id)
    return stored && active(stored) ? { ...stored, liveProgress } : stored || next
  }
  async function applyJob(run: StudioVideoRun, job: VideoJob, signal: AbortSignal) {
    check(signal)
    const modelId = modelFor(run.settings.mode)
    if (
      job.provider !== 'native' ||
      job.modelId !== modelId ||
      job.seed !== run.settings.seed ||
      (run.taskId && run.taskId !== job.id)
    )
      throw new Error(tApiVideo('jobShotMismatch'))
    const info = job as VideoJob & {
      previewDataUrl?: string
      progressText?: string
      resultBytes?: number
      resultSha256?: string
      metadata?: { gpuRetry?: StudioVideoRun['gpuRetry'] }
    }
    const next = {
      ...run,
      taskId: job.id,
      gpuRetry: info.metadata?.gpuRetry ?? run.gpuRetry,
      liveProgress: { value: job.progress, message: info.progressText, previewDataUrl: info.previewDataUrl },
      error: job.error,
    }
    if (job.needsReview || job.unknown)
      return settle(
        run,
        { ...next, status: 'running', liveProgress: { ...next.liveProgress, message: tApiVideo('checkingOriginalTask') } },
        signal
      )
    if (job.status === 'succeeded') {
      const path = '/api/video/jobs/' + encodeURIComponent(job.id) + '/result'
      if (!job.resultAvailable || job.resultUrl !== path) throw new Error(tApiVideo('clipSaving'))
      const versionId = 'studio-clip-' + run.id
      const snapshot = await repo.getProject(projectId)
      const saved = snapshot.versions.find((v) => v.id === versionId)
      if (
        saved &&
        (saved.source.kind !== 'generation' ||
          saved.source.taskId !== job.id ||
          (info.resultSha256 && saved.sha256 !== info.resultSha256))
      )
        throw new Error(tApiVideo('clipIdOccupied'))
      if (!saved) {
        const result = await runtimeFetch(path, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
          redirect: 'error',
        })
        if (!result.ok) throw new Error(tApiVideo('clipReadFailed'))
        const blob = await result.blob()
        check(signal)
        if (
          (typeof info.resultBytes === 'number' && info.resultBytes !== blob.size) ||
          (info.resultSha256 && (await imageBlobDigest(blob, () => check(signal))).sha256 !== info.resultSha256)
        )
          throw new Error(tApiVideo('clipDigestFailed'))
        await repo.importAsset({
          versionId,
          title: tApiVideo('clipTitle', { title: run.shotTitle.slice(0, 65) }),
          kind: 'clip',
          blob,
          source: {
            kind: 'generation',
            taskId: job.id,
            outputIndex: 0,
            modelId,
            inputVersionIds: [run.firstVersionId, run.lastVersionId, run.audioVersionId].filter(
              (id): id is string => !!id
            ),
            prompt: run.settings.prompt,
            seed: job.seed,
            width: job.width,
            height: job.height,
          },
        })
      }
      const shot = snapshot.shots.find((item) => item.id === run.shotId)
      if (
        shot &&
        shot.revision === run.shotRevision &&
        shot.currentClipVersionId !== versionId &&
        repo.selectBrowserClip
      ) {
        try {
          await repo.selectBrowserClip(shot, versionId, job.id)
        } catch (error) {
          check(signal)
          const latest = (await repo.getProject(projectId)).shots.find((item) => item.id === shot.id)
          if (!latest || (latest.revision === shot.revision && latest.currentClipVersionId !== versionId))
            throw error
        }
      }
      return settle(run, { ...next, status: 'succeeded', clipVersionId: versionId }, signal)
    }
    return settle(
      run,
      {
        ...next,
        status: job.status === 'cancelling' ? 'running' : job.status,
        cancelRequested: run.cancelRequested || job.status === 'cancelling',
      },
      signal
    )
  }
  async function observe(run: StudioVideoRun, signal: AbortSignal): Promise<StudioVideoRun> {
    const draft = request(run)
    const receipt = await apiClient.request<Record<string, unknown>>(
      '/api/video/requests/' + encodeURIComponent(draft.key),
      {
        signal,
        cache: 'no-store',
        cachePolicy: 'bypass',
        timeoutMs: 15_000,
      }
    )
    check(signal)
    if (receipt.ok !== true || receipt.requestKey !== draft.key) throw new Error(tApiVideo('receiptCredentialMismatch'))
    if (receipt.rejected && typeof receipt.rejected === 'object' && 'message' in receipt.rejected)
      return settle(
        run,
        {
          ...run,
          status:
            'code' in receipt.rejected && receipt.rejected.code === 'VIDEO_REQUEST_CANCELLED'
              ? 'cancelled'
              : 'failed',
          error: String(receipt.rejected.message),
        },
        signal
      )
    if (receipt.job === null)
      return receipt.cancelRequested === true
        ? settle(run, { ...run, status: 'cancelled' }, signal)
        : { ...run, statusLabel: tApiVideo('waitingReceipt') }
    return applyJob(run, videoJobResponse(receipt, run.taskId || undefined).job, signal)
  }
  let recoveredLegacy = false
  async function list(signal: AbortSignal): Promise<StudioVideoBoard> {
    check(signal)
    const [saved, motionIssue, audioIssue] = await Promise.all([
      read(),
      modelStatus(signal, wan),
      modelStatus(signal, portrait),
    ])
    const runs: StudioVideoRun[] = []
    for (const run of saved) {
      if (!active(run)) {
        runs.push(run)
        continue
      }
      try {
        runs.push(await observe(run, signal))
      } catch (e) {
        check(signal)
        runs.push({
          ...run,
          statusLabel: tApiVideo('waitingCheck'),
          liveProgress: { message: e instanceof Error ? e.message : tApiVideo('retryReadLater') },
        })
      }
    }
    check(signal)
    if (!recoveredLegacy)
      recoveredLegacy = await recoverLegacyStudioClips(repo, projectId, runs, () => check(signal))
    check(signal)
    return { templates, runs, modelIssues: { first: motionIssue, 'first-last': motionIssue, dialogue: audioIssue } }
  }
  async function submit(batch: StudioVideoBatch, signal: AbortSignal): Promise<StudioVideoBoard> {
    check(signal)
    const previous = (await read()).find((r) => r.batchId === batch.id)
    if (previous) return list(signal)
    if (batch.shots.length !== 1 || batch.shots[0]?.framePlan)
      throw rejected(tApiVideo('browserSingleShotOnly'))
    const choice = batch.shots[0]!
    const modelId = modelFor(choice.mode)
    const reason = await modelStatus(signal, modelId)
    if (reason) throw rejected(reason)
    const data = await repo.getProject(projectId)
    const shot = data.shots.find((s) => s.id === choice.shotId)
    if (
      !shot ||
      shot.revision !== choice.expectedRevision ||
      !shot.firstVersionId ||
      (choice.mode === 'first-last' && !shot.lastVersionId) ||
      (choice.mode === 'dialogue' && !shot.audioVersionId)
    )
      throw rejected(tApiVideo('shotChangedRecheck'))
    const { mode, camera, motion, quality, resolution, seconds } = choice
    if (mode !== 'dialogue' && resolution === 720 && seconds > WAN_720_MAX_SECONDS) throw rejected(wan720DurationLimit())
    const seed = choice.seed ?? crypto.getRandomValues(new Uint32Array(1))[0] >>> 1
    const prompt = choice.prompt?.trim() || shot.prompt.trim() || shot.title
    const lastId = mode === 'first-last' ? shot.lastVersionId : null
    const audioId = mode === 'dialogue' ? shot.audioVersionId : null
    const template = templates.find((t) => t.mode === mode && (!choice.templateId || t.id === choice.templateId))
    if (!template) throw rejected(tApiVideo('templateUnavailable'))
    const names: string[] = []
    let audio: Awaited<ReturnType<typeof uploadStudioDialogueAudio>> | undefined
    try {
      for (const id of [shot.firstVersionId, lastId]) {
        if (!id) continue
        const version = data.versions.find((v) => v.id === id)
        if (
          !version ||
          !['image/png', 'image/jpeg', 'image/webp'].includes(version.mime) ||
          version.bytes > 20 * 1024 * 1024
        )
          throw rejected(tApiVideo('frameImageLimit'))
        const original = await repo.readOriginal(version, signal)
        check(signal)
        const uploaded = await uploadVideoImage(original, 'studio-frame', signal)
        if (uploaded.bytes !== original.size) throw rejected(tApiVideo('frameSizeMismatch'))
        names.push(uploaded.name)
      }
      if (audioId) {
        const version = data.versions.find((v) => v.id === audioId)
        if (!version || version.mime !== 'audio/wav' || version.bytes > 20 * 1024 * 1024)
          throw rejected(tApiVideo('dialogueAudioLimit'))
        const original = await repo.readOriginal(version, signal)
        check(signal)
        audio = await uploadStudioDialogueAudio(original, signal)
      }
    } catch (e) {
      check(signal)
      throw rejected(e instanceof Error ? e.message : tApiVideo('shotMediaNotReady'))
    }
    const latest = (await repo.getProject(projectId)).shots.find((s) => s.id === shot.id)
    if (latest?.revision !== shot.revision) throw rejected(tApiVideo('shotChangedDuringPrep'))
    const run: StudioVideoRun = {
      id: batch.id,
      batchId: batch.id,
      projectId,
      shotId: shot.id,
      shotTitle: shot.title,
      shotRevision: shot.revision,
      firstVersionId: shot.firstVersionId,
      lastVersionId: lastId,
      audioVersionId: audioId,
      settings: { mode, camera, motion, quality, resolution, seconds, seed, prompt },
      templateId: template.id,
      templateVersion: template.version,
      status: 'queued',
      createdAt: Date.now(),
      taskId: null,
      clipVersionId: null,
    }
    let inserted = false
    await change(signal, (saved) => {
      if (saved.some((r) => r.batchId === batch.id)) return saved
      if (saved.some((r) => r.shotId === shot.id && active(r))) throw rejected(tApiVideo('shotHasActiveTask'))
      inserted = true
      return [run, ...saved]
    })
    if (inserted) {
      const draft = request(run, {
        modelId,
        image: names[0],
        ...(lastId ? { lastFrame: names[1] } : {}),
        aspectRatio: 'original',
        ...(audio
          ? {
              drivingAudio: audio.name,
              audioFrames: audio.audioFrames,
              duration: [2, 3, 5, 10, 15].find((s) => s * 25 >= audio.audioFrames),
              steps: 1,
            }
          : { wanResolution: resolution, duration: seconds, steps: quality === 'quality' ? 8 : 4 }),
        seed,
        prompt,
        camera: { fixed: 'still', push: 'push', pull: 'pull', pan: 'pan-tripod', track: 'track-lateral' }[camera],
        motion: { low: 'subtle', medium: 'natural', high: 'expressive' }[motion],
        quality: quality === 'quality' ? 'fine' : quality,
      })
      try {
        check(signal)
        const job = await acceptVideoRequest(draft, { signal })
        if ('shots' in job) throw new Error(tApiVideo('shotReceiptTypeMismatch'))
        await applyJob(run, job, signal)
      } catch {
        check(signal) /* The saved identity is reconciled by list, including definitive rejections. */
      }
    }
    return list(signal)
  }
  return {
    kind: 'browser',
    journalKey: key + '-pending',
    list,
    submit,
    async selectCurrent(shotId, runId, expectedRevision, signal) {
      check(signal)
      const run = (await read()).find(
        (item) => item.id === runId && item.shotId === shotId && item.status === 'succeeded'
      )
      if (!run?.clipVersionId || !run.taskId || !repo.selectBrowserClip)
        throw new Error(tApiVideo('noRecoverableClip'))
      const shot = (await repo.getProject(projectId)).shots.find((item) => item.id === shotId)
      if (!shot) throw new Error(tApiVideo('originalShotMissing'))
      if (shot.currentClipVersionId !== run.clipVersionId) {
        if (shot.revision !== expectedRevision) throw new Error(tApiVideo('shotChangedReselect'))
        check(signal)
        await repo.selectBrowserClip(shot, run.clipVersionId, run.taskId)
      }
      return list(signal)
    },
    async cancel(id, signal) {
      check(signal)
      const run = (await read()).find((r) => r.id === id)
      if (run && active(run)) {
        const job = await cancelVideoRequest(request(run), signal)
        if (job && 'shots' in job) throw new Error(tApiVideo('cancelReceiptTypeMismatch'))
        if (job) {
          const cancelling = await settle(run, { ...run, cancelRequested: true }, signal)
          if (active(cancelling)) await applyJob(cancelling, job, signal)
        } else await settle(run, { ...run, status: 'cancelled' }, signal)
      }
      return list(signal)
    },
    async queue(signal, paused) {
      check(signal)
      const result = await gpuQueue(signal, paused)
      check(signal)
      return result
    },
    async preview() {
      throw new Error(tApiVideo('browserPreviewInline'))
    },
  }
}
