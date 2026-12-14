import library from '../../../runtime-rs/src/video/prompt-library.json'
import { videoVisualSlots, type VideoPromptMode, type VideoPromptRecipe, type VideoVisualSlot } from '../../../types/videoPrompt'
import type { ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import type { SceneRating } from '@/types/api'

export type VideoPresetCategory = keyof typeof library.presetCategories
type VideoActionMotion = 'subtle' | 'natural' | 'expressive'

interface PromptOption {
  label: string
  modes?: readonly VideoPromptMode[]
  rating?: SceneRating
  motion?: VideoActionMotion
  zh?: string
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
  label: string
  keys: readonly string[]
}

const videoPresetCategories = library.presetCategories as Record<VideoPresetCategory, string>

const slots = library.slots as Record<VideoVisualSlot, PromptOption & { options: Record<string, PromptOption & { zh: string }> }>
const sounds = library.sounds as Record<string, { label: string; zh: string }>
const musicMap = library.music as Record<string, { label: string; zh: string }>

export const videoPromptPresets = library.presets as Record<VideoPromptMode, readonly VideoPromptPreset[]>
export const videoPresetRatings = [
  { value: 'all', label: '全部分级' },
  { value: 'All', label: '全年龄' },
  { value: 'R15', label: 'R15' },
  { value: 'R18', label: 'R18' },
]

const RATING_ORDER: Record<SceneRating, number> = { All: 0, R15: 1, R18: 2 }

const FRAMING_SECTIONS: readonly SectionSpec[] = [
  { id: 'distance', label: '景别距离', keys: ['wide', 'medium', 'medium-closeup', 'close', 'closeup'] },
  { id: 'angle', label: '机位视角', keys: ['low-angle', 'high-angle', 'over-shoulder', 'back-silhouette', 'pov'] },
]

const SUBJECT_SECTIONS: readonly SectionSpec[] = [
  {
    id: 'daily',
    label: '日常与城景',
    keys: ['traveler', 'reader', 'lantern', 'bookshop', 'cafe-window', 'train-window', 'tatami-veranda', 'library-aisle', 'neon-crosswalk', 'snow-lamp'],
  },
  {
    id: 'nature',
    label: '自然与天台',
    keys: ['rooftop-dusk', 'sakura-path', 'ginkgo-avenue', 'starry-terrace', 'beach-sunset'],
  },
  {
    id: 'dance',
    label: '舞台与舞者',
    keys: ['stage-idol-dancer', 'flowing-hanfu-dancer', 'ballet-studio-dancer', 'cyber-popping-dancer', 'jazz-club-dancer'],
  },
  {
    id: 'intimate',
    label: '亲密与写真',
    keys: ['adult-couple', 'onsen-mist', 'moonlit-bath', 'private-sitter', 'bedroom-silk', 'midnight-wine-sofa'],
  },
]

const ACTION_STANDARD_SECTIONS: readonly SectionSpec[] = [
  {
    id: 'portrait',
    label: '角色微动',
    keys: ['blink', 'glance-back', 'breeze', 'tuck-hair', 'gentle-smile', 'shy-blush', 'look-up-sky', 'hair-flip-breeze', 'reach-lens', 'stretch-waking', 'turn-dress-sway'],
  },
  {
    id: 'narrative',
    label: '日常叙事',
    keys: ['raise-umbrella', 'look-up-from-letter', 'swaying-lantern', 'reach-for-book', 'two-steps', 'sip-warm-cup', 'catch-petal', 'turn-in-wind', 'adjust-scarf', 'turn-page', 'lean-window', 'tiptoe-water', 'lift-hem-step'],
  },
  {
    id: 'dance',
    label: '舞蹈律动',
    keys: [
      'idol-step-wink', 'finger-heart-sway', 'waltz-spin-skirt', 'ribbon-sleeve-dance',
      'shoulder-groove-hair', 'hand-gesture-beat', 'ballet-pirouette', 'cyber-popping-hit',
      'fan-turn-grace', 'latin-hip-spin', 'wrist-shuffle-groove', 'cute-wiggle-bounce',
      'alluring-hip-sway', 'jazz-body-roll', 'wipe-glass-sway', 'sensual-slow-dance', 'intimate-chair-sway',
    ],
  },
  {
    id: 'intimate',
    label: '亲密写真',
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
    label: '姿态与神情',
    keys: ['shift-weight', 'soft-breath', 'eyes-open-fl', 'back-to-turn-fl', 'skirt-settle-fl', 'smile-bloom', 'turn-to-camera', 'dance-pose-bridge'],
  },
  {
    id: 'space',
    label: '空间与光影',
    keys: ['depth-transition', 'profile-shift', 'dusk-to-lamps-fl', 'step-closer'],
  },
  {
    id: 'intimate',
    label: '亲密过渡',
    keys: ['shared-lean', 'robe-loosen-transition'],
  },
]

const ACTION_DRIVER_SECTIONS: readonly SectionSpec[] = [
  {
    id: 'natural',
    label: '自然神态',
    keys: ['focused', 'bright', 'soft-eye-contact', 'gentle-warm', 'thoughtful-calm', 'whispering-lips', 'shy-glance', 'playful-lively'],
  },
  {
    id: 'stage',
    label: '舞台表现',
    keys: ['stage-idol-expression', 'motion-jazz-charm'],
  },
  {
    id: 'intimate',
    label: '亲密神态',
    keys: ['tender-gaze', 'intimate-haze'],
  },
]

const CAMERA_SECTIONS: readonly SectionSpec[] = [
  { id: 'basic', label: '基础运镜', keys: ['still', 'push', 'zoom-slow-in', 'pull', 'pan', 'orbit'] },
  { id: 'dynamic', label: '摇移与跟拍', keys: ['tilt-up', 'tilt-down', 'follow', 'low-glide', 'handheld'] },
]

const ATMOSPHERE_SECTIONS: readonly SectionSpec[] = [
  {
    id: 'indoor',
    label: '窗光与室内',
    keys: ['sheer-curtain', 'lantern-shadows', 'warm-window', 'cool-fill', 'dusk-softness', 'linen-light', 'blinds-stripes', 'candle-bokeh', 'sunlit-dance-studio'],
  },
  {
    id: 'nature',
    label: '季节与自然',
    keys: ['sakura-drift', 'ginkgo-leaves', 'golden-sunset', 'snow-fall', 'moonlit-mist', 'firefly-night', 'dappled-shade', 'sea-breeze', 'depth-parallax', 'rising-light'],
  },
  {
    id: 'stage',
    label: '夜景与舞台',
    keys: ['tram-lights', 'neon-rain', 'fireworks-glow', 'stage-spotlight', 'neon-beat-glow'],
  },
  {
    id: 'intimate',
    label: '亲密氛围',
    keys: ['warm-steam', 'pool-caustics', 'velvet-club-glow', 'dim-amber-glow'],
  },
]

const ENDING_SECTIONS: readonly SectionSpec[] = [
  {
    id: 'emotion',
    label: '情绪定格',
    keys: ['settle-gaze', 'rest', 'smile-hold', 'slow-fade', 'look-into-lens', 'turn-away-calm', 'eyes-flutter-rest'],
  },
  {
    id: 'story',
    label: '剧情与衔接',
    keys: ['offer-book', 'match-first', 'match-last', 'loop-ready-sway'],
  },
  {
    id: 'dance',
    label: '舞蹈收拍',
    keys: ['dance-pose-hold', 'dance-camera-smile'],
  },
  {
    id: 'intimate',
    label: '亲密余韵',
    keys: ['hold-contact', 'close-warm-embrace', 'soft-breath-close'],
  },
]

const SOUND_SECTIONS: readonly SectionSpec[] = [
  { id: 'indoor', label: '室内与日常', keys: ['room', 'paper', 'library-hush', 'fireplace-crackle', 'cafe-murmur', 'footsteps'] },
  { id: 'nature', label: '天气与自然', keys: ['rain-glass', 'wet-platform', 'alley-wind', 'autumn-leaves', 'cicada-chime', 'sea-waves', 'sakura-breeze', 'snow-quiet'] },
  { id: 'stage', label: '城市与舞台', keys: ['train-hum', 'city-night', 'dance-floor-steps', 'sleeve-and-chime', 'finger-snap-clap', 'studio-pointe-floor'] },
  { id: 'intimate', label: '贴近与水声', keys: ['breath-and-knit', 'silk-rustle', 'onsen-water', 'warm-heartbeat'] },
]

const MUSIC_SECTIONS: readonly SectionSpec[] = [
  { id: 'calm', label: '舒缓纯乐', keys: ['none', 'piano', 'strings', 'guitar', 'piano-guitar', 'music-box', 'harp-dream', 'ambient-pad'] },
  { id: 'mood', label: '爵士与日常', keys: ['jazz-night', 'bright-anime', 'waltz-strings'] },
  { id: 'dance', label: '舞曲与卡点', keys: ['idol-pop-beat', 'synth-dance-groove', 'hiphop-bass-hit', 'latin-guitar-percussion', 'viral-phonk-groove'] },
]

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
  if (slot === 'framing') return '选定取景范围或机位视角；再次点击已选词条可取消。'
  if (slot === 'subject') return '交代开场的人物与所在空间；再次点击已选词条可取消。'
  if (slot === 'camera') return '决定机位如何移动；不选则由模型按镜头自动运镜。'
  if (slot === 'atmosphere') return '补充光线、天气或舞台光效；再次点击已选词条可取消。'
  if (slot === 'ending') return '指定镜头最后如何收束与停顿；再次点击已选词条可取消。'
  if (mode === 'first-last-frame') return '决定首帧与尾帧之间的姿态、光线或空间过渡方式。'
  if (mode.endsWith('-driver')) return '动作或口型由驱动素材决定，这里只需补充眼神和神态。'
  return '选择一个清晰的主要动作或舞段；再次点击已选词条可取消。'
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
    if (matched.length) sections.push({ id: spec.id, label: spec.label, options: matched })
  }

  const remaining = options.filter(option => !assigned.has(option.value))
  if (remaining.length) sections.push({ id: 'other', label: '其他', options: remaining })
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
  const haystack = `${option.label} ${option.text} ${option.rating ?? '全年龄'}`.toLowerCase()
  return tokens.every(token => haystack.includes(token))
}

