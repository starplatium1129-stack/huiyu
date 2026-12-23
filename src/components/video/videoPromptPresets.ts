import library from '#contracts/video-prompts.json'
import { videoVisualSlots, type VideoPromptMode, type VideoPromptRecipe, type VideoVisualSlot } from '../../../types/videoPrompt'
import type { ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import { uiLocale } from '@/i18n/runtime'
import { videoPromptToolsText as t, type VideoPromptToolsMessageKey } from '@/i18n/videoPromptTools'
import {
  localizeVideoAudioLabel, localizeVideoOptionLabel, localizeVideoPreset,
} from '@/i18n/dataDisplay'
import type { SceneRating } from '@/types/api'

export type VideoPresetCategory = keyof typeof library.presetCategories
type VideoActionMotion = 'subtle' | 'natural' | 'expressive'

interface PromptOption {
  label: string
  modes?: readonly VideoPromptMode[]
  rating?: SceneRating
  motion?: VideoActionMotion
  zh?: string
  en?: string
}

export interface VideoPromptPreset {
  id: string
  title: string
  category: VideoPresetCategory
  rating?: SceneRating
  summary: string
  icon: ArchiveIconName
  recipe: VideoPromptRecipe
}

export interface VideoPromptBlockOption {
  value: string
  label: string
  text: string
  rating?: SceneRating
}

export interface VideoPromptBlockSection {
  id: string
  label: string
  options: readonly VideoPromptBlockOption[]
}

export interface VideoPromptSlotGroup {
  slot: VideoVisualSlot
  label: string
  emptyLabel: string
  hint: string
  options: readonly VideoPromptBlockOption[]
  sections: readonly VideoPromptBlockSection[]
}

interface VideoAudioChoice {
  value: string
  label: string
  text: string
}

export interface VideoRecipeSummaryItem {
  key: string
  slot?: VideoVisualSlot
  audioKey?: 'sound' | 'music' | 'dialogue'
  slotLabel: string
  label: string
}

interface SectionSpec {
  id: string
  labelKey: VideoPromptToolsMessageKey
  keys: readonly string[]
}

const videoPresetCategories = library.presetCategories as Record<VideoPresetCategory, string>

const PRESET_CATEGORY_KEYS: Record<VideoPresetCategory, VideoPromptToolsMessageKey> = {
  portrait: 'categoryPortrait',
  dance: 'categoryDance',
  narrative: 'categoryNarrative',
  atmosphere: 'categoryAtmosphere',
  intimate: 'categoryIntimate',
}

const SLOT_LABEL_KEYS: Record<VideoVisualSlot, VideoPromptToolsMessageKey> = {
  framing: 'slotFraming',
  subject: 'slotSubject',
  action: 'slotAction',
  camera: 'slotCamera',
  atmosphere: 'slotAtmosphere',
  ending: 'slotEnding',
}

const slots = library.slots as Record<VideoVisualSlot, PromptOption & { options: Record<string, PromptOption & { zh: string; en?: string }> }>
const sounds = library.sounds as Record<string, { label: string; zh: string; en?: string }>
const musicMap = library.music as Record<string, { label: string; zh: string; en?: string }>

const rawVideoPromptPresets = library.presets as Record<VideoPromptMode, readonly VideoPromptPreset[]>
export const videoPromptPresets: Record<VideoPromptMode, readonly VideoPromptPreset[]> = Object.fromEntries(
  Object.entries(rawVideoPromptPresets).map(([mode, list]) => [
    mode,
    list.map(preset => ({
      ...preset,
      get title() { return localizeVideoPreset(preset.id)?.title || preset.title },
      get summary() { return localizeVideoPreset(preset.id)?.summary || preset.summary },
    })),
  ]),
) as unknown as Record<VideoPromptMode, readonly VideoPromptPreset[]>
export const videoPresetRatings = [
  { value: 'all', get label() { return t('ratingAll') } },
  { value: 'All', get label() { return t('ratingAllAges') } },
  { value: 'R15', label: 'R15' },
  { value: 'R18', label: 'R18' },
]

const RATING_ORDER: Record<SceneRating, number> = { All: 0, R15: 1, R18: 2 }

const FRAMING_SECTIONS: readonly SectionSpec[] = [
  { id: 'distance', labelKey: 'sectionFramingDistance', keys: ['wide', 'medium', 'medium-closeup', 'close', 'closeup'] },
  { id: 'angle', labelKey: 'sectionFramingAngle', keys: ['low-angle', 'high-angle', 'over-shoulder', 'back-silhouette', 'pov'] },
]

const SUBJECT_SECTIONS: readonly SectionSpec[] = [
  {
    id: 'daily',
    labelKey: 'sectionSubjectDaily',
    keys: ['traveler', 'reader', 'lantern', 'bookshop', 'cafe-window', 'train-window', 'tatami-veranda', 'library-aisle', 'neon-crosswalk', 'snow-lamp'],
  },
  {
    id: 'nature',
    labelKey: 'sectionSubjectNature',
    keys: ['rooftop-dusk', 'sakura-path', 'ginkgo-avenue', 'starry-terrace', 'beach-sunset'],
  },
  {
    id: 'dance',
    labelKey: 'sectionSubjectDance',
    keys: ['stage-idol-dancer', 'flowing-hanfu-dancer', 'ballet-studio-dancer', 'cyber-popping-dancer', 'jazz-club-dancer'],
  },
  {
    id: 'intimate',
    labelKey: 'sectionSubjectIntimate',
    keys: ['adult-couple', 'onsen-mist', 'moonlit-bath', 'private-sitter', 'bedroom-silk', 'midnight-wine-sofa'],
  },
]

const ACTION_STANDARD_SECTIONS: readonly SectionSpec[] = [
  {
    id: 'portrait',
    labelKey: 'sectionActionPortrait',
    keys: ['blink', 'glance-back', 'breeze', 'tuck-hair', 'gentle-smile', 'shy-blush', 'look-up-sky', 'hair-flip-breeze', 'reach-lens', 'stretch-waking', 'turn-dress-sway'],
  },
  {
    id: 'narrative',
    labelKey: 'sectionActionNarrative',
    keys: ['raise-umbrella', 'look-up-from-letter', 'swaying-lantern', 'reach-for-book', 'two-steps', 'sip-warm-cup', 'catch-petal', 'turn-in-wind', 'adjust-scarf', 'turn-page', 'lean-window', 'tiptoe-water', 'lift-hem-step'],
  },
  {
    id: 'dance',
    labelKey: 'sectionActionDance',
    keys: [
      'idol-step-wink', 'finger-heart-sway', 'waltz-spin-skirt', 'ribbon-sleeve-dance',
      'shoulder-groove-hair', 'hand-gesture-beat', 'ballet-pirouette', 'cyber-popping-hit',
      'fan-turn-grace', 'latin-hip-spin', 'wrist-shuffle-groove', 'cute-wiggle-bounce',
      'alluring-hip-sway', 'jazz-body-roll', 'wipe-glass-sway', 'sensual-slow-dance', 'intimate-chair-sway',
    ],
  },
  {
    id: 'intimate',
    labelKey: 'sectionActionIntimate',
    keys: [
      'forehead-touch', 'lean-on-shoulder', 'near-kiss', 'onsen-soak',
      'robe-edge', 'profile-light', 'slip-shoulder-strap', 'unfasten-ribbon',
      'finger-collarbone', 'drape-shoulder-silk', 'trace-waist-lace',
    ],
  },
]

const ACTION_TRANSITION_SECTIONS: readonly SectionSpec[] = [
  {
    id: 'pose',
    labelKey: 'sectionTransitionPose',
    keys: ['shift-weight', 'soft-breath', 'eyes-open-fl', 'back-to-turn-fl', 'skirt-settle-fl', 'smile-bloom', 'turn-to-camera', 'dance-pose-bridge'],
  },
  {
    id: 'space',
    labelKey: 'sectionTransitionSpace',
    keys: ['depth-transition', 'profile-shift', 'dusk-to-lamps-fl', 'step-closer'],
  },
  {
    id: 'intimate',
    labelKey: 'sectionTransitionIntimate',
    keys: ['shared-lean', 'robe-loosen-transition'],
  },
]

const ACTION_DRIVER_SECTIONS: readonly SectionSpec[] = [
  {
    id: 'natural',
    labelKey: 'sectionDriverNatural',
    keys: ['focused', 'bright', 'soft-eye-contact', 'gentle-warm', 'thoughtful-calm', 'whispering-lips', 'shy-glance', 'playful-lively'],
  },
  {
    id: 'stage',
    labelKey: 'sectionDriverStage',
    keys: ['stage-idol-expression', 'motion-jazz-charm'],
  },
  {
    id: 'intimate',
    labelKey: 'sectionDriverIntimate',
    keys: ['tender-gaze', 'intimate-haze'],
  },
]

const CAMERA_SECTIONS: readonly SectionSpec[] = [
  { id: 'basic', labelKey: 'sectionCameraBasic', keys: ['still', 'push', 'zoom-slow-in', 'pull', 'pan', 'orbit'] },
  { id: 'dynamic', labelKey: 'sectionCameraDynamic', keys: ['tilt-up', 'tilt-down', 'follow', 'low-glide', 'handheld'] },
]

const ATMOSPHERE_SECTIONS: readonly SectionSpec[] = [
  {
    id: 'indoor',
    labelKey: 'sectionAtmosphereIndoor',
    keys: ['sheer-curtain', 'lantern-shadows', 'warm-window', 'cool-fill', 'dusk-softness', 'linen-light', 'blinds-stripes', 'candle-bokeh', 'sunlit-dance-studio'],
  },
  {
    id: 'nature',
    labelKey: 'sectionAtmosphereNature',
    keys: ['sakura-drift', 'ginkgo-leaves', 'golden-sunset', 'snow-fall', 'moonlit-mist', 'firefly-night', 'dappled-shade', 'sea-breeze', 'depth-parallax', 'rising-light'],
  },
  {
    id: 'stage',
    labelKey: 'sectionAtmosphereStage',
    keys: ['tram-lights', 'neon-rain', 'fireworks-glow', 'stage-spotlight', 'neon-beat-glow'],
  },
  {
    id: 'intimate',
    labelKey: 'sectionAtmosphereIntimate',
    keys: ['warm-steam', 'pool-caustics', 'velvet-club-glow', 'dim-amber-glow'],
  },
]

const ENDING_SECTIONS: readonly SectionSpec[] = [
  {
    id: 'emotion',
    labelKey: 'sectionEndingEmotion',
    keys: ['settle-gaze', 'rest', 'smile-hold', 'slow-fade', 'look-into-lens', 'turn-away-calm', 'eyes-flutter-rest'],
  },
  {
    id: 'story',
    labelKey: 'sectionEndingStory',
    keys: ['offer-book', 'match-first', 'match-last', 'loop-ready-sway'],
  },
  {
    id: 'dance',
    labelKey: 'sectionEndingDance',
    keys: ['dance-pose-hold', 'dance-camera-smile'],
  },
  {
    id: 'intimate',
    labelKey: 'sectionEndingIntimate',
    keys: ['hold-contact', 'close-warm-embrace', 'soft-breath-close'],
  },
]

const SOUND_SECTIONS: readonly SectionSpec[] = [
  { id: 'indoor', labelKey: 'sectionSoundIndoor', keys: ['room', 'paper', 'library-hush', 'fireplace-crackle', 'cafe-murmur', 'footsteps'] },
  { id: 'nature', labelKey: 'sectionSoundNature', keys: ['rain-glass', 'wet-platform', 'alley-wind', 'autumn-leaves', 'cicada-chime', 'sea-waves', 'sakura-breeze', 'snow-quiet'] },
  { id: 'stage', labelKey: 'sectionSoundStage', keys: ['train-hum', 'city-night', 'dance-floor-steps', 'sleeve-and-chime', 'finger-snap-clap', 'studio-pointe-floor'] },
  { id: 'intimate', labelKey: 'sectionSoundIntimate', keys: ['breath-and-knit', 'silk-rustle', 'onsen-water', 'warm-heartbeat'] },
]

const MUSIC_SECTIONS: readonly SectionSpec[] = [
  { id: 'calm', labelKey: 'sectionMusicCalm', keys: ['none', 'piano', 'strings', 'guitar', 'piano-guitar', 'music-box', 'harp-dream', 'ambient-pad'] },
  { id: 'mood', labelKey: 'sectionMusicMood', keys: ['jazz-night', 'bright-anime', 'waltz-strings'] },
  { id: 'dance', labelKey: 'sectionMusicDance', keys: ['idol-pop-beat', 'synth-dance-groove', 'hiphop-bass-hit', 'latin-guitar-percussion', 'viral-phonk-groove'] },
]

function localizedOptionText(option: { zh?: string; en?: string }): string {
  if (uiLocale.value === 'en' && option.en) {
    return option.en === 'N/A' ? t('musicNoneProse') : option.en
  }
  return option.zh ?? ''
}

function sectionSpecsFor(slot: VideoVisualSlot, mode: VideoPromptMode): readonly SectionSpec[] {
  if (slot === 'framing') return FRAMING_SECTIONS
  if (slot === 'subject') return SUBJECT_SECTIONS
  if (slot === 'camera') return CAMERA_SECTIONS
  if (slot === 'atmosphere') return ATMOSPHERE_SECTIONS
  if (slot === 'ending') return ENDING_SECTIONS
  if (mode === 'first-last-frame') return ACTION_TRANSITION_SECTIONS
  if (mode.endsWith('-driver')) return ACTION_DRIVER_SECTIONS
  return ACTION_STANDARD_SECTIONS
}

function slotHint(slot: VideoVisualSlot, mode: VideoPromptMode): string {
  if (slot === 'framing') return t('slotHintFraming')
  if (slot === 'subject') return t('slotHintSubject')
  if (slot === 'camera') return t('slotHintCamera')
  if (slot === 'atmosphere') return t('slotHintAtmosphere')
  if (slot === 'ending') return t('slotHintEnding')
  if (mode === 'first-last-frame') return t('slotHintActionTransition')
  if (mode.endsWith('-driver')) return t('slotHintActionDriver')
  return t('slotHintActionStandard')
}

function buildSections(
  options: readonly VideoPromptBlockOption[],
  specs: readonly SectionSpec[],
): VideoPromptBlockSection[] {
  const byValue = new Map(options.map(option => [option.value, option]))
  const assigned = new Set<string>()
  const sections: VideoPromptBlockSection[] = []

  for (const spec of specs) {
    const matched: VideoPromptBlockOption[] = []
    for (const key of spec.keys) {
      const option = byValue.get(key)
      if (option && !assigned.has(key)) {
        matched.push(option)
        assigned.add(key)
      }
    }
    if (matched.length) {
      sections.push({
        id: spec.id,
        get label() { return t(spec.labelKey) },
        options: matched,
      })
    }
  }

  const remaining = options.filter(option => !assigned.has(option.value))
  if (remaining.length) {
    sections.push({
      id: 'other',
      get label() { return t('sectionOther') },
      options: remaining,
    })
  }
  return sections
}

export function matchesVideoPresetRating(preset: Pick<VideoPromptPreset, 'rating'>, filter: string | number) {
  return filter === 'all' || (preset.rating ?? 'All') === filter
}

function matchesBlockRating(option: Pick<PromptOption, 'rating'>, filter: string | number) {
  if (filter === 'all') return true
  const max = filter === 'R18' ? RATING_ORDER.R18 : filter === 'R15' ? RATING_ORDER.R15 : RATING_ORDER.All
  return RATING_ORDER[option.rating ?? 'All'] <= max
}

export function matchesVideoBlockQuery(
  option: Pick<VideoPromptBlockOption, 'label' | 'text' | 'rating'>,
  rawQuery: string,
): boolean {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!tokens.length) return true
  const haystack = `${option.label} ${option.text} ${option.rating ?? t('ratingAllAges')}`.toLowerCase()
  return tokens.every(token => haystack.includes(token))
}

