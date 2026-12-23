import { uiLocale } from '@/i18n/runtime'
import { catalogFieldsText, type CatalogFieldsMessageKey } from '@/i18n/catalogFields'
import type { CatalogKind, CatalogRecord } from '@/api/catalogApi'
import { franchiseLabel } from '@/utils/franchiseLabel'
import { tComposablesScene } from '@/i18n/composablesScene'

export const CATALOG_LABELS: Record<CatalogKind, string> = {
  get character() { return catalogFieldsText('characters') }, get outfit() { return catalogFieldsText('outfits') }, get scene() { return catalogFieldsText('stories') }, get blueprint() { return catalogFieldsText('blueprints') }, get document() { return catalogFieldsText('tags') },
}
const DOCUMENT_TITLES: Record<string, string> = {
  get tags() { return catalogFieldsText('terms') }, get curation() { return catalogFieldsText('recommended') }, get 'tag-dictionary-policy'() { return catalogFieldsText('synonyms') },
  get 'prompt-pinned-scenes'() { return catalogFieldsText('confirmed') }, get 'retired-scenes'() { return catalogFieldsText('archived') }, get loras() { return catalogFieldsText('resources') },
}
export function catalogTitle(kind: CatalogKind, id: string, title = ''): string {
  return kind === 'document' ? DOCUMENT_TITLES[id] || catalogFieldsText('settings') : title || catalogFieldsText('untitled')
}
export function recordTitle(record: CatalogRecord, untitledLabel?: string): string {
  const data = record.data as Record<string, unknown>
  const profile = data.profile as Record<string, unknown> | undefined
  const popular = data.popular as Record<string, unknown> | undefined
  const outfit = data.outfit as Record<string, unknown> | undefined
  const authored = String(data.title || popular?.displayName || profile?.name || outfit?.name || '')
  return !authored && record.kind !== 'document' && untitledLabel !== undefined ? untitledLabel : catalogTitle(record.kind, record.id, authored)
}
export function catalogRating(value: string): string {
  return ({ get All() { return catalogFieldsText('allAges') }, get SFW() { return catalogFieldsText('allAges') }, get R15() { return catalogFieldsText('teen') }, get R18() { return catalogFieldsText('adult') } } as Record<string, string>)[value] || ''
}
export function catalogCategory(value: string): string {
  const known: Record<string, string> = { get Core() { return catalogFieldsText('main') }, get custom() { return catalogFieldsText('custom') }, get after_story() { return catalogFieldsText('after') }, get After_Story() { return catalogFieldsText('after') }, get daily() { return catalogFieldsText('daily') }, get iconic() { return catalogFieldsText('iconic') }, get special_nsfw() { return catalogFieldsText('privateScene') } }
  if (known[value]) return known[value]
  const original = franchiseLabel(value)
  if (!/[\u3400-\u9fff]/.test(original) && !/After_Story/i.test(original)) return ''
  const label = original.replace(/After_Story/gi, catalogFieldsText('after')).replaceAll('/', ' · ')
  return label
}
export function catalogDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? catalogFieldsText('unknownTime') : new Intl.DateTimeFormat(uiLocale.value, { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date)
}