export function presetCategoriesFor(mode: VideoPromptMode, rating: string | number = 'all') {
  const present = new Set(
    videoPromptPresets[mode]
      .filter(preset => matchesVideoPresetRating(preset, rating))
      .map(preset => preset.category),
  )
  return [
    { id: 'all' as const, label: '全部' },
    ...(Object.entries(videoPresetCategories) as [VideoPresetCategory, string][])
      .filter(([id]) => present.has(id))
      .map(([id, label]) => ({ id, label })),
  ]
}

const soundBlockOptions: readonly VideoPromptBlockOption[] = Object.entries(sounds).map(([value, option]) => ({
  value,
  label: option.label,
  text: option.zh,
}))

const musicBlockOptions: readonly VideoPromptBlockOption[] = Object.entries(musicMap).map(([value, option]) => ({
  value,
  label: option.label,
  text: option.zh,
}))

export const videoSoundChoices: readonly VideoAudioChoice[] = [
  { value: '', label: '随场景', text: '按镜头描述与场景自动匹配环境声。' },
  ...soundBlockOptions.map(({ value, label, text }) => ({ value, label, text })),
]

export const videoMusicChoices: readonly VideoAudioChoice[] = [
  { value: '', label: '随描述', text: '按镜头情绪自动匹配或由文字决定。' },
  ...musicBlockOptions.map(({ value, label, text }) => ({ value, label, text })),
]

