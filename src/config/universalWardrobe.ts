import { tConfigCatalog } from '../i18n/configCatalog.ts'
interface UniversalWardrobePreset {
  id: string
  label: string
  icon?: string
  description: string
  tags: string[]
}

/** 全角色通用·二次元经典特殊特典战袍预设（独立懒加载模块） */
export const UNIVERSAL_WARDROBE_PRESETS: UniversalWardrobePreset[] = [
  // --- 泳装篇：四大二次元经典现象级名场面 ---
  {
    id: 'wet-shirt-bikini',
    get label() { return tConfigCatalog('wardWetShirtLabel') },
    get description() { return tConfigCatalog('wardWetShirtDesc') },
    tags: ['wet_white_shirt', 'see-through_shirt', 'bikini_under_clothes', 'drenched', 'triangle_bikini', 'side-tie_panties', 'cleavage', 'bare_legs', 'barefoot'],
  },
  {
    id: 'competition-swimsuit',
    get label() { return tConfigCatalog('wardCompSwimLabel') },
    get description() { return tConfigCatalog('wardCompSwimDesc') },
    tags: ['white_competition_swimsuit', 'competition_swimsuit', 'highleg_swimsuit', 'glossy_fabric', 'cleavage', 'bare_legs', 'barefoot'],
  },
  {
    id: 'micro-string-bikini',
    get label() { return tConfigCatalog('wardMicroBikiniLabel') },
    get description() { return tConfigCatalog('wardMicroBikiniDesc') },
    tags: ['micro_bikini', 'string_bikini', 'minimal_fabric', 'triangle_bikini', 'side-tie_panties', 'cleavage', 'bare_midriff', 'barefoot'],
  },
  {
    id: 'cutout-monokini',
    get label() { return tConfigCatalog('wardMonokiniLabel') },
    get description() { return tConfigCatalog('wardMonokiniDesc') },
    tags: ['monokini', 'halterneck_swimsuit', 'black_bikini', 'side_cutout', 'cleavage_cutout', 'bare_midriff', 'bare_hips', 'barefoot'],
  },

  // --- 毛衣/战袍篇：同人现象级神装 ---
  {
    id: 'keyhole-sweater',
    get label() { return tConfigCatalog('wardHeartSweaterLabel') },
    get description() { return tConfigCatalog('wardHeartSweaterDesc') },
    tags: ['keyhole_sweater', 'heart_cutout', 'cleavage_opening', 'sleeveless_turtleneck', 'ribbed_sweater', 'bare_shoulders', 'bare_legs'],
  },
  {
    id: 'virgin-killer-white',
    get label() { return tConfigCatalog('wardVkSweaterLabel') },
    get description() { return tConfigCatalog('wardVkSweaterDesc') },
    tags: ['virgin_killer_sweater', 'backless_sweater', 'turtleneck_sweater', 'sleeveless_sweater', 'sideboob', 'bare_back', 'bare_shoulders', 'bare_legs', 'frilled_socks'],
  },
  {
    id: 'virgin-killer-black',
    get label() { return tConfigCatalog('wardBlackSweaterLabel') },
    get description() { return tConfigCatalog('wardBlackSweaterDesc') },
    tags: ['virgin_killer_sweater', 'black_sweater', 'backless_sweater', 'turtleneck_sweater', 'sleeveless_sweater', 'sideboob', 'bare_back', 'bare_shoulders', 'bare_legs'],
  },

  // --- 兔女郎与紧身胶衣篇 ---
  {
    id: 'glossy-bunny',
    get label() { return tConfigCatalog('wardBunnyLabel') },
    get description() { return tConfigCatalog('wardBunnyDesc') },
    tags: ['bunny_suit', 'glossy_latex', 'bunny_ears', 'bowtie', 'cuffs', 'bare_shoulders', 'cleavage', 'fishnet_thighhighs', 'high_heels'],
  },
  {
    id: 'sheer-bunny',
    get label() { return tConfigCatalog('wardSheerBunnyLabel') },
    get description() { return tConfigCatalog('wardSheerBunnyDesc') },
    tags: ['sheer_bunny_suit', 'bunny_suit', 'bunny_ears', 'translucent_cloth', 'see-through', 'cleavage_cutout', 'bare_shoulders', 'garter_straps', 'black_thighhighs', 'stiletto_heels'],
  },
  {
    id: 'sleek-bodysuit',
    get label() { return tConfigCatalog('wardCatsuitLabel') },
    get description() { return tConfigCatalog('wardCatsuitDesc') },
    tags: ['sleeveless_bodysuit', 'skin-tight', 'form-fitting', 'backless_bodysuit', 'bare_shoulders', 'cleavage', 'bare_legs', 'barefoot'],
  },

  // --- 居家女友/男友风篇：纯欲下衣失踪 ---
  {
    id: 'boyfriend-jersey',
    get label() { return tConfigCatalog('wardJerseyLabel') },
    get description() { return tConfigCatalog('wardJerseyDesc') },
    tags: ['oversized_jersey', 'basketball_jersey', 'sleeveless_jersey', 'falling_strap', 'bare_shoulders', 'collarbone', 'bare_legs', 'bottomless', 'barefoot'],
  },
  {
    id: 'oversized-boyfriend-shirt',
    get label() { return tConfigCatalog('wardBoyfriendShirtLabel') },
    get description() { return tConfigCatalog('wardBoyfriendShirtDesc') },
    tags: ['oversized_shirt', 'boyfriend_shirt', 'white_shirt', 'unbuttoned', 'falling_strap', 'bare_shoulders', 'collarbone', 'bare_legs', 'bottomless'],
  },

  // --- 节日与私密睡袍/情趣篇 ---
  {
    id: 'sheer-babydoll',
    get label() { return tConfigCatalog('wardBabydollLabel') },
    get description() { return tConfigCatalog('wardBabydollDesc') },
    tags: ['sheer_babydoll', 'open-front_negligee', 'translucent_cloth', 'see-through', 'falling_strap', 'bare_shoulders', 'cleavage', 'bare_legs', 'silk_slip'],
  },
  {
    id: 'lingerie-garter',
    get label() { return tConfigCatalog('wardGarterLabel') },
    get description() { return tConfigCatalog('wardGarterDesc') },
    tags: ['black_lace_lingerie', 'bra_lift', 'exposed_breasts', 'bare_breasts', 'nipples', 'areola', 'garter_straps', 'black_thighhighs', 'tight_straps', 'crotchless_panties', 'exposed_pussy', 'pussy_juice'],
  },
  {
    id: 'santa-capelet',
    get label() { return tConfigCatalog('wardSantaLabel') },
    get description() { return tConfigCatalog('wardSantaDesc') },
    tags: ['santa_costume', 'red_dress', 'white_fur_trim', 'santa_hat', 'santa_capelet', 'off_shoulder', 'black_belt', 'white_thighhighs', 'black_boots'],
  },
]
