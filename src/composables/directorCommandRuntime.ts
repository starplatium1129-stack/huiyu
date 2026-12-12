import { catalogApi } from '@/api/catalogApi'
import { acceptDirectImageRequest, cancelDirectImageRequest, fetchResultImage, jobPath, waitForDirectImageJob } from '@/api/directImageApi'
import { submitRuntimeTask, cancelRuntimeTaskKey, waitForRuntimeTask, taskMessage, runtimeResultPath, fetchRuntimeResult } from '@/api/runtimeTasks'
import { fetchVideoStatus, fetchVideoBatch, concatVideoBatch, uploadVideoImage, type VideoStatusResponse, type VideoBatch } from '@/api/videoApi'
import { acceptVideoRequest, cancelVideoRequest } from '@/api/videoRequests'
import { voiceApi } from '@/api/voiceApi'
import { CHARACTERS, LIVE2D_OUTFITS } from '@/config/characters'
import { MOSS_MODEL_ID, qwenModels } from '@/config/directImageModels'
import { hasRuntimeTasks } from '@/platform/desktop/runtime'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { useSceneStore } from '@/stores/sceneStore'
import { newTaskRequestDraft } from '@/storage/taskRequestDraft'
import { recommendDrawingRoute } from '@/utils/drawingRoute'
import { endfieldAnimaBinding } from '@/utils/loraCatalog'
import type { DirectorDirectory, DirectorImageEngine, DirectorPlan } from '@/application/director/commandPlan'
import type { DirectorExecutors, DirectorOutput, DirectorRunContext } from '@/application/director/commandExecution'

const studioAliases = { nene: ['宁宁'], natsume: ['夏目'] } as const
export const directorVoices = ['nene', 'natsume'].map(id => ({ value: id, label: CHARACTERS[id]?.name ?? id }))
export const directorEngines = [
  { value: 'anima', label: 'Anima' },
  { value: 'krea2', label: 'Krea 2' },
  { value: 'qwen', label: 'Qwen 图像' },
  { value: 'moss', label: 'MOSS' },
] as const
type VideoChoice = {
  model: VideoStatusResponse['models'][number]
  aspect: 'landscape' | 'portrait' | 'square'
  duration: 2 | 3 | 5 | 10 | 15
  quality: VideoStatusResponse['defaults']['quality']
}

export async function loadDirectorDirectory(currentCharacterId: string | undefined, signal: AbortSignal): Promise<DirectorDirectory> {
  const store = useSceneStore()
  await Promise.allSettled([store.loadCharacterDirectory(), store.loadSceneTitles()])
  signal.throwIfAborted()
  const stock = Object.values(CHARACTERS).filter(c => c.id === 'nene' || c.id === 'natsume').map(c => ({
    id: c.id, label: c.name, aliases: studioAliases[c.id as keyof typeof studioAliases],
    loraId: recommendDrawingRoute({ subjectKind: 'studio', character: c.id as 'nene' | 'natsume' }).loraId,
  }))
  const characters = new Map<string, DirectorDirectory['characters'][number]>(stock.map(c => [c.id, c]))
  for (const entry of store.directoryCharacters) if (!characters.has(entry.id)) characters.set(entry.id, {
    id: entry.id, label: entry.displayName,
    aliases: [entry.originalName, ...entry.aliases ?? []].filter((value): value is string => typeof value === 'string' && !!value),
    loraId: endfieldAnimaBinding(entry.id)?.loraId,
  })
  return {
    characters: [...characters.values()],
    scenes: [...store.sceneTitles].map(([id, label]) => ({ id, label })),
    outfits: LIVE2D_OUTFITS.map(item => ({
      id: item.id, label: item.label, aliases: item.id === 'school' ? ['学院制服', '校园制服'] : undefined,
    })),
    currentCharacterId,
  }
}

export async function loadDirectorOutfits(character: string, signal: AbortSignal): Promise<DirectorDirectory['outfits']> {
  if (!character) return []
  const page = await catalogApi.query({ kind: 'outfit', character, pageSize: 60 }, signal).catch(() => null)
  signal.throwIfAborted()
  return (page?.items ?? []).filter(item => item.characterId === character && /^[\w./-]+$/.test(item.id)).map(item => ({
    id: item.id, label: item.title, characterId: item.characterId,
  }))
}