export function presetCategoriesFor(mode: VideoPromptMode, rating: string | number = 'all') {
  const present = new Set(
    videoPromptPresets[mode]
      .filter(preset => matchesVideoPresetRating(preset, rating))
      .map(preset => preset.category),
  )
  return [
    { id: 'all' as const, label: t('categoryAll') },
    ...(Object.entries(videoPresetCategories) as [VideoPresetCategory, string][])
      .filter(([id]) => present.has(id))
      .map(([id, label]) => ({ id, label: PRESET_CATEGORY_KEYS[id] ? t(PRESET_CATEGORY_KEYS[id]) : label })),
  ]
}

const soundBlockOptions: readonly VideoPromptBlockOption[] = Object.entries(sounds).map(([value, option]) => ({
  value,
  get label() { return localizeVideoAudioLabel('sounds', value, option.label) },
  get text() { return localizedOptionText(option) },
}))

const musicBlockOptions: readonly VideoPromptBlockOption[] = Object.entries(musicMap).map(([value, option]) => ({
  value,
  get label() { return localizeVideoAudioLabel('music', value, option.label) },
  get text() { return localizedOptionText(option) },
}))

export const videoSoundChoices: readonly VideoAudioChoice[] = [
  {
    value: '',
    get label() { return t('audioSoundAuto') },
    get text() { return t('audioSoundAutoText') },
  },
  ...soundBlockOptions,
]

