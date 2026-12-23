import type { PopularCharacter, PopularOutfit } from '@/types/character'
import { wardrobeTokens } from '../utils/wardrobeContent.ts'
import { tConfigCatalog } from '../i18n/configCatalog.ts'

// 剧本模式数据：ScenarioView 展示，PromptBuilderView 消费 ?scenario= 深链。
// 抽出来是为了避免视图之间互相 import；两处共用同一份数据与替换逻辑。

export type ScenarioCharacter = 'nene' | 'natsume'
export type ScenarioResolution = keyof typeof SCENARIO_RES_MAP

export interface ScenarioAct {
  n: string
  title: string
  en: string
  desc: string
  emotion: string
  res: ScenarioResolution
  neg: string
  prompt: string
}

export interface Scenario {
  outfitProse: string
  id: string
  icon: string
  iconName: 'cherry' | 'rain' | 'flower' | 'book'
  name: string
  en: string
  desc: string
  acts: ScenarioAct[]
}

export const SCENARIO_RES_MAP = {
  'Square':    { dim:'1024×1024', vram:'~10GB', get reason() { return tConfigCatalog('resSquare') } },
  'Half-body': { dim:'832×1216',  vram:'~10GB', get reason() { return tConfigCatalog('resHalfBody') } },
  'Full CG':   { dim:'1216×832',  vram:'~10GB', get reason() { return tConfigCatalog('resFullCg') } },
  'Wide CG':   { dim:'1344×768',  vram:'~12GB', get reason() { return tConfigCatalog('resWideCg') } },
  'Tall':      { dim:'768×1344',  vram:'~12GB', get reason() { return tConfigCatalog('resTall') } },
  'Close-up':  { dim:'832×1216',  vram:'~10GB', get reason() { return tConfigCatalog('resCloseUp') } },
  'Portrait':  { dim:'832×1216',  vram:'~10GB', get reason() { return tConfigCatalog('resPortrait') } },
  'Mobile':    { dim:'768×1280',  vram:'~8GB',  get reason() { return tConfigCatalog('resMobile') } },
} as const

const SCENARIO_CHAR_TRAITS: Record<ScenarioCharacter, string> = {
  nene: 'white_hair, very_long_hair, low_twintails, purple_eyes, ahoge, hair_ribbon',
  natsume: 'black_hair, long_hair, yellow_eyes, mole_under_eye, hairclip',
}
const SCENARIO_CHAR_NAME: Record<ScenarioCharacter, string> = {
  nene: 'ayachi_nene',
  natsume: 'shiki_natsume',
}

/** 把模板里的 {{char}}/{{traits}} 替换成指定角色的词条 */
function substituteScenarioPrompt(tpl: string, char: ScenarioCharacter): string {
  return tpl.split('\n').map(line => {
    let next = line.replace(/\{\{char\}\}/g, SCENARIO_CHAR_NAME[char]).replace(/\{\{traits\}\}/g, SCENARIO_CHAR_TRAITS[char])
    if (char === 'nene' && /school uniform/i.test(next)) next = next.replace(/school uniform/i, 'nene_school_uniform, school uniform')
    return next
  }).join('\n')
}

