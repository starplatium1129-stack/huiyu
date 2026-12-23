import type { ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import { tGuestStudio, type GuestStudioMessageKey } from '@/i18n/guestStudio'

export type GuestSection = 'character' | 'scene' | 'free'

export interface GuestIdea {
  id: string
  titleKey: GuestStudioMessageKey
  captionKey: GuestStudioMessageKey
  icon: ArchiveIconName
  prompt: string
}

interface GuestMoodChip {
  id: string
  labelKey: GuestStudioMessageKey
  icon: ArchiveIconName
  snippet: string
}

export const DEFAULT_GUEST_EXAMPLE =
  'An anime illustration of a tiny bookshop at dusk. Rain streaks the windows, amber lamps light the shelves, and the glow reflects on the wet pavement.'

export const GUEST_IDEAS: readonly GuestIdea[] = [
  {
    id: 'rainy-bookshop',
    titleKey: 'ideaRainyBookshopTitle',
    captionKey: 'ideaRainyBookshopCaption',
    icon: 'book',
    prompt: DEFAULT_GUEST_EXAMPLE,
  },
  {
    id: 'seaside-train',
    titleKey: 'ideaSeasideTrainTitle',
    captionKey: 'ideaSeasideTrainCaption',
    icon: 'sun',
    prompt:
      'An anime illustration of a quiet coastal train platform at sunset, golden light sparkling over calm ocean waves, gentle breeze, warm cinematic sky.',
  },
  {
    id: 'sakura-walk',
    titleKey: 'ideaSakuraWalkTitle',
    captionKey: 'ideaSakuraWalkCaption',
    icon: 'cherry',
    prompt:
      'An anime illustration of a peaceful cherry blossom sloped street in spring morning, backlit petals drifting in the breeze, soft dappled sunlight on stone steps.',
  },
  {
    id: 'starry-greenhouse',
    titleKey: 'ideaStarryGreenhouseTitle',
    captionKey: 'ideaStarryGreenhouseCaption',
    icon: 'moon',
    prompt:
      'An anime illustration of an enchanting glass conservatory at night filled with blooming flowers, warm lantern glow inside, deep starry sky overhead.',
  },
  {
    id: 'afternoon-cafe',
    titleKey: 'ideaAfternoonCafeTitle',
    captionKey: 'ideaAfternoonCafeCaption',
    icon: 'coffee',
    prompt:
      'An anime illustration of a cozy corner table in a quiet wooden cafe, afternoon sunlight streaming through sheer curtains, steaming coffee cup and open sketchbook.',
  },
  {
    id: 'snow-lantern',
    titleKey: 'ideaSnowLanternTitle',
    captionKey: 'ideaSnowLanternCaption',
    icon: 'snowflake',
    prompt:
      'An anime illustration of a quiet snowy stone lane at night, soft snowflakes falling around warm glowing paper lanterns, serene winter atmosphere.',
  },
]

export const GUEST_MOOD_CHIPS: readonly GuestMoodChip[] = [
  { id: 'sunset', labelKey: 'moodSunset', icon: 'sun', snippet: 'warm golden sunset light' },
  { id: 'sakura', labelKey: 'moodSakura', icon: 'cherry', snippet: 'drifting sakura petals' },
  { id: 'rain', labelKey: 'moodRain', icon: 'rain', snippet: 'gentle evening rain, wet reflections' },
  { id: 'starlight', labelKey: 'moodStarlight', icon: 'moon', snippet: 'starlit night sky, soft breeze' },
  { id: 'smile', labelKey: 'moodSmile', icon: 'happy', snippet: 'gentle warm smile' },
  { id: 'window', labelKey: 'moodWindow', icon: 'bywindow', snippet: 'standing by the window, looking back' },
  { id: 'closeup', labelKey: 'moodCloseup', icon: 'closeup', snippet: 'portrait close-up, soft depth of field' },
  { id: 'cafe', labelKey: 'moodCafe', icon: 'coffee', snippet: 'cozy cafe afternoon ambiance' },
]

export function getGuestCharacterAmbience(characterId?: string, characterTitle?: string) {
  if (characterId === 'nene') {
    return {
      title: tGuestStudio('ambienceNeneTitle'),
      quote: tGuestStudio('ambienceNeneQuote'),
    }
  }
  if (characterId === 'natsume') {
    return {
      title: tGuestStudio('ambienceNatsumeTitle'),
      quote: tGuestStudio('ambienceNatsumeQuote'),
    }
  }
  if (characterTitle) {
    return {
      title: tGuestStudio('ambienceCharacterTitle', { name: characterTitle }),
      quote: tGuestStudio('ambienceCharacterQuote', { name: characterTitle }),
    }
  }
  return {
    title: tGuestStudio('ambienceDefaultTitle'),
    quote: tGuestStudio('ambienceDefaultQuote'),
  }
}

export function hasMoodSnippet(prompt: string, snippet: string): boolean {
  return prompt.toLowerCase().includes(snippet.toLowerCase())
}

export function toggleMoodSnippet(prompt: string, snippet: string): string {
  const escaped = snippet.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matchPattern = new RegExp(`(?:,\\s*|\\s+)?${escaped}(?:\\s*,)?`, 'i')
  if (matchPattern.test(prompt)) {
    return prompt
      .replace(matchPattern, ', ')
      .replace(/^[,\s]+|[,\s]+$/g, '')
      .replace(/,\s*,+/g, ', ')
  }
  const trimmed = prompt.trim().replace(/[,\s]+$/g, '')
  return trimmed ? `${trimmed}, ${snippet}` : snippet
}
