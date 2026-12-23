import type {
  CharKey, HistoryEntry, CastFormation, CastMember, DirectorControlSources, DraftOutfitOverride,
  DraftReferenceInput,
} from '@/types/prompt'
import type { AnimaResultContext } from '@/types/anima'
import { parseOutfitOverride } from './wardrobeContent'
import { parseReferenceInput, readArtworkCastSnapshot } from './promptBuilderPersistence'
import { normalizeDirectorSources } from './promptPrimitives'
import { readStoryOrigin } from '@/utils/artworkNavigation'
import type { StoryOrigin } from '@/types/scene'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

/** 页面适配传入当前需要的创作字段；普通对象即可，不要求 Store/Pinia。 */
export interface ResultContextInput {
  readonly subject: Readonly<{ kind: 'studio' } | {
    kind: 'popular'; characterId: string; outfitId: string; blueprintId: string | null; outfitExplicit?: boolean
  }>
  readonly sceneId: string | null
  readonly story: string
  readonly storyOrigin?: StoryOrigin
  readonly char: CharKey
  readonly visualDescription: string
  readonly coStars?: readonly CastMember[]
  readonly castFormation?: CastFormation
  readonly castInteraction?: string
  readonly leadCast?: CastMember | null
  readonly leadPosition?: number
  readonly referenceInput?: DraftReferenceInput | null
  readonly outfitOverride?: (Readonly<Omit<DraftOutfitOverride, 'tokens'>> & { readonly tokens: readonly string[] }) | null
  readonly selections: Readonly<{
    emotion: readonly string[]; shot: string | null
    lighting: string | null; composition: string | null
  }>
  readonly colorMood: string | null
  readonly directorSources?: Readonly<DirectorControlSources>
  readonly manualTags: ReadonlySet<string> | readonly string[]
  readonly artistStyleIds: readonly string[]
  readonly directorMode: 'basic' | 'pro'
  readonly sdParams: Readonly<{ negativeCustom: string }>
  readonly projectId: string
  readonly activeScene?: { readonly title: string } | null
  readonly popularCharacters?: readonly { readonly id: string; readonly displayName: string }[]
  readonly sceneBlueprints?: readonly { readonly id: string; readonly title: string }[]
}

/** 提交时取值；只保存可序列化的创作信息，不保存响应式对象或图片。 */
export function captureResultContext(pb: ResultContextInput, kreaStyleRecipeId?: string): AnimaResultContext {
  const subject = pb.subject
  const override = parseOutfitOverride(pb.outfitOverride)
  const origin = readStoryOrigin(pb.storyOrigin)
  const storyOrigin = origin && override ? { ...origin, outfitId: undefined,
    outfitProse: (override.prose || override.tokens.map(token => token.replace(/_/g, ' ')).join(', ')).slice(0, 2000) } : origin
  const popularName = subject.kind === 'popular'
    ? pb.popularCharacters?.find(character => character.id === subject.characterId)?.displayName : null
  const sceneTitle = subject.kind === 'popular'
    ? (pb.sceneBlueprints?.find(scene => scene.id === subject.blueprintId)?.title
      || (popularName ? tUtilsDrawing('resultPopularCreation', { name: popularName }) : tUtilsDrawing('resultPopularFallback')))
    : (pb.activeScene?.title ?? (pb.story ? pb.story.slice(0, 20) : null))
  return {
    characterId: subject.kind === 'popular' ? subject.characterId : '',
    outfitId: subject.kind === 'popular' ? subject.outfitId : null,
    blueprintId: subject.kind === 'popular' ? subject.blueprintId : null,
    sceneId: pb.sceneId,
    story: String(pb.story || '').trim(),
    char: pb.char,
    history: {
      ...(kreaStyleRecipeId !== undefined ? { kreaStyleRecipeId } : {}),
      ...readArtworkCastSnapshot(pb),
      referenceInput: parseReferenceInput(pb.referenceInput) ?? undefined,
      storyOrigin,
      sceneTitle,
      visualDescription: pb.visualDescription,
      emotion: [...pb.selections.emotion], shot: pb.selections.shot,
      lighting: pb.selections.lighting, composition: pb.selections.composition,
      colorMood: pb.colorMood, manual_tags: [...pb.manualTags],
      directorSources: pb.directorSources === undefined ? undefined : normalizeDirectorSources(pb.directorSources),
      artistStyleIds: pb.directorMode === 'pro' ? [...pb.artistStyleIds] : [],
      project: pb.projectId,
      negativeCustom: pb.sdParams.negativeCustom,
      outfitExplicit: subject.kind === 'popular' ? subject.outfitExplicit : undefined,
      outfitOverride: override,
    },
  }
}

export function historyFromResultContext(ctx?: AnimaResultContext | null): Partial<HistoryEntry> {
  if (!ctx) return {}
  const popular = Boolean(ctx.characterId)
  const history = ctx.history ? JSON.parse(JSON.stringify(ctx.history)) as Partial<HistoryEntry> : {}
  const cast = readArtworkCastSnapshot(history)
  return {
    ...history,
    coStars: cast.coStars, castFormation: cast.castFormation, castInteraction: cast.castInteraction, leadCast: cast.leadCast, leadPosition: cast.leadPosition, coStarIds: cast.coStarIds,
    referenceInput: history.referenceInput === undefined ? undefined : parseReferenceInput(history.referenceInput),
    subject: popular ? 'popular' : 'studio', noLora: popular || ctx.noLora === true || ctx.char === 'none',
    character: (popular ? ctx.characterId : ctx.char) as HistoryEntry['character'],
    characterId: popular ? ctx.characterId : cast.leadCast?.source === 'custom' ? cast.leadCast.characterId : cast.coStars?.length ? ctx.char : undefined,
    outfitId: popular ? ctx.outfitId ?? undefined : undefined,
    blueprintId: popular ? ctx.blueprintId ?? undefined : undefined,
    scene: popular ? ctx.blueprintId ?? null : ctx.sceneId ?? null,
    story: ctx.story ?? '',
  }
}
