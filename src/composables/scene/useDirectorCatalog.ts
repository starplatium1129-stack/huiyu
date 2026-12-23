import { CANONICAL_OUTFITS } from '../../utils/canonicalOutfits.ts'
import { tComposablesScene } from '../../i18n/composablesScene.ts'

interface OutfitBundle {
  id: string
  character: 'nene' | 'natsume'
  profileKey: string
  label: string
  tags: string[]
}

/**
 * UI catalog key normalization only. Prompt token policy stays inside
 * usePromptAssembly/promptPolicy so this view remains a consumer.
 */
export function normalizeCatalogKey(token: string): string {
  return String(token || '')
    .replace(/^\s*\[NEG\]\s*/i, '')
    .replace(/^\s*<lora:|>\s*$/gi, '')
    .replace(/^\s*\(+|\)+\s*$/g, '')
    .replace(/:\s*-?\d+(?:\.\d+)?\s*$/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-/]+/g, '_')
}

export const OUTFIT_BUNDLES: OutfitBundle[] = [
  {
    id: 'nene-witch', profileKey: 'official_witch', character: 'nene', get label() { return tComposablesScene('outfitNeneWitch') },
    tags: ['nene_witch_canonical', 'official_witch_outfit', 'witch_hat', 'pink_striped_hat_ribbon', 'black_cape', 'vivid_pink_lining', 'criss_cross_halter', 'crop_top', 'strap_between_breasts', 'striped_bow', 'bare_midriff', 'cleavage', 'sideboob', 'underboob', 'no_bra', 'black_pleated_mini_skirt', 'asymmetrical_legwear', 'striped_thighhighs', 'single_thighhigh', 'frilled_socks', 'black_boots'],
  },
  {
    id: 'nene-virgin-killer', profileKey: 'special_virgin_killer', character: 'nene', get label() { return tComposablesScene('outfitNeneVirginKiller') },
    tags: ['virgin_killer_sweater', 'backless_sweater', 'turtleneck_sweater', 'sleeveless_sweater', 'sideboob', 'bare_back', 'bare_shoulders', 'bare_legs', 'frilled_socks'],
  },
  {
    id: 'nene-sheer-bunny', profileKey: 'special_sheer_bunny', character: 'nene', get label() { return tComposablesScene('outfitNeneSheerBunny') },
    tags: ['sheer_bunny_suit', 'bunny_suit', 'bunny_ears', 'translucent_cloth', 'see-through', 'cleavage_cutout', 'bare_shoulders', 'garter_straps', 'black_thighhighs', 'stiletto_heels'],
  },
  {
    id: 'nene-front-tie-bikini', profileKey: 'special_front_tie_bikini', character: 'nene', get label() { return tComposablesScene('outfitNeneFrontTieBikini') },
    tags: ['front-tie_bikini', 'triangle_bikini', 'striped_bikini', 'side-tie_panties', 'cleavage', 'bare_shoulders', 'bare_midriff', 'barefoot'],
  },
  {
    id: 'nene-santa', profileKey: 'special_santa', character: 'nene', get label() { return tComposablesScene('outfitNeneSanta') },
    tags: ['santa_costume', 'red_dress', 'white_fur_trim', 'santa_hat', 'santa_capelet', 'off_shoulder', 'black_belt', 'white_thighhighs', 'black_boots'],
  },
  {
    id: 'nene-school', profileKey: 'official_school', character: 'nene', get label() { return tComposablesScene('outfitNeneSchool') },
    tags: ['nene_school_uniform', 'school_uniform', 'blazer', 'yellow_bowtie', 'plaid_skirt', 'pleated_skirt', 'grey_skirt', 'black_thighhighs'],
  },
  {
    id: 'nene-sailor', profileKey: 'official_sailor', character: 'nene', get label() { return tComposablesScene('outfitNeneSailor') },
    tags: ['nene_sailor_uniform', 'grey_sailor_collar', 'black_shirt', 'sailor_shirt', 'serafuku'],
  },
  {
    id: 'nene-blue-pajamas', profileKey: 'official_blue_pajamas', character: 'nene', get label() { return tComposablesScene('outfitNeneBluePajamas') },
    tags: ['nene_blue_pajamas', 'pajamas', 'animal_print', 'cat_print', 'long_sleeves'],
  },
  {
    id: 'nene-green-sleepwear', profileKey: 'official_green_sleepwear', character: 'nene', get label() { return tComposablesScene('outfitNeneGreenSleepwear') },
    tags: ['nene_green_sleepwear', 'sleepwear', 'nightgown', 'polka_dot', 'short_sleeves', 'twin_braids'],
  },
  {
    id: 'natsume-qipao', profileKey: 'official_qipao', character: 'natsume', get label() { return tComposablesScene('outfitNatsumeQipao') },
    tags: ['natsume_official_qipao', 'chinese_clothes', 'china_dress', 'red_dress', 'floral_print', 'side_slit', 'long_sleeves', 'black_thighhighs', 'hair_bun', 'double_bun', 'hair_flower', 'red_flower'],
  },
  {
    id: 'natsume-virgin-killer', profileKey: 'special_virgin_killer', character: 'natsume', get label() { return tComposablesScene('outfitNatsumeVirginKiller') },
    tags: ['virgin_killer_sweater', 'black_sweater', 'backless_sweater', 'turtleneck_sweater', 'sleeveless_sweater', 'sideboob', 'bare_back', 'bare_shoulders', 'bare_legs'],
  },
  {
    id: 'natsume-glossy-bunny', profileKey: 'special_glossy_bunny', character: 'natsume', get label() { return tComposablesScene('outfitNatsumeGlossyBunny') },
    tags: ['bunny_suit', 'glossy_latex', 'bunny_ears', 'bowtie', 'cuffs', 'bare_shoulders', 'cleavage', 'fishnet_thighhighs', 'high_heels'],
  },
  {
    id: 'natsume-criss-cross-bikini', profileKey: 'special_criss_cross_bikini', character: 'natsume', get label() { return tComposablesScene('outfitNatsumeCrissCrossBikini') },
    tags: ['criss-cross_bikini', 'black_bikini', 'wrap_bikini', 'side-tie_panties', 'midriff_straps', 'cleavage', 'bare_midriff', 'barefoot'],
  },
  {
    id: 'natsume-velvet-santa', profileKey: 'special_velvet_santa', character: 'natsume', get label() { return tComposablesScene('outfitNatsumeVelvetSanta') },
    tags: ['santa_costume', 'red_dress', 'white_fur_trim', 'santa_hat', 'off_shoulder', 'black_belt', 'black_thighhighs', 'high_heels'],
  },
  {
    id: 'natsume-cafe', profileKey: 'official_cafe', character: 'natsume', get label() { return tComposablesScene('outfitNatsumeCafe') },
    tags: ['natsume_cafe_uniform', 'white_shirt', 'suspenders', 'suspender_skirt', 'brown_skirt', 'long_sleeves', 'collared_shirt', 'purple_ribbon', 'hair_flower'],
  },
  {
    id: 'natsume-maid', profileKey: 'official_maid', character: 'natsume', get label() { return tComposablesScene('outfitNatsumeMaid') },
    tags: ['natsume_maid_uniform', 'maid', 'maid_apron', 'white_apron', 'maid_headdress', 'long_sleeves', 'frills'],
  },
  {
    id: 'natsume-sleepwear', profileKey: 'official_sleepwear', character: 'natsume', get label() { return tComposablesScene('outfitNatsumeSleepwear') },
    tags: [...CANONICAL_OUTFITS.natsumeSleepwear.tags],
  },
]

export function studioOutfitBundle(character: string, profileKey: string) {
  return OUTFIT_BUNDLES.find(bundle => bundle.character === character && bundle.profileKey === profileKey)
}

export const R18_CONTROLS = [
  { character: 'nene', tag: 'nene_r18', get label() { return tComposablesScene('r18Nene') } },
  { character: 'natsume', tag: 'natsume_r18', get label() { return tComposablesScene('r18Natsume') } },
] as const

export const NON_MANUAL_TAGS = new Set([
  'masterpiece', 'best_quality', 'highly_detailed', 'absurdres', 'very_aesthetic',
  'amazing_quality', 'newest', 'ultra_detailed', 'highres', 'score_9', 'score_8_up',
  'worst_quality', 'low_quality', 'normal_quality', 'lowres', 'blurry', 'jpeg_artifacts',
  'text', 'watermark', 'logo', 'signature', 'bad_anatomy', 'bad_hands', 'extra_fingers',
  'missing_fingers', 'fused_fingers', 'extra_arms', 'extra_legs', 'deformed',
  'bad_proportions', 'duplicate', 'cropped', 'child', 'loli', 'underage',
])
