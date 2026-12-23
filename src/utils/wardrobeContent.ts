import type { PopularCharacter } from '../types/character'
import { mutualGroupWithCategory } from './promptDiagnostics.ts'
import { normalizeProseKey, proseToken } from './proseKey.ts'
export {
  isWardrobeContextTag,
  wardrobeTokens,
  wardrobeProse,
  sanitizeOutfitOverride,
  parseOutfitOverride,
} from './wardrobeFilter.ts'


// Garments belong to the selected outfit or reference, not permanent identity.
const GARMENT_TOKEN_RE =
  /^(?:[a-z0-9]+_)*(?:clothes|clothing|outfit|costume|coat|overcoat|trench_coat|jacket|dress|gown|sundress|skirt|miniskirt|overskirt|shirt|blouse|tunic|pants|trousers|jeans|shorts|hotpants|crop_top|tank_top|bodysuit|leotard|corset|bodice|bustier|bra|panties|underwear|boots|shoes|heels|sneakers|sandals|slippers|loafers|socks|tights|pantyhose|stockings|leggings|thighhighs|thigh_highs|over_knee_socks|knee_socks|garters?|uniform|serafuku|suit|robe|cloak|cape|capelet|shawl|poncho|hoodie|sweater|cardigan|vest|apron|kimono|yukata|qipao|cheongsam|sash|obi|habit|veil|swimsuit|swimwear|bikini|monokini|sarong|towel|pajamas|sleepwear|nightgown|nightdress|babydoll|negligee|chemise|romper|jumpsuit|tracksuit|lingerie|choker|gloves|scarf|necktie|bowtie|belt|hat|helmet|armor|footwear|headdress)$/

export function isGarmentToken(token: string): boolean {
  const key = normalizeProseKey(token).replace(/-/g, '_')
  return ['playboy_bunny', 'kneehighs', 'casual', 'bikini_top', 'bikini_bottom', 'lingerie_set', 'naked_towel', 'wet_towel', 'bath_towel'].includes(key) || key.endsWith('_bikini_top') || GARMENT_TOKEN_RE.test(key)
}

/** Explicit undress states replace inherited outfits just as garments do.
 * Body parts, bare shoulders and held towels alone do not establish an outfit. */
export function isOutfitToken(token: string): boolean {
  const key = normalizeProseKey(token).replace(/-/g, '_')
  return isGarmentToken(key) || mutualGroupWithCategory(key)?.category === 'outfit'
    || /^(?:nude|naked|fully_nude|completely_nude|no_clothes|unclothed|topless|bottomless|shirtless)$/.test(key)
}

const EXPRESSION_RE = /(?:^|_)(?:smile|smiling|blush|blushing|expressionless|expression|crying|tears|teary|sad|happy|angry|shy|pout|pouting)(?:_|$)/
const DIRECTION_RE = /^(?:looking|standing|sitting|lying|kneeling|squatting|holding|carrying|walking|running|leaning|peace_sign|v_sign|closed_eyes|open_mouth|closed_mouth|close_up|medium_shot|wide_shot|full_body|upper_body|cowboy_shot|pov|depth_of_field|bokeh)(?:_|$)/
const SETTING_RE = /(?:^|_)(?:background|backdrop|lighting|sunlight|moonlight|sunset|sunrise|beach|library|classroom|bedroom|forest|sky|scenery)(?:_|$)/

/** A selected character supplies stable features; references own scene and performance. */
export function standaloneIdentityTokens(tokens: readonly string[]): string[] {
  return tokens.filter(token => {
    const key = normalizeProseKey(token)
    return !isGarmentToken(key) && !mutualGroupWithCategory(key)
      && !EXPRESSION_RE.test(key) && !DIRECTION_RE.test(key) && !SETTING_RE.test(key)
  })
}

/** Reuse the structured visual identity instead of attempting to edit free-form role prose. */
export function standaloneIdentityProse(character: PopularCharacter): string {
  const name = character.identityProse.match(/^(.+?)(?:\s+from\s+|,)/i)?.[1]
    || character.originalName
  const introduction = character.identityProse.match(/^(.+?\s+from\s+[^,]+),/i)?.[1]
    || `${name} from ${character.franchise}`
  const names = new Set([
    character.id, character.originalName, name, character.franchise,
    ...character.aliases, ...character.exactTokens, ...(character.copyrightTokens || []), ...(character.characterTokens || []),
  ].map(normalizeProseKey))
  const avoided = new Set((character.dnaLock?.avoid ?? []).map(normalizeProseKey))
  const traits = standaloneIdentityTokens(character.identityTokens)
    .filter(token => {
      const key = normalizeProseKey(token)
      return !names.has(key) && !avoided.has(key) && !/^(?:\d+girls?|\d+boys?|solo)$/.test(key)
    })
    .map(proseToken).filter(Boolean)
  return `${introduction}, the only character in the image${traits.length ? `, with ${[...new Set(traits)].join(', ')}` : ''}`
}
