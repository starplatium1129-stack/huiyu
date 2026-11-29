import type { ArtistStyleOption } from './artistStyles.ts'
import { CURATED_STYLE_OPTIONS } from './artistStyleCatalogCurated.ts'
import { FEATURE_STYLE_OPTIONS } from './artistStyleCatalogFeatures.ts'
import { ARTIST_STYLE_OFFICIAL_OPTIONS } from './artistStyleCatalogOfficial.ts'
import { ARTIST_STYLE_PROFILES, ARTIST_TRAIT_FILTERS, ARTIST_TRAIT_LABELS } from './artistStyleProfiles.ts'

export { ARTIST_TRAIT_FILTERS, ARTIST_TRAIT_LABELS }

const BASE_ARTIST_STYLE_OPTIONS: readonly ArtistStyleOption[] = [
  {
    id: 'blue_archive_style',
    name: 'Blue Archive Style',
    cnName: '蔚蓝档案风格',
    waiTag: 'blue_archive_style',
    animaTag: 'blue archive style',
    description: '《蔚蓝档案》画风提示词',
    category: 'pure',
    verification: 'style',
    keywords: ['碧蓝档案', '蔚蓝档案', 'blue archive'],
  },
  ...CURATED_STYLE_OPTIONS,
  ...FEATURE_STYLE_OPTIONS,
  ...ARTIST_STYLE_OFFICIAL_OPTIONS,
]

export const ARTIST_STYLE_OPTIONS: readonly ArtistStyleOption[] = Object.freeze(
  BASE_ARTIST_STYLE_OPTIONS.map(option => {
    const profile = ARTIST_STYLE_PROFILES[option.id]
    if (!profile) return option
    return Object.freeze({
      ...option,
      traits: profile.traits,
      works: profile.works,
      bestFor: profile.bestFor,
    })
  }),
)
