import { createApp } from 'vue'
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
const stopFeedback = installActionPressFeedback()
import.meta.hot?.dispose(stopFeedback)
void import('./views/ResourceAssistantView.vue').then(({ default: view }) => createApp(view).mount('#app')).catch(() => {
  const retry = document.createElement('button')
  retry.type = 'button'
  retry.className = 'btn btn-primary'
  retry.textContent = '重新打开资源安装助手'
  retry.addEventListener('click', () => location.reload())
  document.getElementById('app')?.replaceChildren(retry)
})
