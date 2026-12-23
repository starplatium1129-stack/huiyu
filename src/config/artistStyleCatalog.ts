import type { ArtistStyleOption, ArtistStyleProfile, ArtistTraitId } from './artistStyles.ts'
import catalogData from './artistStyleCatalogData.json' with { type: 'json' }
import { tConfigCatalog } from '../i18n/configCatalog.ts'
import { localizeArtistEntry, localizeArtistTraitFilter, localizeArtistTraitLabel } from '../i18n/dataDisplay.ts'
import { uiLocale } from '../i18n/runtime.ts'

interface ArtistTraitFilterDef {
  id: ArtistTraitId
  label: string
  group: 'rendering' | 'lighting' | 'linework'
}

export const ARTIST_TRAIT_FILTERS: readonly ArtistTraitFilterDef[] = Object.freeze(
  (catalogData.traitFilters as readonly ArtistTraitFilterDef[]).map(def => Object.freeze({
    id: def.id,
    group: def.group,
    get label() { return localizeArtistTraitFilter(def.id, def.label) },
  })),
)

const RAW_TRAIT_LABELS = catalogData.traitLabels as Record<ArtistTraitId, string>
const reactiveTraitLabels = {} as Record<ArtistTraitId, string>
for (const [id, label] of Object.entries(RAW_TRAIT_LABELS) as [ArtistTraitId, string][]) {
  Object.defineProperty(reactiveTraitLabels, id, {
    enumerable: true,
    get() { return localizeArtistTraitLabel(id, label) },
  })
}
export const ARTIST_TRAIT_LABELS: Readonly<Record<ArtistTraitId, string>> = Object.freeze(reactiveTraitLabels)

const ARTIST_STYLE_PROFILES = catalogData.profiles as Readonly<Record<string, ArtistStyleProfile>>

const BASE_ARTIST_STYLE_OPTIONS: readonly ArtistStyleOption[] = [
  {
    id: 'blue_archive_style',
    name: 'Blue Archive Style',
    get cnName() { return tConfigCatalog('styleBlueArchiveName') },
    waiTag: 'blue_archive_style',
    animaTag: 'blue archive style',
    get description() { return tConfigCatalog('styleBlueArchiveDesc') },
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
    if (option.id === 'blue_archive_style') {
      return profile
        ? Object.freeze({ ...option, traits: profile.traits, works: profile.works, bestFor: profile.bestFor })
        : option
    }
    const baseName = option.name
    const baseCnName = option.cnName
    const baseDesc = option.description
    const baseMasterpiece = option.masterpiece
    const baseBestFor = profile?.bestFor
    return Object.freeze({
      ...option,
      ...(profile ? { traits: profile.traits, works: profile.works } : {}),
      get name() { return localizeArtistEntry(option.id)?.name || baseName },
      get cnName() {
        if (uiLocale.value === 'zh-CN') return baseCnName
        const loc = localizeArtistEntry(option.id)?.name
        return loc && loc !== baseName ? loc : undefined
      },
      get description() { return localizeArtistEntry(option.id)?.description || baseDesc },
      get masterpiece() { return localizeArtistEntry(option.id)?.masterpiece || baseMasterpiece },
      get bestFor() { return localizeArtistEntry(option.id)?.bestFor || baseBestFor },
    })
  }),
)