export const SCENARIOS: Scenario[] = [
  { id:'promise', icon:'cherry', iconName:'cherry', get name() { return tConfigCatalog('scPromiseName') }, en:'After-School Promise', get desc() { return tConfigCatalog('scPromiseDesc') },
    outfitProse:'wearing a school uniform',
    acts:[
      { n:'01', get title() { return tConfigCatalog('scPromise1Title') }, en:'Empty Classroom', get desc() { return tConfigCatalog('scPromise1Desc') }, get emotion() { return tConfigCatalog('emoExpect') }, res:'Half-body', neg:'night, snow, autumn leaves',
        prompt:'masterpiece, best quality, very aesthetic, absurdres\n1girl, solo, {{char}}, {{traits}}\nschool uniform\nclassroom, window, afternoon, sunlight streaming, dust motes\ngentle smile, soft eyes, looking through window, expectant\nclose-up, upper body\ncentered composition, by window, soft focus\nwindow light, soft afternoon glow, warm, quiet atmosphere\nbeautiful detailed eyes, depth of field' },
      { n:'02', get title() { return tConfigCatalog('scPromise2Title') }, en:'School Hallway', get desc() { return tConfigCatalog('scPromise2Desc') }, get emotion() { return tConfigCatalog('emoNervous') }, res:'Half-body', neg:'night, darkness, sunny, bright sunlight, outdoor',
        prompt:'masterpiece, best quality, very aesthetic, absurdres\n1girl, solo, {{char}}, {{traits}}\nschool uniform\nschool hallway, long corridor, tiled floor, windows on one side\nnervous, walking, looking ahead, gentle\nmedium shot, walking away, from behind\nleft composition, leading lines, perspective depth\nafternoon light, soft glow through windows, quiet\nbeautiful detailed eyes, depth of field, echo atmosphere' },
      { n:'03', get title() { return tConfigCatalog('scPromise3Title') }, en:'School Gate', get desc() { return tConfigCatalog('scPromise3Desc') }, get emotion() { return tConfigCatalog('emoExpect') }, res:'Full CG', neg:'night, snow, autumn leaves, indoor',
        prompt:'masterpiece, best quality, very aesthetic, absurdres\n1girl, solo, {{char}}, {{traits}}\nschool uniform, backpack\nschool gate, road stretching, sakura trees, golden hour sky\nstanding, looking afar, expectant, gentle posture\nwide shot, full body, distant\nrule of thirds, by school gate, depth\ngolden hour, warm light, backlit, soft shadows\nhair blowing, petals floating, depth of field' },
      { n:'04', get title() { return tConfigCatalog('scPromise4Title') }, en:'The Turn', get desc() { return tConfigCatalog('scPromise4Desc') }, get emotion() { return tConfigCatalog('emoGentle') }, res:'Half-body', neg:'night, darkness, snow, rain',
        prompt:'masterpiece, best quality, very aesthetic, absurdres\n1girl, solo, {{char}}, {{traits}}\nschool uniform, pleated skirt\nschool gate, cherry blossoms in bloom, petals floating\ngentle smile, soft eyes, blush, looking at viewer\nmedium shot, looking back, over shoulder\nrule of thirds, by school gate, depth\ngolden hour, backlit, soft shadows, warm atmosphere\nbeautiful detailed eyes, depth of field' },
    ]
  },
  { id:'rainy', icon:'rain', iconName:'rain', get name() { return tConfigCatalog('scRainyName') }, en:'Sharing an Umbrella', get desc() { return tConfigCatalog('scRainyDesc') },
    outfitProse:'wearing a school uniform',
    acts:[
      { n:'01', get title() { return tConfigCatalog('scRainy1Title') }, en:'Rain Falls', get desc() { return tConfigCatalog('scRainy1Desc') }, get emotion() { return tConfigCatalog('emoSad') }, res:'Wide CG', neg:'sunny, bright lighting, day, summer, cherry blossoms',
        prompt:'masterpiece, best quality, very aesthetic, absurdres\n1girl, solo, {{char}}, {{traits}}\nschool uniform, no umbrella, wet\nrainy street, wet road, puddle reflections, grey sky\nsad, distant gaze, walking alone\nwide shot, full body, small in frame\nrule of thirds, leading lines, depth\novercast, cool tones, soft diffused light, rainy atmosphere\nbeautiful detailed eyes, depth of field, melancholic' },
      { n:'02', get title() { return tConfigCatalog('scRainy2Title') }, en:'The Umbrella', get desc() { return tConfigCatalog('scRainy2Desc') }, get emotion() { return tConfigCatalog('emoShy') }, res:'Half-body', neg:'sunny, bright lighting, day, summer, dramatic',
        prompt:'masterpiece, best quality, very aesthetic, absurdres\n1girl, solo, {{char}}, {{traits}}\nschool uniform, holding umbrella, rain in background\ngentle surprise, soft expression, shy, slight blush, looking at viewer\nmedium shot, upper body, intimate\ncentered, foreground umbrella edge\novercast, cool color tones, warm interaction, soft\nbeautiful detailed eyes, depth of field' },
      { n:'03', get title() { return tConfigCatalog('scRainy3Title') }, en:'Under One Umbrella', get desc() { return tConfigCatalog('scRainy3Desc') }, get emotion() { return tConfigCatalog('emoIntimate') }, res:'Close-up', neg:'sunny, bright lighting, day, summer, outdoor',
        prompt:'masterpiece, best quality, very aesthetic, absurdres\n1girl, solo, {{char}}, {{traits}}\nunder umbrella, rain, close to viewer\nshy, looking away, slight blush, intimate\nclose-up, face and umbrella edge, intimate distance\ncentered, foreground framing\novercast, rainy atmosphere, soft lighting, cool tones\nbeautiful detailed eyes, beautiful detailed hair, depth of field' },
    ]
  },
  { id:'sakura', icon:'flower', iconName:'flower', get name() { return tConfigCatalog('scSakuraName') }, en:'Under the Sakura', get desc() { return tConfigCatalog('scSakuraDesc') },
    outfitProse:'wearing a school uniform',
    acts:[
      { n:'01', get title() { return tConfigCatalog('scSakura1Title') }, en:'Waiting', get desc() { return tConfigCatalog('scSakura1Desc') }, get emotion() { return tConfigCatalog('emoExpect') }, res:'Full CG', neg:'night, snow, autumn leaves, winter, rain',
        prompt:'masterpiece, best quality, very aesthetic, absurdres\n1girl, solo, {{char}}, {{traits}}\nschool uniform, spring coat\npark, sakura tree in full bloom, petals floating, afternoon\nexpectant, looking at path, gentle, hopeful\nwide shot, full body, among sakura\nrule of thirds, layered foreground petals, depth\nsoft spring light, warm pink glow, petals in air, dreamlike\nhair blowing, beautiful detailed eyes, depth of field' },
      { n:'02', get title() { return tConfigCatalog('scSakura2Title') }, en:'Falling Petals', get desc() { return tConfigCatalog('scSakura2Desc') }, get emotion() { return tConfigCatalog('emoHappy') }, res:'Half-body', neg:'night, snow, autumn leaves, indoor',
        prompt:'masterpiece, best quality, very aesthetic, absurdres\n1girl, solo, {{char}}, {{traits}}\nschool uniform, cherry blossoms falling\npark, sakura tree, petals in air, spring afternoon\nhappy, looking up, reaching for petals, playful\nmedium shot, upper body, near\ncentered, foreground petals framing\nsoft spring light, pink glow, petals, airy\nhair blowing, beautiful detailed eyes, depth of field' },
      { n:'03', get title() { return tConfigCatalog('scSakura3Title') }, en:'Reunion', get desc() { return tConfigCatalog('scSakura3Desc') }, get emotion() { return tConfigCatalog('emoJoyful') }, res:'Half-body', neg:'night, snow, rain, autumn leaves',
        prompt:'masterpiece, best quality, very aesthetic, absurdres\n1girl, solo, {{char}}, {{traits}}\nschool uniform, sakura in hair\npark, sakura tree, petals on ground, spring\ngentle smile, eyes lighting up, blush, looking at viewer\nmedium shot, upper body, intimate\nrule of thirds, foreground sakura branches\nsoft spring light, warm glow, petals falling, romantic\nbeautiful detailed eyes, depth of field' },
    ]
  },
]

export function findScenario(id: string): Scenario | null {
  return SCENARIOS.find(scenario => scenario.id === id) ?? null
}

/** Replace authored placeholders, preserving act-specific props and actions. */
export function scenarioCastPrompt(template: string, base: ScenarioCharacter, cast?: PopularCharacter, outfit?: PopularOutfit): string {
  if (!cast || !outfit) return substituteScenarioPrompt(template, base)
  const lines = template.split('\n')
  const identity = wardrobeTokens(outfit.identityTokensOverride ?? [])
  lines[1] = `1girl, solo, ${(identity.length ? identity : cast.identityTokens).join(', ')}`
  const wardrobe = wardrobeTokens(outfit.tokens).join(', ')
  if (!wardrobe) return lines.join('\n')
  lines[2] = /\bschool uniform\b/i.test(lines[2] || '')
    ? lines[2].replace(/\bschool uniform\b/ig, wardrobe)
    : `${wardrobe}, ${lines[2] || ''}`
  return lines.join('\n')
}
