// 导演台：情绪、镜头、光照、构图、色彩情调静态定义

import type { ArchiveIconName } from '../components/visual/icons/types.ts'
import { tConfigCatalog } from '../i18n/configCatalog.ts'

/** 工作台与场景维护共用身份锚点，其余外貌细节交给模型补全。 */
export const CHAR_PROMPT: Record<string, string> = {
  nene: '1girl, solo, ayachi_nene, white_hair, low_twintails, purple_eyes, pink_hair_ribbons',
  natsume: '1girl, solo, shiki_natsume, black_hair, long_hair, yellow_eyes, mole_under_eye, hairclip',
  triad: '2girls',
}

/** Anima section metadata. Names classify existing tokens; works have their own output section. */
export const STUDIO_PROMPT_SUBJECTS: Record<string, { characterTokens: string[]; copyrightTokens: string[] }> = {
  nene: { characterTokens: ['ayachi_nene'], copyrightTokens: ['sanoba_witch'] },
  natsume: { characterTokens: ['shiki_natsume'], copyrightTokens: ['cafe_stella_to_shinigami_no_chou'] },
  triad: { characterTokens: ['ayachi_nene', 'shiki_natsume'], copyrightTokens: ['sanoba_witch', 'cafe_stella_to_shinigami_no_chou'] },
}

interface ChoiceDef { id: string; iconName: ArchiveIconName; name: string; en: string; prompt?: string }
interface ColorMoodDef { id: string; iconName: ArchiveIconName; name: string; en: string; colors: string[]; desc: string; prompt: string }
export interface StyleEraDef {
  id: string
  name: string
  prompt: string
  /** 选复古年代时，自动从负向词中移除会抵消复古画风的标签。 */
  stripNegative?: readonly string[]
}
/** 带单色矢量图标的选项（ArchiveIcon 名），替代彩色 Emoji 的 UI 展示 */
interface IconChoiceDef extends ChoiceDef {}

export const STYLE_ERAS: StyleEraDef[] = [
  { id: '', get name() { return tConfigCatalog('eraDefault') }, prompt: '' },
  { id: 'modern', get name() { return tConfigCatalog('eraModern') }, prompt: 'newest, year 2025' },
  { id: '2010s', get name() { return tConfigCatalog('era2010s') }, prompt: 'year 2015' },
  { id: '2000s', get name() { return tConfigCatalog('era2000s') }, prompt: 'year 2005, retro artstyle', stripNegative: ['oldest', 'early', 'old'] },
  { id: '1990s', get name() { return tConfigCatalog('era1990s') }, prompt: '1990s, retro artstyle', stripNegative: ['oldest', 'early', 'old'] },
]

export interface AtmosphereBoostDef {
  id: 'blurred_bg' | 'photo_bg'
  label: string
  prompt: string
  tip: string
}

export const ATMOSPHERE_BOOSTS: AtmosphereBoostDef[] = [
  { id: 'blurred_bg', get label() { return tConfigCatalog('atmoBlurredLabel') }, prompt: 'blurred background', get tip() { return tConfigCatalog('atmoBlurredTip') } },
  { id: 'photo_bg', get label() { return tConfigCatalog('atmoPhotoLabel') }, prompt: 'photo background', get tip() { return tConfigCatalog('atmoPhotoTip') } },
]

