import type { ArchiveIconName } from '../components/visual/icons/types.ts'
import { tConfigCatalog } from '../i18n/configCatalog.ts'

export interface ArtistComboPreset {
  id: string
  label: string
  icon?: ArchiveIconName
  artistIds: readonly string[]
  tagline: string
  mood: string
}

export const ARTIST_COMBO_PRESETS: readonly ArtistComboPreset[] = Object.freeze([
  { id: 'cinematic_pure', get label() { return tConfigCatalog('comboCinematicPureLabel') }, icon: 'wideshot', artistIds: ['yoneyama_mai:1.15', 'kantoku:0.7'], get tagline() { return tConfigCatalog('comboCinematicPureTagline') }, get mood() { return tConfigCatalog('comboCinematicPureMood') } },
  { id: 'pure_galgame', get label() { return tConfigCatalog('comboPureGalgameLabel') }, icon: 'flower', artistIds: ['hiten_(hitenkei):1.0', 'tiv:0.75', 'azuuru:0.6'], tagline: 'Hiten × Tiv × Azure', get mood() { return tConfigCatalog('comboPureGalgameMood') } },
  { id: 'witch_journey', get label() { return tConfigCatalog('comboWitchJourneyLabel') }, icon: 'wand', artistIds: ['rella:1.1', 'azuuru:0.8'], tagline: 'Rella × Azure', get mood() { return tConfigCatalog('comboWitchJourneyMood') } },
  { id: 'jelly_skin', get label() { return tConfigCatalog('comboJellySkinLabel') }, icon: 'spark', artistIds: ['momoco_haru:1.1', 'anmi:0.7'], tagline: 'ももこ × Anmi', get mood() { return tConfigCatalog('comboJellySkinMood') } },
  { id: 'silk_luster', get label() { return tConfigCatalog('comboSilkLusterLabel') }, icon: 'spark', artistIds: ['misaka_12003-gou:1.1', 'hiten_(hitenkei):0.7'], get tagline() { return tConfigCatalog('comboSilkLusterTagline') }, get mood() { return tConfigCatalog('comboSilkLusterMood') } },
  { id: 'starry_dream', get label() { return tConfigCatalog('comboStarryDreamLabel') }, icon: 'moonlight', artistIds: ['rella:1.1', 'anmi:0.7'], tagline: 'Rella × Anmi', get mood() { return tConfigCatalog('comboStarryDreamMood') } },
  { id: 'noble_lady', get label() { return tConfigCatalog('comboNobleLadyLabel') }, icon: 'detail', artistIds: ['ask_(askzy):1.1', 'kantoku:0.7'], get tagline() { return tConfigCatalog('comboNobleLadyTagline') }, get mood() { return tConfigCatalog('comboNobleLadyMood') } },
  { id: 'pure_cel', get label() { return tConfigCatalog('comboPureCelLabel') }, icon: 'goldenhour', artistIds: ['kantoku:1.1', 'ponkan8:0.75'], get tagline() { return tConfigCatalog('comboPureCelTagline') }, get mood() { return tConfigCatalog('comboPureCelMood') } },
  { id: 'epic_fantasy', get label() { return tConfigCatalog('comboEpicFantasyLabel') }, icon: 'wideshot', artistIds: ['swav:1.05', 'yoneyama_mai:0.7', 'hidulume:0.6'], get tagline() { return tConfigCatalog('comboEpicFantasyTagline') }, get mood() { return tConfigCatalog('comboEpicFantasyMood') } },
  { id: 'abyssal_melancholy', get label() { return tConfigCatalog('comboAbyssalLabel') }, icon: 'moonlight', artistIds: ['alchemaniac:1.05', 'liduke:0.8'], tagline: 'Alchemaniac × Liduke', get mood() { return tConfigCatalog('comboAbyssalMood') } },
  { id: 'ornate_japanese', get label() { return tConfigCatalog('comboOrnateJpLabel') }, icon: 'palette', artistIds: ['fuzichoco:1.05', 'nardack:0.75'], get tagline() { return tConfigCatalog('comboOrnateJpTagline') }, get mood() { return tConfigCatalog('comboOrnateJpMood') } },
  { id: 'trend_cyber', get label() { return tConfigCatalog('comboTrendCyberLabel') }, icon: 'lightning', artistIds: ['lam_(ramdayo):1.15', 'mika_pikazo:0.75'], tagline: 'LAM × Mika Pikazo', get mood() { return tConfigCatalog('comboTrendCyberMood') } },
  { id: 'dark_epic', get label() { return tConfigCatalog('comboDarkEpicLabel') }, icon: 'flame', artistIds: ['so-bin:1.1', 'lack:0.8'], tagline: 'so-bin × lack', get mood() { return tConfigCatalog('comboDarkEpicMood') } },
])
