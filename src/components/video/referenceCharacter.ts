import { catalogApi } from '../../api/catalogApi'
import { parsePopularCharacter } from '../../utils/popularContent'
import { parseCharacterProfiles } from '../../utils/characterProfiles'
import { isRecord, stringList } from '../../utils/dataRecords'
import { proseToken } from '../../utils/promptPhraseTables'
import { studioOutfitBundle } from '../../composables/scene/useDirectorCatalog'

export async function readReferenceCharacter(charId: string, signal: AbortSignal) {
  const result = await catalogApi.character(charId, signal)
  if (result.character !== null) {
    const character = parsePopularCharacter(result.character)
    if (!character || character.id !== charId) throw new Error('角色资料无效')
    return character
  } else {
    const character = parseCharacterProfiles([result.profile])[0]
    if (!character || character.id !== charId || !isRecord(result.profile)) throw new Error('角色资料无效')
    const raw = result.profile
    const traits = Array.isArray(raw.traits) ? raw.traits.map(value => typeof value === 'string' ? value : isRecord(value) ? value.tag : '').filter((value): value is string => typeof value === 'string') : []
    const wardrobe = isRecord(raw.lora) && isRecord(raw.lora.special_outfits) ? raw.lora.special_outfits : {}
    return {
      identityTokens: [character.alias[0] || character.name, ...traits],
      displayName: character.name,
      identityProse: [character.alias[0] || character.name, ...traits.map(proseToken)].filter(Boolean).join(', '),
      outfits: Object.entries(wardrobe).map(([id, value], index) => {
        const tokens = stringList(value)
        const bundle = studioOutfitBundle(charId, id)
        return { id, name: bundle?.label || proseToken(tokens[0] || '') || '自定义服装', prose: tokens.map(proseToken).filter(Boolean).join(', '), tokens, default: index === 0 }
      }),
    }
  }
}

export type ReferenceCharacter = Awaited<ReturnType<typeof readReferenceCharacter>>