export const EMOTION: IconChoiceDef[] = [
  { id:'happy',   iconName:'happy',   get name() { return tConfigCatalog('emoHappy') }, en:'Happy',     prompt:'happy' },
  { id:'shy',     iconName:'shy',     get name() { return tConfigCatalog('emoShy') }, en:'Shy',       prompt:'shy, blush' },
  { id:'miss',    iconName:'miss',    get name() { return tConfigCatalog('emoMiss') }, en:'Missing',   prompt:'wistful' },
  { id:'expect',  iconName:'expect',  get name() { return tConfigCatalog('emoExpect') }, en:'Expectant', prompt:'excited, sparkling eyes' },
  { id:'nervous', iconName:'nervous', get name() { return tConfigCatalog('emoNervous') }, en:'Nervous',   prompt:'nervous, blush' },
  { id:'gentle',  iconName:'gentle',  get name() { return tConfigCatalog('emoGentle') }, en:'Gentle',    prompt:'light smile' },
  { id:'moved',   iconName:'moved',   get name() { return tConfigCatalog('emoMoved') }, en:'Moved',     prompt:'teary_eyes' },
  { id:'sad',     iconName:'sad',     get name() { return tConfigCatalog('emoSad') }, en:'Sad',       prompt:'sad' },
  { id:'calm',    iconName:'calm',    get name() { return tConfigCatalog('emoCalm') }, en:'Calm',      prompt:'calm' },
  { id:'joyful',  iconName:'joyful',  get name() { return tConfigCatalog('emoJoyful') }, en:'Joyful',    prompt:'in_love, blush' },
  { id:'relaxed', iconName:'relaxed', get name() { return tConfigCatalog('emoRelaxed') }, en:'Relaxed',   prompt:'relaxed' },
  { id:'serious', iconName:'serious', get name() { return tConfigCatalog('emoSerious') }, en:'Serious',   prompt:'serious' },
  { id:'love',    iconName:'love',    get name() { return tConfigCatalog('emoLove') }, en:'In Love',   prompt:'in_love, blush' },
  { id:'sleepy',  iconName:'sleepy',  get name() { return tConfigCatalog('emoSleepy') }, en:'Sleepy',    prompt:'sleepy' },
  { id:'spoiled', iconName:'spoiled', get name() { return tConfigCatalog('emoSpoiled') }, en:'Spoiled',   prompt:'pout' },
  { id:'wronged', iconName:'wronged', get name() { return tConfigCatalog('emoWronged') }, en:'Wronged',   prompt:'teary_eyes, pout' },
]

export const SHOT: ChoiceDef[] = [
  { id:'close',  iconName:'closeup',   get name() { return tConfigCatalog('shotClose') }, en:'Close-up',     prompt:'close-up' },
  { id:'medium', iconName:'midshot',   get name() { return tConfigCatalog('shotMedium') }, en:'Medium Shot',  prompt:'medium shot' },
  { id:'wide',   iconName:'wideshot',  get name() { return tConfigCatalog('shotWide') }, en:'Wide Shot',    prompt:'wide shot' },
  { id:'pov',    iconName:'pov',       get name() { return tConfigCatalog('shotPov') }, en:'POV',          prompt:'pov' },
  { id:'low',    iconName:'lowangle',  get name() { return tConfigCatalog('shotLow') }, en:'Low Angle',    prompt:'low angle' },
  { id:'high',   iconName:'highangle', get name() { return tConfigCatalog('shotHigh') }, en:'High Angle',   prompt:'high angle' },
  { id:'side',   iconName:'sideview',  get name() { return tConfigCatalog('shotSide') }, en:'Side View',    prompt:'side view' },
  { id:'turn',   iconName:'turnshot',  get name() { return tConfigCatalog('shotTurn') }, en:'Turn Back',    prompt:'looking back' },
  { id:'over',   iconName:'selfie',    get name() { return tConfigCatalog('shotOver') }, en:'Selfie',       prompt:'selfie' },
  { id:'detail', iconName:'detail',    get name() { return tConfigCatalog('shotDetail') }, en:'Detail',       prompt:'extreme close-up' },
]

export const LIGHTING: ChoiceDef[] = [
  { id:'golden',   iconName:'goldenhour',  get name() { return tConfigCatalog('lightGolden') }, en:'Golden Hour',  prompt:'golden hour' },
  { id:'window',   iconName:'windowlight', get name() { return tConfigCatalog('lightWindow') }, en:'Window Light', prompt:'window light' },
  { id:'back',     iconName:'backlight',   get name() { return tConfigCatalog('lightBack') }, en:'Backlight',    prompt:'backlighting' },
  { id:'moon',     iconName:'moonlight',   get name() { return tConfigCatalog('lightMoon') }, en:'Moonlight',    prompt:'moonlight' },
  { id:'lantern',  iconName:'lantern',     get name() { return tConfigCatalog('lightLantern') }, en:'Warm Light',   prompt:'warm lighting' },
  { id:'overcast', iconName:'overcast',    get name() { return tConfigCatalog('lightOvercast') }, en:'Overcast',    prompt:'overcast' },
]

