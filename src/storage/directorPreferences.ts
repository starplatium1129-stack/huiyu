import { saveSettingValue } from '@/storage/settingWrites'
import { profileLocalStorage } from '@/platform/web/profileStorage'
import { profileSelection } from './profileSelection'
import { DIRECTOR_LAYOUT_KEY, INTERROGATE_ASSIST_KEY } from '@/utils/storageKeys'

const assist = profileSelection(INTERROGATE_ASSIST_KEY, raw => raw === '1')
const DIRECTOR_MODE_KEY = 'aics_pb_director_mode'

export const directorPreferences = {
  mode: () => profileLocalStorage.getItem(DIRECTOR_MODE_KEY),
  saveMode: (mode: string) => profileLocalStorage.setItem(DIRECTOR_MODE_KEY, mode),
  layout: () => profileLocalStorage.getItem(DIRECTOR_LAYOUT_KEY),
  saveLayout: (value: object) => saveSettingValue(DIRECTOR_LAYOUT_KEY, JSON.stringify(value)),
  assist: assist.value,
  saveAssist: (enabled: boolean) => assist.select(enabled ? '1' : '0'),
}