export async function directorVideoChoices(withImage: boolean, signal: AbortSignal): Promise<VideoChoice[]> {
  const status = await fetchVideoStatus(signal)
  const { defaults } = status
  if (!status.online) return []
  return status.models.filter(model => model.executable && model.available && model.modes.includes(withImage ? 'image' : 'text'))
    .sort((a, b) => Number(b.id === defaults.modelId) - Number(a.id === defaults.modelId))
    .map(model => ({
      model, aspect: defaults.aspectRatio === 'original' ? 'landscape' : defaults.aspectRatio,
      duration: model.durations?.includes(defaults.duration) ? defaults.duration : model.durations?.[0] ?? defaults.duration,
      quality: model.qualities?.includes(defaults.quality) ? defaults.quality : model.qualities?.[0] ?? defaults.quality,
    }))
}

function sameOwner(owner: string) {
  if (runtimeResourceIdentity() !== owner) throw new Error('连接已切换，请到原任务中心核对。不会重复发起任务。')
}

const apiDescription = (plan: DirectorPlan, directory: DirectorDirectory) => {
  const character = directory.characters.find(item => item.id === plan.characterId)
  const scene = directory.scenes.find(item => item.id === plan.sceneId)
  const outfit = directory.outfits.find(item => item.id === plan.outfitId)
  return [character?.label && `角色：${character.label}`, scene?.label && `场景：${scene.label}`,
    outfit?.label && `服装：${outfit.label}`, plan.instruction].filter(Boolean).join('；')
}
const modelFor: Record<DirectorImageEngine, string> = {
  anima: 'anima-miaomiao-v1.6', krea2: 'krea2-turbo-fp8', qwen: qwenModels[0].value, moss: MOSS_MODEL_ID,
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const abort = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}

function finishVideoBatch(batch: VideoBatch, expected: number) {
  if (batch.unknown || batch.needsReview) throw new Error('视频接收回执待核对，请打开任务中心查看原批次。')
  if (batch.status === 'cancelled') throw new Error('分镜批次已取消')
  if (batch.status === 'paused') throw new Error('分镜批次已暂停，请在分镜工作台查看。')
  if (batch.status !== 'done' || !batch.upstreamSettled) return false
  if (batch.progress.succeeded !== expected) throw new Error('有分镜未生成成功，已完成镜头可在原批次查看。')
  return true
}