export interface CatalogField { path: string; label: string; type?: 'list' | 'boolean' | 'long'; section: CatalogFieldsMessageKey }
const fields = (section: CatalogFieldsMessageKey, entries: Array<[string, CatalogFieldsMessageKey, CatalogField['type']?]>): CatalogField[] => entries.map(([path, label, type]) => ({ path, get label() { return catalogFieldsText(label) }, type, section }))
export const CATALOG_FIELDS: Record<CatalogKind, CatalogField[]> = {
  character: [
    ...fields('social', [['profile.identity.region', 'region'], ['profile.identity.race', 'race'], ['profile.identity.school', 'school'], ['profile.identity.classificationSource', 'classification']]),
    ...fields('profile', [['profile.name', 'name'], ['profile.alias', 'alias', 'list'], ['profile.source', 'source'], ['profile.speech', 'opening'], ['profile.bg_story', 'background', 'long'], ['profile.personality', 'personality', 'list'], ['profile.accent_color', 'accent'], ['profile.portrait', 'portrait']]),
    ...fields('visual', [['profile.visual_dna.hair', 'hair'], ['profile.visual_dna.hair_color', 'hairColor'], ['profile.visual_dna.eyes', 'eyes'], ['profile.visual_dna.hairstyle', 'hairstyle'], ['profile.visual_dna.uniform', 'costume'], ['profile.visual_dna.expression', 'expression'], ['profile.visual_dna.style', 'style'], ['profile.visual_dna.signature', 'signature'], ['profile.traits', 'traits', 'list']]),
    ...fields('identity', [['popular.displayName', 'displayName'], ['popular.originalName', 'originalName'], ['popular.franchise', 'series'], ['popular.recommendedEngine', 'usualEngine'], ['popular.supportedEngines', 'engines', 'list'], ['popular.adultEligibility', 'age'], ['popular.aliases', 'searchNames', 'list'], ['popular.identityProse', 'description', 'long'], ['popular.identityTokens', 'tokens', 'list'], ['popular.negativeTokens', 'avoid', 'list'], ['popular.exactTokens', 'matchTerms', 'list'], ['popular.exactPrefixes', 'prefixes', 'list']]),
    ...fields('firstOutfit', [['draftDefaultOutfit.id', 'outfitId'], ['draftDefaultOutfit.name', 'outfitName'], ['draftDefaultOutfit.prose', 'outfitDescription', 'long'], ['draftDefaultOutfit.tokens', 'outfitTerms', 'list']]),
  ],
  outfit: [
    ...fields('outfitBinding', [['characterId', 'character'], ['outfit.id', 'outfitId'], ['outfit.name', 'name'], ['outfit.default', 'defaultOutfit', 'boolean']]),
    ...fields('outfitContents', [['outfit.prose', 'outfitDescription', 'long'], ['outfit.tokens', 'outfitTerms', 'list']]),
  ],
  scene: [
    ...fields('basics', [['title', 'title'], ['category', 'category'], ['char', 'character'], ['outfitId', 'outfitId'], ['rating', 'rating'], ['mature', 'adult', 'boolean'], ['story', 'story', 'long'], ['storyJa', 'japaneseStory', 'long']]),
    ...fields('facts', [['location', 'location'], ['timeOfDay', 'timeOfDay'], ['weather', 'weather'], ['lighting', 'lighting'], ['camera', 'camera'], ['emotion', 'emotion'], ['tags', 'tagList', 'list'], ['recommendedSize', 'size']]),
    ...fields('prompts', [['prompt', 'imageTerms', 'long'], ['negative', 'avoidContent', 'long'], ['animaCaption', 'anima', 'long'], ['promptProse', 'krea', 'long']]),
  ],
  blueprint: [
    ...fields('basics', [['title', 'title'], ['category', 'category'], ['characterId', 'character'], ['outfitId', 'outfitId'], ['sampleRating', 'sampleRating'], ['adult', 'adultBlueprint', 'boolean'], ['description', 'notes', 'long']]),
    ...fields('facts', [['location', 'location'], ['action', 'action', 'long'], ['timeOfDay', 'timeOfDay'], ['lighting', 'lighting'], ['camera', 'camera'], ['mood', 'emotion'], ['sceneTags', 'sceneTags', 'list'], ['recommendedSize', 'size'], ['compositionIntent', 'composition']]),
    ...fields('prompts', [['promptProse', 'krea', 'long'], ['animaCaption', 'anima', 'long'], ['promptTokens', 'imageTerms', 'list'], ['negativeTokens', 'avoidContent', 'list'], ['nsfwProse', 'extended', 'long'], ['nsfwTokens', 'extendedTerms', 'list'], ['coverageTags', 'coverage', 'list']]),
  ],
  document: [],
}
export function fieldValue(data: CatalogRecord['data'], path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined, data)
}
export function setField(data: CatalogRecord['data'], field: CatalogField, input: string | boolean) {
  const segments = field.path.split('.'), key = segments.pop()!
  let target = data as Record<string, unknown>
  for (const segment of segments) {
    if (!target[segment] || typeof target[segment] !== 'object') target[segment] = {}
    target = target[segment] as Record<string, unknown>
  }
  target[key] = field.type === 'list' ? String(input).split('\n').map(v => v.trim()).filter(Boolean) : input
}
export function blankRecord(kind: CatalogKind): CatalogRecord {
  const data: Record<string, unknown> = kind === 'character' ? { id: '', profile: { id: '', name: '' } }
    : kind === 'outfit' ? { characterId: '', outfit: { id: '', name: '', default: false, prose: '', tokens: [] } }
      : kind === 'blueprint' ? { id: '', title: '', characterId: '', outfitId: '', category: '', description: '', location: '', action: '', timeOfDay: '', lighting: '', camera: '', mood: '', promptProse: '', promptTokens: [], negativeTokens: [], recommendedSize: '', adult: false, sampleRating: 'All' }
        : { id: '', title: '', char: 'nene', character: ['nene'], category: 'custom', story: '', storyJa: '', rating: 'All', mature: false, tags: [], prompt: '', negative: '', animaCaption: '' }
  return { kind, id: '', revision: 0, sortOrder: 0, createdAt: null, updatedAt: null, data }
}
export function blankPopularCharacter(): CatalogRecord {
  const record = blankRecord('character')
  record.data = {
    id: '',
    profile: { id: '', name: '', type: 'popular', source: '', speech: '', visual_dna: { signature: '' }, traits: [], portrait: { image: '../assets/characters/portrait-pending.svg', get alt() { return tComposablesScene('portraitPending') } } },
    popular: { id: '', displayName: '', originalName: '', franchise: '', identityProse: '', identityTokens: [], negativeTokens: [],
      recommendedEngine: 'anima-miaomiao-v1.6', supportedEngines: ['anima-miaomiao-v1.6'], adultEligibility: 'adult' },
    draftDefaultOutfit: { id: '', name: '', prose: '', tokens: [] },
  }
  return record
}
