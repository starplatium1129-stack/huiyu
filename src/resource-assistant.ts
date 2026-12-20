import { createApp, watchEffect } from 'vue'
import { applyUiLocale } from './i18n/runtime'
import { resourceAssistantText } from './i18n/resourceAssistant'
import { isUiLocale } from './i18n/locales'
import { installActionPressFeedback } from './composables/usePressRipple'
import './assets/css/design-system.css'
import './assets/css/tailwind.css'
import './assets/css/light-theme.css'
import './assets/css/native-controls.css'
import './assets/css/studio-scrollbars.css'
import './utils/scrollbarVisibility'
import './assets/css/interaction-motion.css'

// This entry deliberately owns no workspace, model service or editor state.
// Its bundled assets and host IPC remain usable with the gateway stopped.
// Bundled/isolated WebViews cannot assume that localStorage belongs to the main
// window. The host supplies only an allow-listed presentation hint. A plain
// browser preview can read and observe its own origin's existing setting.
const nativeWindow = '__TAURI__' in window || '__TAURI_INTERNALS__' in window
const key = 'atelier-desktop-appearance-v1'
function syncLocale() {
  if (nativeWindow) {
    applyUiLocale((window as Window & { __HUIYU_RESOURCE_LOCALE__?: unknown }).__HUIYU_RESOURCE_LOCALE__)
    return
  }
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null')?.uiLocale
    applyUiLocale(isUiLocale(saved) ? saved : undefined)
  } catch { applyUiLocale(undefined) }
}
syncLocale()
const syncStorage = (event: StorageEvent) => { if (event.key === key || event.key === null) syncLocale() }
if (!nativeWindow) window.addEventListener('storage', syncStorage)
const stopTitle = watchEffect(() => { document.title = resourceAssistantText('windowTitle') })
const stopFeedback = installActionPressFeedback()
import.meta.hot?.dispose(() => { stopFeedback(); stopTitle(); window.removeEventListener('storage', syncStorage) })
void import('./views/ResourceAssistantView.vue').then(({ default: view }) => createApp(view).mount('#app')).catch(() => {
  const retry = document.createElement('button')
  retry.type = 'button'
  retry.className = 'btn btn-primary'
  const stopText = watchEffect(() => { retry.textContent = resourceAssistantText('reopen') })
  import.meta.hot?.dispose(stopText)
  retry.addEventListener('click', () => location.reload())
  document.getElementById('app')?.replaceChildren(retry)
})
