import { createApp, watchEffect } from 'vue'
import '../assets/css/tailwind.css'
import '../assets/css/design-system.css'
import '../assets/css/native-controls.css'
import '../assets/css/studio-fields.css'
import '../assets/css/light-theme.css'
import '../assets/css/director/workspace.css'
import '../assets/css/director/atelier.css'
import './guestStudio.css'
import { initGuestTheme } from './guestTheme'
import GuestStudio from './GuestStudio.vue'
import { tGuestStudio } from '../i18n/guestStudio'
import { isUiLocale } from '../i18n/locales'
import { applyUiLocale, preloadLocaleBook, uiLocale } from '../i18n/runtime'

function resolveGuestLocale(): unknown {
  try {
    const query = new URLSearchParams(location.search).get('lang')
    if (isUiLocale(query)) return query
  } catch { /* ignore */ }
  try {
    const saved = JSON.parse(localStorage.getItem('atelier-desktop-appearance-v1') || 'null')?.uiLocale
    if (isUiLocale(saved)) return saved
  } catch { /* ignore */ }
  const nav = typeof navigator !== 'undefined' ? navigator.language.toLowerCase() : ''
  if (nav.startsWith('ja')) return 'ja'
  if (nav.startsWith('en')) return 'en'
  return undefined
}

initGuestTheme()
applyUiLocale(resolveGuestLocale())
void (async () => {
  if (uiLocale.value !== 'zh-CN') {
    await Promise.race([
      preloadLocaleBook(tGuestStudio),
      new Promise<void>(resolve => setTimeout(resolve, 1500)),
    ])
  }
  watchEffect(() => { document.title = tGuestStudio('footerTitle') })
  createApp(GuestStudio).mount('#guest-app')
})()
