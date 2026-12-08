import type { ArtistStyleOption, ArtistStyleProfile, ArtistTraitId } from './artistStyles.ts'
import catalogData from './artistStyleCatalogData.json' with { type: 'json' }

interface ArtistTraitFilterDef {
  id: ArtistTraitId
  label: string
  group: 'rendering' | 'lighting' | 'linework'
}

export const ARTIST_TRAIT_FILTERS: readonly ArtistTraitFilterDef[] = Object.freeze(
  catalogData.traitFilters as readonly ArtistTraitFilterDef[],
)

export const ARTIST_TRAIT_LABELS: Readonly<Record<ArtistTraitId, string>> = Object.freeze(
  catalogData.traitLabels as Record<ArtistTraitId, string>,
)

const ARTIST_STYLE_PROFILES = catalogData.profiles as Readonly<Record<string, ArtistStyleProfile>>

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
  ...(catalogData.curated as readonly ArtistStyleOption[]),
  ...(catalogData.features as readonly ArtistStyleOption[]),
  ...(catalogData.official as readonly ArtistStyleOption[]),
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