export const videoSoundSections: readonly VideoPromptBlockSection[] = buildSections(soundBlockOptions, SOUND_SECTIONS)
export const videoMusicSections: readonly VideoPromptBlockSection[] = buildSections(musicBlockOptions, MUSIC_SECTIONS)

export const videoPromptGuidance: Record<VideoPromptMode, string> = {
  text: '交代谁在什么地方，再写一个清楚的动作和收尾。',
  image: '从首帧接着写，描述接下来怎么动。',
  'first-last-frame': '写清姿态、机位或光线怎么从首帧过渡到尾帧。',
  'motion-driver': '动作由参考视频决定。可以补充光影、画风和神态。',
  'voice-driver': '口型跟随配音。可以补充说话时的情绪、眼神和光影。',
}

function supportsMode(option: PromptOption, mode: VideoPromptMode) {
  return !option.modes || option.modes.includes(mode)
}

function slotDisplayLabel(slot: VideoVisualSlot, mode: VideoPromptMode) {
  if (slot === 'action' && mode.endsWith('-driver')) return '神态'
  if (slot === 'action' && mode === 'first-last-frame') return '过渡动作'
  return slots[slot].label
}

export function videoPromptGroups(
  mode: VideoPromptMode,
  ratingFilter: string | number = 'all',
  currentRecipe?: VideoPromptRecipe,
): VideoPromptSlotGroup[] {
  return videoVisualSlots.filter(slot => supportsMode(slots[slot], mode)).map(slot => {
    const emptyLabel = slot === 'camera' ? '自动' : '未选'
    const selectableOptions: VideoPromptBlockOption[] = Object.entries(slots[slot].options)
      .filter(([value, option]) => supportsMode(option, mode)
        && (matchesBlockRating(option, ratingFilter) || currentRecipe?.[slot] === value))
      .map(([value, option]) => ({ value, label: option.label, text: option.zh, rating: option.rating }))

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
    items.push({ key: slot, slot, slotLabel: slotDisplayLabel(slot, mode), label: option.label })
    if (option.zh) sentences.push(option.zh)
  }
  if (supportsAudio && recipe.audio) {
    const sound = recipe.audio.sound ? sounds[recipe.audio.sound] : undefined
    if (sound && recipe.audio.sound) {
      items.push({ key: 'audio:sound', audioKey: 'sound', slotLabel: '声景', label: sound.label })
      sentences.push(sound.zh)
    }
    if (supportsDialogueAndMusic) {
      const music = recipe.audio.music ? musicMap[recipe.audio.music] : undefined
      if (music && recipe.audio.music) {
        items.push({ key: 'audio:music', audioKey: 'music', slotLabel: '配乐', label: music.label })
        sentences.push(music.zh)
      }
      const dialogue = recipe.audio.dialogue?.trim()
      if (dialogue) {
        const preview = dialogue.length > 16 ? `${dialogue.slice(0, 16)}…` : dialogue
        items.push({ key: 'audio:dialogue', audioKey: 'dialogue', slotLabel: '对白', label: preview })
        sentences.push(`对白：「${dialogue}」`)
      }
    }
  }
  return { items, prose: sentences.join('') }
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

export function hasVideoPromptContent(mode: VideoPromptMode, recipe: VideoPromptRecipe, description: string) {
  const slotsWithContent: readonly VideoVisualSlot[] = mode === 'text' ? ['subject', 'action', 'atmosphere']
    : ['action', 'camera', 'atmosphere', 'ending']
  return !!description.trim() || slotsWithContent.some(slot => {
    const id = recipe[slot]
    const option = id && slots[slot].options[id]
    return !!option && supportsMode(slots[slot], mode) && supportsMode(option, mode)
  })
}

export function videoPromptBlockText(recipe: VideoPromptRecipe, slot: VideoVisualSlot) {
  return slots[slot].options[recipe[slot] ?? '']?.zh ?? ''
}