export const videoMusicChoices: readonly VideoAudioChoice[] = [
  {
    value: '',
    get label() { return t('audioMusicAuto') },
    get text() { return t('audioMusicAutoText') },
  },
  ...musicBlockOptions,
]

export const videoSoundSections: readonly VideoPromptBlockSection[] = buildSections(soundBlockOptions, SOUND_SECTIONS)
export const videoMusicSections: readonly VideoPromptBlockSection[] = buildSections(musicBlockOptions, MUSIC_SECTIONS)

export { videoPromptGuidance } from './videoPromptReadiness'

function supportsMode(option: PromptOption, mode: VideoPromptMode) {
  return !option.modes || option.modes.includes(mode)
}

function slotDisplayLabel(slot: VideoVisualSlot, mode: VideoPromptMode) {
  if (slot === 'action' && mode.endsWith('-driver')) return t('slotActionDriver')
  if (slot === 'action' && mode === 'first-last-frame') return t('slotActionTransition')
  return t(SLOT_LABEL_KEYS[slot])
}

export function videoPromptGroups(
  mode: VideoPromptMode,
  ratingFilter: string | number = 'all',
  currentRecipe?: VideoPromptRecipe,
): VideoPromptSlotGroup[] {
  return videoVisualSlots.filter(slot => supportsMode(slots[slot], mode)).map(slot => {
    const emptyLabel = slot === 'camera' ? t('slotEmptyAuto') : t('slotEmptyUnselected')
    const selectableOptions: VideoPromptBlockOption[] = Object.entries(slots[slot].options)
      .filter(([value, option]) => supportsMode(option, mode)
        && (matchesBlockRating(option, ratingFilter) || currentRecipe?.[slot] === value))
      .map(([value, option]) => ({ value, label: localizeVideoOptionLabel(slot, value, option.label), text: localizedOptionText(option), rating: option.rating }))

    return {
      slot,
      label: slotDisplayLabel(slot, mode),
      emptyLabel,
      hint: slotHint(slot, mode),
      options: [
        { value: '', label: emptyLabel, text: '', rating: undefined },
        ...selectableOptions,
      ],
      sections: buildSections(selectableOptions, sectionSpecsFor(slot, mode)),
    }
  })
}