export const COMPOSITION: ChoiceDef[] = [
  { id:'center',     iconName:'centercomp', get name() { return tConfigCatalog('compCenter') }, en:'Center',      prompt:'centered composition' },
  { id:'rule3',      iconName:'rule3',      get name() { return tConfigCatalog('compRule3') }, en:'Rule of 3',   prompt:'rule of thirds' },
  { id:'left',       iconName:'leftcomp',   get name() { return tConfigCatalog('compLeft') }, en:'Left',        prompt:'subject on the left side of the image' },
  { id:'right',      iconName:'rightcomp',  get name() { return tConfigCatalog('compRight') }, en:'Right',       prompt:'subject on the right side of the image' },
  { id:'foreground', iconName:'foreground', get name() { return tConfigCatalog('compForeground') }, en:'Foreground',  prompt:'blurry foreground' },
  { id:'frame',      iconName:'framecomp',  get name() { return tConfigCatalog('compFrame') }, en:'Frame',       prompt:'natural framing' },
  { id:'bywindow',   iconName:'bywindow',   get name() { return tConfigCatalog('compByWindow') }, en:'By Window',   prompt:'by window' },
]

export const COLOR_MOODS: ColorMoodDef[] = [
  { id:'joy',     iconName:'sun',      get name() { return tConfigCatalog('moodJoyName') }, en:'Joy', prompt:'yellow theme, warm tones', get desc() { return tConfigCatalog('moodJoyDesc') }, colors:['#FFE082','#FFD54F','#FFB300','#FF8F00','#FFF8E1'] },
  { id:'love',    iconName:'love',     get name() { return tConfigCatalog('moodLoveName') }, en:'Love', prompt:'pink theme, warm tones', get desc() { return tConfigCatalog('moodLoveDesc') }, colors:['#F8BBD0','#F06292','#EC407A','#AD1457','#FFF0F5'] },
  { id:'calm',    iconName:'leaf',     get name() { return tConfigCatalog('moodCalmName') }, en:'Calm', prompt:'green theme, soft tones', get desc() { return tConfigCatalog('moodCalmDesc') }, colors:['#C8E6C9','#81C784','#4CAF50','#2E7D32','#F1F8E9'] },
  { id:'sad',     iconName:'rain',     get name() { return tConfigCatalog('moodSadName') }, en:'Sad', prompt:'blue theme, cool tones', get desc() { return tConfigCatalog('moodSadDesc') }, colors:['#BBDEFB','#64B5F6','#1E88E5','#0D47A1','#E3F2FD'] },
  { id:'tension', iconName:'moonlight', get name() { return tConfigCatalog('moodMysteryName') }, en:'Mystery', prompt:'purple theme, blue tones', get desc() { return tConfigCatalog('moodMysteryDesc') }, colors:['#E1BEE7','#BA68C8','#8E24AA','#4A148C','#F3E5F5'] },
  { id:'warmth',  iconName:'lantern',  get name() { return tConfigCatalog('moodWarmthName') }, en:'Warmth', prompt:'orange theme, warm tones', get desc() { return tConfigCatalog('moodWarmthDesc') }, colors:['#FFE0B2','#FFB74D','#F57C00','#E65100','#FFF3E0'] },
]

interface SceneThemeDef { id: string; label: string; iconName: ArchiveIconName; cat: string[] }

export const SCENE_THEMES: SceneThemeDef[] = [
  { id:'all', get label() { return tConfigCatalog('themeAll') }, iconName:'spark', cat:[] },
  { id:'romance', get label() { return tConfigCatalog('themeRomance') }, iconName:'love', cat:['恋爱'] }, // i18n-ignore: canonical scene category key
  { id:'daily', get label() { return tConfigCatalog('themeDaily') }, iconName:'coffee', cat:['日常'] }, // i18n-ignore: canonical scene category key
  { id:'intimate', get label() { return tConfigCatalog('themeIntimate') }, iconName:'moonlight', cat:['亲密','R15'] }, // i18n-ignore: canonical scene category key
  { id:'school', get label() { return tConfigCatalog('themeSchool') }, iconName:'cap', cat:['校园'] }, // i18n-ignore: canonical scene category key
  { id:'travel', get label() { return tConfigCatalog('themeTravel') }, iconName:'plane', cat:['旅行'] }, // i18n-ignore: canonical scene category key
  { id:'festival', get label() { return tConfigCatalog('themeFestival') }, iconName:'flower', cat:['祭典・节日'] }, // i18n-ignore: canonical scene category key
  { id:'story', get label() { return tConfigCatalog('themeStory') }, iconName:'play', cat:['战斗','Active Sync'] }, // i18n-ignore: canonical scene category key
  { id:'艺术海报', get label() { return tConfigCatalog('themePoster') }, iconName:'spark', cat:['艺术海报'] }, // i18n-ignore: canonical scene category key
  { id:'fanwork', get label() { return tConfigCatalog('themeFanwork') }, iconName:'spark', cat:['同人'] }, // i18n-ignore: canonical scene category key
]
