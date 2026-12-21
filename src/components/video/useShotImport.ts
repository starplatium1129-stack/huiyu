import { readStoryOrigin } from '@/utils/artworkNavigation'
import { getCurrentScope, onActivated, onDeactivated, onScopeDispose, type Ref } from 'vue'
import type { ShotDraft } from './shotListTypes'
import type { ReferenceCard } from './useReferenceCards'
import { useVideoStore, type VideoCtxPayload } from '@/stores/videoStore'
import { artworkRepository } from '@/storage/artworkRepository'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { importWorkspaceVideoImage, uploadVideoImage } from '@/api/videoApi'
import { videoWorkspaceLogicText as t } from '@/i18n/videoWorkspaceLogic'

/**
 * 分镜编辑器·绘图页镜头导入（2026-09-06 自 ShotListEditor 下沉，体验报告 F4）。
 *
 * 旧实现的三个真实痛点：
 * 1. 导入开始即 clearShotsCtx——待办先清空，首帧失败也报「全部挂载成功」；
 * 2. 图片失败走空 catch 仍计入 imported，用户不知道缺了什么；
 * 3. 角色参考卡装配不带服装参数，图是角色 A 的特典服装，参考卡却是默认服装（F3）。
 *
 * 现在：逐镜保存草稿及来源标记 → 消费该待办；刷新恢复时只补消费已保存项；
 * 首帧失败的镜头保留 sourceImageId（= 草稿 imageId）可单独重试；
 * 参考卡按「角色 + 服装」对装配，同一角色多服装各占一卡槽；图片按需手动上传。
 */

interface ShotImportDeps {
  shots: Ref<ShotDraft[]>
  frameRequests: Map<ShotDraft, AbortController>
  mediaRevision: Readonly<Ref<number>>
  inferDraft?: (shot: ShotDraft) => ReturnType<typeof inferShotParams>
  referenceCards: Ref<ReferenceCard[]>
  /** 选择指定卡槽的角色与服装（返回文字资料是否就绪）。 */
  selectCardCharacter: (charId: string, cardIndex?: number, outfitId?: string) => Promise<boolean>
  onError: (message: string) => void
  persistShotsDraft: () => boolean
  canAttachStoryFrame: (shot: ShotDraft) => boolean
  adoptOutfitProse: (index: number, prose: string) => void
}

interface ShotImportOutcome {
  imported: number
  framesReady: number
  framesPending: number
  /** 本次读取角色资料的成功数与失败数。 */
  charactersReady: number
  charactersFailed: number
}