export function summarizeVideoRecipe(
  mode: VideoPromptMode,
  recipe: VideoPromptRecipe,
  supportsAudio: boolean,
  supportsDialogueAndMusic: boolean,
): { items: VideoRecipeSummaryItem[]; prose: string } {
  const items: VideoRecipeSummaryItem[] = []
  const sentences: string[] = []
  for (const slot of videoVisualSlots) {
    const id = recipe[slot]
    const option = id ? slots[slot].options[id] : undefined
    if (!option || !supportsMode(slots[slot], mode) || !supportsMode(option, mode)) continue
    items.push({ key: slot, slot, slotLabel: slotDisplayLabel(slot, mode), label: localizeVideoOptionLabel(slot, id!, option.label) })
    const text = localizedOptionText(option)
    if (text) sentences.push(text)
  }
  if (supportsAudio && recipe.audio) {
    const sound = recipe.audio.sound ? sounds[recipe.audio.sound] : undefined
    if (sound && recipe.audio.sound) {
      items.push({ key: 'audio:sound', audioKey: 'sound', slotLabel: t('audioSoundTitle'), label: localizeVideoAudioLabel('sounds', recipe.audio.sound, sound.label) })
      sentences.push(localizedOptionText(sound))
    }
    if (supportsDialogueAndMusic) {
      const music = recipe.audio.music ? musicMap[recipe.audio.music] : undefined
      if (music && recipe.audio.music) {
        items.push({ key: 'audio:music', audioKey: 'music', slotLabel: t('audioMusicTitle'), label: localizeVideoAudioLabel('music', recipe.audio.music, music.label) })
        sentences.push(localizedOptionText(music))
      }
      const dialogue = recipe.audio.dialogue?.trim()
      if (dialogue) {
        const preview = dialogue.length > 16 ? `${dialogue.slice(0, 16)}…` : dialogue
        items.push({ key: 'audio:dialogue', audioKey: 'dialogue', slotLabel: t('summaryDialogueSlot'), label: preview })
        sentences.push(t('summaryDialogueProse', { dialogue }))
      }
    }
  }
  return { items, prose: sentences.join(uiLocale.value === 'en' ? ' ' : '') }
}

export function pickRandomVideoPreset(
  mode: VideoPromptMode,
  ratingFilter: string | number = 'all',
  categoryFilter: 'all' | VideoPresetCategory = 'all',
  currentPresetId?: string,
): VideoPromptPreset | null {
  const byRating = videoPromptPresets[mode].filter(preset => matchesVideoPresetRating(preset, ratingFilter))
  const byCategory = categoryFilter === 'all' ? byRating : byRating.filter(preset => preset.category === categoryFilter)
  const pool = byCategory.length ? byCategory : byRating.length ? byRating : videoPromptPresets[mode]
  if (!pool.length) return null
  const candidates = pool.length > 1 && currentPresetId
    ? pool.filter(preset => preset.id !== currentPresetId)
    : pool
  return candidates[Math.floor(Math.random() * candidates.length)] ?? pool[0] ?? null
}

export function videoActionMotion(actionId?: string): VideoActionMotion {
  const option = actionId ? slots.action.options[actionId] : undefined
  return option?.motion ?? 'natural'
}

export function videoPromptBlockText(recipe: VideoPromptRecipe, slot: VideoVisualSlot) {
  return slots[slot].options[recipe[slot] ?? '']?.zh ?? ''
}
