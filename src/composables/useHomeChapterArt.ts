import { computed } from 'vue'
import { homeChapterPictures } from '@/assets/illustrations/chapters/sources'
import { useThemeIllustration } from './useThemeIllustration'

export interface HomeChapterPicture { src: string; avif?: string; webp?: string }

export function useHomeChapterArt(subject: keyof typeof homeChapterPictures) {
  const picture = homeChapterPictures[subject]
  const source = useThemeIllustration(picture.src, subject)
  // Terraria has independent pixel art. Do not let any other theme's srcset
  // override it when changing theme in a cached Home view.
  return computed<HomeChapterPicture>(() => source.value === picture.src ? picture : { src: source.value })
}