/** 参数自动推断：按描述关键词选景别/镜头/主体运动（中英文都认）。 */
export function inferShotParams(prompt: string): {
  shotSize: ShotDraft['shotSize']
  camera: ShotDraft['camera']
  motion: ShotDraft['motion']
} {
  const text = String(prompt || '')
  let shotSize: ShotDraft['shotSize'] = ''
  if (/(特写|近景|大头|close-?up|face\s*shot|macro|脸部)/i.test(text)) shotSize = 'closeup'
  else if (/(全景|远景|全身|wide\s*shot|establishing|full\s+body|long\s*shot)/i.test(text)) shotSize = 'wide'
  else if (/(中景|腰部|medium\s*shot|waist)/i.test(text)) shotSize = 'medium'

  // 只认完整的英文运镜词；场景里的 Japanese、panorama、煎锅和视线跟随不是横移指令。
  let cameraText = text.replace(/[-_]/g, ' ')
    .replace(/\b(?:eyes?|gaze|monitors?)\s+tracking\b(?!\s+shot\b)/gi, ' ')
    .replace(/\bpan\s+fried\b/gi, ' ')
  if (/\b(?:frying\s+pan|(?:in|into|on)\s+(?:a|the)\s+pan)\b/i.test(cameraText)) {
    cameraText = cameraText.replace(/\bfrying\s+pan\b|\b(?:the|a)\s+pan\b(?!\s+(?:left|right|over|across|along|from|to|shot)\b)/gi, ' ')
  }
  let camera: ShotDraft['camera'] = 'still'
  if (/(推进|推近|推入|推镜|前推|\b(?:push(?:ing)?|zoom|dolly)\s*in\b)/i.test(cameraText)) camera = 'push'
  else if (/(拉远|拉近|拉镜|拉出|\b(?:pull\s*(?:out|back)|(?:zoom|dolly)\s*out)\b)/i.test(cameraText)) camera = 'pull'
  else if (/(环绕|绕行|\b(?:orbit(?:s|ing|ed)?|arc\s*around)\b)/i.test(cameraText)) camera = 'orbit'
  else if (/(横移|平移|摇镜|跟拍|\b(?:pan(?:s|ned|ning)?|tracking)\b)/i.test(cameraText)) camera = 'pan'

  let motion: ShotDraft['motion'] = 'subtle'
  if (/(表现力|夸张|激烈|戏剧|爆发|expressive|dramatic|intense|energetic)/i.test(text)) motion = 'expressive'
  else if (/(转身|回头|回望|回眸|奔跑|跑向|跑进|跑出|走向|走进|走出|走到|坐下|躺下|站起|起身|跳跃|跳起|跳向|起舞|挥手|挥动|举起|拿起|放下|端起|推开|拉开|打开|关上|翻页|弹奏|歌唱|呼喊|微笑|轻笑|大笑|哭泣|仰望|俯身|弯腰|行走|跑动|迈步|踱步|跪下|拥抱|亲吻|抬头|低头|转头|伸手|捡起|拾起|抱起|\bmov(?:e|es|ed|ing)\b|\bwalk(?:s|ed|ing)\b|\brun(?:s|ning)\b|\bjump(?:s|ed|ing)\b|\bturn(?:s|ed|ing)\b|\brais(?:e|es|ed|ing)\b|\breach(?:es|ed|ing)\b|\bstand(?:s|ing)\b|\bsit(?:s|ting)\b|\bdanc(?:e|es|ed|ing)\b|\blift(?:s|ed|ing)\b|\bplac(?:e|es|ed|ing)\b|\bopen(?:s|ed|ing)\b|\bclos(?:e|es|ed|ing)\b|\bwav(?:e|es|ed|ing)\b|\bgrab(?:s|bed|bing)\b|\bstep(?:s|ped|ping)\b|\blean(?:s|ed|ing)\b|\bbend(?:s|ing)\b|\bkneel(?:s|ing)\b|\bbow(?:s|ing)\b|\bnod(?:s|ded|ding)\b|\bsmil(?:e|es|ed|ing)\b|\blaugh(?:s|ed|ing)\b|\bwhisper(?:s|ed|ing)\b|\bspeak(?:s|ing)\b|\bsay(?:s|ing)\b|\bsing(?:s|ing)\b|\bsigh(?:s|ed|ing)\b)/i.test(text)) motion = 'natural'
  return { shotSize, camera, motion }
}

