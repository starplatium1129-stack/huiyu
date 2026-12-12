import { saveSettingValue } from '@/storage/settingWrites'
import { profileLocalStorage } from '@/platform/web/profileStorage'
import { DIRECTOR_LAYOUT_KEY } from '@/utils/storageKeys'

const INTERROGATE_ASSIST_KEY = 'aics_interrogate_assist_v1'
const DIRECTOR_MODE_KEY = 'aics_pb_director_mode'

export const directorPreferences = {
  mode: () => profileLocalStorage.getItem(DIRECTOR_MODE_KEY),
  saveMode: (mode: string) => profileLocalStorage.setItem(DIRECTOR_MODE_KEY, mode),
  layout: () => profileLocalStorage.getItem(DIRECTOR_LAYOUT_KEY),
  saveLayout: (value: object) => saveSettingValue(DIRECTOR_LAYOUT_KEY, JSON.stringify(value)),
  assist: () => localStorage.getItem(INTERROGATE_ASSIST_KEY) === '1',
  saveAssist: (enabled: boolean) => localStorage.setItem(INTERROGATE_ASSIST_KEY, enabled ? '1' : '0'),
}
