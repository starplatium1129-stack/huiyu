import { popularScenesText as t, type PopularScenesMessageKey } from '@/i18n/popularScenes'
import { inferBlueprintDecisions } from '@/utils/popularScenePresentation'
import type { SceneBlueprint } from '@/types/scene'

const shotKeys: Readonly<Record<string, PopularScenesMessageKey>> = {
  close: 'shotClose',
  medium: 'shotMedium',
  wide: 'shotWide',
  pov: 'shotPov',
  high: 'shotHigh',
  low: 'shotLow',
  side: 'shotSide',
  turn: 'shotTurn',
  over: 'shotOver',
  detail: 'shotDetail',
}
const lightKeys: Readonly<Record<string, PopularScenesMessageKey>> = {
  golden: 'lightGolden',
  window: 'lightWindow',
  back: 'lightBack',
  moon: 'lightMoon',
  lantern: 'lightLantern',
  overcast: 'lightOvercast',
}
const moodKeys: Readonly<Record<string, PopularScenesMessageKey>> = {
  warmth: 'moodWarmth',
  calm: 'moodCalm',
  tension: 'moodTension',
  sad: 'moodSad',
  joy: 'moodJoy',
}
const timeKeys: Readonly<Record<string, PopularScenesMessageKey>> = {
  morning: 'timeMorning',
  afternoon: 'timeAfternoon',
  sunset: 'timeSunset',
  evening: 'timeEvening',
  night: 'timeNight',
  late_night: 'timeLateNight',
  day: 'timeDay',
  noon: 'timeNoon',
}
function display(value: string | null, keys: Readonly<Record<string, PopularScenesMessageKey>>, empty = t('auto')) {
  if (!value) return empty
  return Object.hasOwn(keys, value) ? t(keys[value]) : value
}
export const shotLabel = (blueprint: SceneBlueprint) => display(inferBlueprintDecisions(blueprint).shot, shotKeys)
export const lightLabel = (blueprint: SceneBlueprint) => display(inferBlueprintDecisions(blueprint).lighting, lightKeys)
export const moodLabel = (blueprint: SceneBlueprint) => display(inferBlueprintDecisions(blueprint).colorMood, moodKeys)
export const timeLabel = (value: string) => display(value, timeKeys, '')
