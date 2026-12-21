import { CHARACTERS } from '@/config/characters'
import { homeCampText as t } from '@/i18n/homeCamp'
import neneNightThumb from '../../../assets/chibi/nene-night.webp'
import neneNightFull from '../../../assets/chibi/nene-night-full.webp'
import natsumeCoffeeThumb from '../../../assets/chibi/natsume-coffee.webp'
import natsumeCoffeeFull from '../../../assets/chibi/natsume-coffee-full.webp'

export interface ChibiPolaroidEntry {
  id: 'nene' | 'natsume'
  readonly name: string
  readonly subtitle: string
  stamp: string
  readonly noteCode: string
  tilt: string
  thumb: string
  full: string
  readonly alt: string
  readonly caption: string
  readonly dialogue: string
  jpQuote?: string
}

export const CHIBI_POLAROID_ENTRIES: readonly ChibiPolaroidEntry[] = [
  {
    id: 'nene',
    get name() { return t('neneFull') },
    get subtitle() { return t('polaroidNeneSubtitle') },
    stamp: 'NENE',
    get noteCode() { return t('polaroidNeneNoteCode') },
    tilt: '-2deg',
    thumb: neneNightThumb,
    full: neneNightFull,
    get alt() { return t('polaroidNeneAlt') },
    get caption() { return t('polaroidNeneCaption') },
    get dialogue() { return t('polaroidNeneDialogue') },
    jpQuote: CHARACTERS.nene?.officialQuote,
  },
  {
    id: 'natsume',
    get name() { return t('natsumeFull') },
    get subtitle() { return t('polaroidNatsumeSubtitle') },
    stamp: 'NATSUME',
    get noteCode() { return t('polaroidNatsumeNoteCode') },
    tilt: '2deg',
    thumb: natsumeCoffeeThumb,
    full: natsumeCoffeeFull,
    get alt() { return t('polaroidNatsumeAlt') },
    get caption() { return t('polaroidNatsumeCaption') },
    get dialogue() { return t('polaroidNatsumeDialogue') },
    jpQuote: CHARACTERS.natsume?.officialQuote,
  },
]