export function buildDirectorExecutors(options: {
  directory: DirectorDirectory; video?: VideoChoice; voiceId: string; registerBlob(blob: Blob): string
}): DirectorExecutors {
  const owner = runtimeResourceIdentity()
  let runtimeDraw: Awaited<ReturnType<typeof waitForRuntimeTask>> | undefined
  let directDraw: Awaited<ReturnType<typeof waitForDirectImageJob>> | undefined
  async function draw(plan: DirectorPlan, ctx: DirectorRunContext): Promise<DirectorOutput> {
    sameOwner(owner)
    const { engine, characterId, loraId } = plan
    const payload = { modelId: modelFor[engine], width: 832, height: 1216, prompt: apiDescription(plan, options.directory),
      ...(engine === 'anima' && characterId && loraId ? { character: characterId, loraId, loraStrength: endfieldAnimaBinding(characterId)?.loraStrength ?? 0.8 } : {}),
    }
    const key = crypto.randomUUID()
    if (hasRuntimeTasks()) {
      ctx.cancelWith(async () => { sameOwner(owner); await cancelRuntimeTaskKey(key, AbortSignal.timeout(12000)) })
      const task = await submitRuntimeTask(engine === 'krea2' ? 'creative' : engine, payload, key, { source: 'director-command' }, { signal: ctx.signal })
      runtimeDraw = await waitForRuntimeTask(task.taskId, ctx.signal,
        status => ctx.progress(status.liveProgress?.value ?? null, taskMessage(status)), { timeoutMs: 40 * 60_000 })
      return { taskId: task.taskId, resultUrl: runtimeResultPath(runtimeDraw), label: '查看原图' }
    }
    ctx.cancelWith(async () => { await cancelDirectImageRequest(engine, key, owner, undefined, AbortSignal.timeout(12000)) })
    const job = await acceptDirectImageRequest(engine, payload, key, { signal: ctx.signal })
    directDraw = await waitForDirectImageJob(engine, job.id, ctx.signal, {
      timeoutMs: 40 * 60_000, update: value => ctx.progress(value.progress ?? null, value.status === 'queued' ? '等待绘图' : '正在绘图'),
    })
    return { taskId: job.id, resultUrl: `${jobPath(engine, job.id)}/result`, label: '查看原图' }
  }
  async function video(plan: DirectorPlan, ctx: DirectorRunContext): Promise<DirectorOutput> {
    sameOwner(owner)
    const video = options.video
    if (!video) throw new Error('没有可执行的分镜模型，请先在控制面板准备。')
    const firstFrame = runtimeDraw
      ? await fetchRuntimeResult(runtimeResultPath(runtimeDraw), ctx.signal, runtimeDraw)
      : directDraw ? await fetchResultImage(directDraw.resultUrl, ctx.signal) : undefined
    sameOwner(owner)
    const image = firstFrame ? (await uploadVideoImage(firstFrame, undefined, ctx.signal)).name : undefined
    const beats = [
      ['wide', 'still', '交代环境以及人物的位置'], ['medium', 'push', '跟随主角的主要动作'],
      ['closeup', 'still', '捕捉表情及动作细节'], ['medium', 'pan', '切入环境和角色互动'],
      ['wide', 'pull', '拉开镜头并收束情节'],
    ] as const
    const prompt = apiDescription(plan, options.directory)
    const draft = newTaskRequestDraft('batch', {
      modelId: video.model.id, aspectRatio: video.aspect, quality: video.quality, linkLastFrame: false,
      shots: Array.from({ length: plan.shots }, (_, index) => {
        const [shotSize, camera, beat] = beats[Math.min(index, beats.length - 1)]!
        return { prompt: `${prompt}；第 ${index + 1} 镜：${beat}`, duration: video.duration, shotSize, camera,
          ...(image ? { image } : {}) }
      }),
    }, hasRuntimeTasks(), { source: 'director-command' })
    ctx.cancelWith(async () => { sameOwner(owner); await cancelVideoRequest(draft, AbortSignal.timeout(12000)) })
    const job = await acceptVideoRequest(draft, { signal: ctx.signal })
    if (!('shots' in job)) throw new Error('网关未返回原分镜批次，请核对任务。')
    let batch = job
    const until = Date.now() + 45 * 60_000
    while (!finishVideoBatch(batch, plan.shots)) {
      ctx.progress(Math.max(0, batch.progress.succeeded) / plan.shots, `已完成 ${batch.progress.succeeded}/${plan.shots} 镜`)
      if (Date.now() >= until) throw new Error('等待分镜结果超时，原任务仍在任务中心。')
      await delay(1800, ctx.signal)
      sameOwner(owner)
      batch = (await fetchVideoBatch(job.id, ctx.signal)).batch
    }
    ctx.progress(null, '正在拼接已完成分镜…')
    sameOwner(owner)
    const final = (await concatVideoBatch(job.id, ctx.signal)).batch
    if (!final.concatAvailable || !final.concatUrl) throw new Error('分镜已完成，但成片尚未就绪，请到任务中心核对。')
    return { taskId: job.id, resultUrl: final.concatUrl, label: '查看短片' }
  }
  async function voice(plan: DirectorPlan, ctx: DirectorRunContext): Promise<DirectorOutput> {
    sameOwner(owner)
    const voice = directorVoices.find(choice => choice.value === options.voiceId)?.value
    if (!voice) throw new Error('请确认可用的配音音色。')
    ctx.progress(null, '正在合成配音…')
    const { blob } = await voiceApi.synthesize({
      voice, text: plan.speech, language: 'zh', emotion: 'neutral', referenceEmotion: 'neutral', consistency: 'locked', speed: 1,
    }, { signal: ctx.signal })
    ctx.signal.throwIfAborted()
    sameOwner(owner)
    return { resultUrl: options.registerBlob(blob), label: '试听配音' }
  }
  return { draw, video, voice }
}
