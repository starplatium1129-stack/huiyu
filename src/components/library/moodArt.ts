import moodJoyArt from '@/assets/illustrations/mood-joy.webp'
import moodLoveArt from '@/assets/illustrations/mood-love.webp'
import moodCalmArt from '@/assets/illustrations/mood-calm.webp'
import moodSadArt from '@/assets/illustrations/mood-sad.webp'
import moodTensionArt from '@/assets/illustrations/mood-tension.webp'
import moodWarmthArt from '@/assets/illustrations/mood-warmth.webp'
const MOOD_ARTS: Record<string, string> = {
  joy: moodJoyArt, love: moodLoveArt, calm: moodCalmArt,
  sad: moodSadArt, tension: moodTensionArt, warmth: moodWarmthArt,
}

export function moodIllustration(id: string) {
  return MOOD_ARTS[id] ?? moodCalmArt
}