export function useShotImport(deps: ShotImportDeps) {
  const { shots, referenceCards, frameRequests } = deps
  const videoStore = useVideoStore()
  const stagedFrames = new WeakSet<AbortController>()
  const isStagedFrame = (request: AbortController) => stagedFrames.has(request)
  let disposed = false, active = true, viewVersion = 0
  if (getCurrentScope()) {
    onScopeDispose(() => { disposed = true })
    onActivated(() => { active = true })
    onDeactivated(() => { active = false; viewVersion++ })
  }

  /** Only this module's unpublished import drafts may bypass live membership. */
  async function mountFrame(shot: ShotDraft, imageId: string, unpublished = false): Promise<boolean | undefined> {
    if (disposed || !active || (!unpublished && !shots.value.includes(shot)) || frameRequests.has(shot)) return
    const controller = new AbortController()
    if (unpublished) stagedFrames.add(controller)
    frameRequests.set(shot, controller)
    const version = viewVersion
    const previous = [shot.imageId, shot.imageName, shot.imageUrl]
    const repository = artworkRepository, mediaSession = imageMediaSession()
    let authority: string | undefined
    const current = () => {
      if (disposed || !active || version !== viewVersion || controller.signal.aborted || frameRequests.get(shot) !== controller
        || repository !== artworkRepository || mediaSession !== imageMediaSession() || (!unpublished && !shots.value.includes(shot))
        || ![shot.imageId, shot.imageName, shot.imageUrl].every((value, index) => value === previous[index])) return false
      try { return authority === undefined || repository.getWorkspaceMediaReference?.(imageId).authority === authority }
      catch { return false }
    }
    try {
      const reference = repository.getWorkspaceMediaReference?.(imageId)
      authority = reference?.authority
      const preview = reference
        ? await repository.getPreview?.(reference.alias, 560, controller.signal).catch(() => null)
        : null
      if (!current()) return
      const thumbnail = preview?.startsWith('data:image/') ? preview : ''
      const blob = thumbnail ? null : await repository.getImage(imageId, controller.signal)
      if (!current()) return
      if (!blob?.size && !thumbnail) return false
      const upload = reference
        ? await importWorkspaceVideoImage(reference.alias, controller.signal)
        : blob ? await uploadVideoImage(blob, undefined, controller.signal) : null
      if (!current() || !upload) return
      const imageUrl = blob ? URL.createObjectURL(blob) : thumbnail
      if (shot.imageUrl) URL.revokeObjectURL(shot.imageUrl)
      shot.imageName = upload.name
      shot.imageUrl = imageUrl
      return true
    } catch {
      return current() ? false : undefined
    } finally {
      if (frameRequests.get(shot) === controller) frameRequests.delete(shot)
    }
  }

  // Undefined means skipped/superseded, not a failed or missing frame.
  const mountShotFrame = (shot: ShotDraft, imageId: string) => mountFrame(shot, imageId)

  /**
   * 只重试首帧缺失的镜头（有 imageId 无 imageName）：导入失败/草稿恢复图失效
   * 后的精确补救入口，不重跑整轮导入。
   */
  async function retryPendingFrames(): Promise<{ fixed: number; remaining: number } | null> {
    const version = viewVersion, mediaRevision = deps.mediaRevision.value
    const repository = artworkRepository, mediaSession = imageMediaSession()
    const current = () => !disposed && active && version === viewVersion && mediaRevision === deps.mediaRevision.value
      && repository === artworkRepository && mediaSession === imageMediaSession()
    if (!current()) return null
    let fixed = 0
    let remaining = 0
    for (const shot of shots.value) {
      if (!current()) return null
      if (!shot.imageId || shot.imageName) continue
      const result = await mountShotFrame(shot, shot.imageId)
      if (!current()) return null
      if (result === true) fixed += 1
      else if (result === false) remaining += 1
    }
    return current() ? { fixed, remaining } : null
  }

  function consumePendingShot(ctx: VideoCtxPayload): boolean {
    const pending = [...videoStore.pendingShotCtxs]
    const index = pending.indexOf(ctx)
    if (index < 0) return true
    pending.splice(index, 1)
    if (videoStore.stageShotCtxs(pending)) return true
    deps.onError(t('shotImportPendingUpdateFailed'))
    return false
  }

  const alreadyImported = (ctx: VideoCtxPayload) => Boolean(ctx.imageId)
    && shots.value.some(shot => shot.importSourceImageId === ctx.imageId)

  async function importShotsFromDrawing(): Promise<ShotImportOutcome | null> {
    if (disposed || !active) return null
    const version = viewVersion, mediaRevision = deps.mediaRevision.value
    const repository = artworkRepository, mediaSession = imageMediaSession()
    const current = () => !disposed && active && version === viewVersion && mediaRevision === deps.mediaRevision.value
      && repository === artworkRepository && mediaSession === imageMediaSession()
    // A saved marker survives a lost pending-consumption write and frame edits.
    const list: VideoCtxPayload[] = []
    for (const ctx of [...videoStore.pendingShotCtxs]) {
      if (alreadyImported(ctx)) { if (!consumePendingShot(ctx)) return null }
      else list.push(ctx)
    }
    if (!list.length) return null

    // 1. 参考卡按「角色 + 服装」对去重保序（同一角色多服装各占一卡槽，F3）；
    //    已有匹配卡（草稿恢复/此前装配）直接复用，不重复装配。
    const pairs: Array<{ characterId: string; outfitId: string; outfitProse?: string }> = []
    for (const ctx of list) {
      if (!ctx.characterId) continue
      const outfitId = ctx.outfitId ?? ''
      if (!pairs.some(pair => pair.characterId === ctx.characterId && pair.outfitId === outfitId)) {
        pairs.push({ characterId: ctx.characterId, outfitId, outfitProse: ctx.storyOrigin?.outfitProse })
      }
    }
    const pairCardIndex = new Map<string, number>()
    const pairKey = (characterId: string, outfitId: string) => `${characterId}::${outfitId}`
    const assembly: Array<{ charId: string; cardIndex: number; outfitId: string; outfitProse?: string }> = []
    for (const pair of pairs.slice(0, 4)) {
      const existing = referenceCards.value.findIndex(
        card => card.characterId === pair.characterId && (pair.outfitProse ? card.outfitProseOverride === pair.outfitProse : (card.outfitId || '') === pair.outfitId && !card.outfitProseOverride) && !!card.label,
      )
      if (existing >= 0) { pairCardIndex.set(pairKey(pair.characterId, pair.outfitId), existing); continue }
      let cardIndex = referenceCards.value.findIndex(card => !card.characterId && !card.images.length && !card.label)
      if (cardIndex < 0 && referenceCards.value.length < 4) {
        referenceCards.value.push({ label: '', images: [] })
        cardIndex = referenceCards.value.length - 1
      }
      if (cardIndex < 0) continue
      // 异步装配之前占住卡槽，避免多个角色都选择同一张空卡。
      referenceCards.value[cardIndex].characterId = pair.characterId
      referenceCards.value[cardIndex].outfitId = pair.outfitId
      pairCardIndex.set(pairKey(pair.characterId, pair.outfitId), cardIndex)
      assembly.push({ charId: pair.characterId, cardIndex, outfitId: pair.outfitId, outfitProse: pair.outfitProse })
    }

    // 2. 并行装配参考卡（携带服装参数），逐卡记成败。
    const assembled = await Promise.all(assembly.map(async item => {
      try {
        const ready = await deps.selectCardCharacter(item.charId, item.cardIndex, item.outfitId || undefined)
        if (ready && item.outfitProse) deps.adoptOutfitProse(item.cardIndex, item.outfitProse)
        return ready
      } catch { return false }
    }))
    const charactersReady = assembled.filter(Boolean).length
    const charactersFailed = assembled.length - charactersReady
    if (!current()) return null

    // 4. 逐镜建草稿并单独确认首帧：失败的镜头照常带入（文本不丢），
    //    imageId 留在草稿上，供「重试首帧」精确补救。
    let imported = 0, framesReady = 0
    let framesPending = 0
    for (const ctx of list) {
      if (!current()) return null
      if (!videoStore.pendingShotCtxs.includes(ctx)) continue
      if (alreadyImported(ctx)) { if (!consumePendingShot(ctx)) return null; continue }
      const key = ctx.characterId ? pairKey(ctx.characterId, ctx.outfitId ?? '') : ''
      const cardIndex = key ? pairCardIndex.get(key) : undefined
      const source = readStoryOrigin(ctx.storyOrigin)
      const target = source && shots.value.find(shot => {
        const origin = shot.storyOrigin
        return !shot.imageId && !shot.firstFrameRequest && !frameRequests.has(shot) && deps.canAttachStoryFrame(shot)
          && origin?.scenarioId === source.scenarioId && origin.actId === source.actId
          && origin.characterId === source.characterId && (origin.outfitId || '') === (source.outfitId || '')
      })
      const previous = target ? { ...target } : undefined
      const targetSnapshot = target ? JSON.stringify(target) : ''
      const draft: ShotDraft = {
        storyOrigin: readStoryOrigin(ctx.storyOrigin),
        prompt: ctx.prompt || '',
        dialogue: '',
        shotSize: '',
        camera: 'still',
        motion: 'subtle',
        duration: 5,
        seedText: '',
        imageName: '',
        imageUrl: '',
        cast: (cardIndex !== undefined ? String(cardIndex + 1) : '') as ShotDraft['cast'],
        imageId: ctx.imageId,
        importSourceImageId: ctx.imageId,
      }
      const result = await mountFrame(draft, ctx.imageId, true)
      if (result === undefined || !current()) {
        if (draft.imageUrl) URL.revokeObjectURL(draft.imageUrl)
        return null
      }
      if (!videoStore.pendingShotCtxs.includes(ctx)) {
        if (draft.imageUrl) URL.revokeObjectURL(draft.imageUrl)
        continue
      }
      // Persist the marker before consuming the pending entry. Both native
      // session writes and the desktop profile outbox preserve this order.
      const attach = target && shots.value.includes(target) && JSON.stringify(target) === targetSnapshot && deps.canAttachStoryFrame(target)
      if (attach) Object.assign(target, { imageId: draft.imageId, imageName: draft.imageName, imageUrl: draft.imageUrl, importSourceImageId: draft.importSourceImageId })
      else {
        // 首帧读取期间提供者可能已确认；只在发布新镜头时推断，不改已有镜头的参数。
        Object.assign(draft, deps.inferDraft?.(draft) ?? inferShotParams(draft.prompt))
        shots.value.push(draft)
      }
      if (!deps.persistShotsDraft()) {
        if (attach) Object.assign(target, { imageId: previous?.imageId, imageName: previous?.imageName,
          imageUrl: previous?.imageUrl, importSourceImageId: previous?.importSourceImageId })
        else shots.value.pop()
        if (draft.imageUrl) URL.revokeObjectURL(draft.imageUrl)
        deps.onError(t('shotImportDraftSaveFailed'))
        return null
      }
      if (!consumePendingShot(ctx)) return null
      imported += 1
      if (result === true) framesReady += 1
      else if (result === false) framesPending += 1
    }

    return { imported, framesReady, framesPending, charactersReady, charactersFailed }
  }

  return { importShotsFromDrawing, retryPendingFrames, mountShotFrame, isStagedFrame }
}
