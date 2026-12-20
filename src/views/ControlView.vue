<template>
  <div class="control-page">
    <a class="skip-link" href="#control-main" @click.prevent="focusMain">{{ shellText('skipMain') }}</a>
    <header class="control-compact-nav">
      <RouterLink to="/" :aria-label="t('backToHuiyu')"><BrandLogo class="nav-logo" /></RouterLink>
      <StudioSelect :model-value="activeSection" :label="t('sectionPicker')" :groups="compactOptions" @update:model-value="selectSection" @trigger-hidden="focusNavigation" />
      <div class="control-utility-row"><TaskCenterButton /><AppThemeToggle /><AppSoundToggle /></div>
    </header>
    <div class="control-layout">
      <aside class="control-rail" :aria-label="t('navigation')">
        <RouterLink to="/" class="control-rail-brand"><BrandLogo class="nav-logo" /><span>{{ shellText('control') }}</span></RouterLink>
        <nav class="control-rail-nav" :aria-label="t('settingsSections')">
          <AnimatedSelection target=".control-rail-link[aria-current='page']" />
          <div v-for="group in groups" :key="group.key" class="control-nav-group">
            <p class="control-nav-label">{{ t(group.key) }}</p>
            <RouterLink v-for="item in group.sections" :key="item.id" class="control-rail-link"
              :to="{ path: '/control', hash: '#' + item.id }" :aria-current="activeSection === item.id ? 'page' : undefined"
              @pointerenter="prewarmSection(item.id)" @focus="prewarmSection(item.id)">
              <ArchiveIcon :name="item.icon" /><span>{{ t(item.labelKey) }}</span><span v-if="activeSection === item.id" class="control-nav-dot" aria-hidden="true" />
            </RouterLink>
          </div>
        </nav>
        <div class="control-rail-foot">
          <RouterLink class="control-home-link nav-local-home" to="/"><ArchiveIcon name="chevron-down" class="control-back-icon" />{{ t('backToStudio') }}</RouterLink>
          <div class="control-utility-row"><TaskCenterButton /><AppThemeToggle /><AppSoundToggle /></div>
        </div>
      </aside>
      <div class="control-content">
        <main id="control-main" class="control-shell" tabindex="-1">
          <ControlIntro :title="t(currentSection.labelKey)" :description="currentSection.descriptionKey ? t(currentSection.descriptionKey) : undefined" :group="t(currentSection.groupKey)" :icon="currentSection.icon">
            <template #actions><RouterLink class="btn btn-ghost btn-sm" to="/guide"><ArchiveIcon name="book" />{{ shellText('guide') }}</RouterLink></template>
          </ControlIntro>
          <div v-if="statusError" class="control-alert" role="alert">
            <ArchiveIcon name="warning" /><span>{{ statusError }}</span>
            <button class="btn btn-ghost btn-sm" type="button" :disabled="!canRecheckStatus" @click="recheckStatus">{{ t(serviceChecking ? 'checkingEllipsis' : 'reconnect') }}</button>
          </div>
          <ControlOperation :active-section="activeSection" />
          <!-- Retain opened panels so switching never discards downloads, recovery or unsaved drafts. -->
          <div v-for="item in controlSections" :key="item.id" v-show="activeSection === item.id"
            class="control-section" :data-control-section="item.id" v-content-motion:[sectionMotionDir]="activeSection === item.id" :data-route-arrive="activeSection === item.id ? '' : undefined">
            <template v-if="visited.has(item.id) || item.id === 'control-setup' && localSetupRequested">
              <ControlWelcome v-if="item.id === 'control-overview'" />
              <AsyncPanel v-else-if="item.id === 'control-setup'" :loader="loadSetup" cache-key="control:setup" skeleton="form" :label="t(item.labelKey)" v-slot="{ component }"><component :is="component" :active="$route.name === 'control' && activeSection === item.id" :recover-local="localSetupRequested" @vue:mounted="panelReady(item.id)" /></AsyncPanel>
              <AsyncPanel v-else-if="item.id === 'control-voice'" :loader="loadVoice" skeleton="form" :label="t(item.labelKey)" v-slot="{ component }"><component :is="component" @vue:mounted="panelReady(item.id)" /></AsyncPanel>
              <AsyncPanel v-else-if="item.id === 'control-interrogate'" :loader="loadInterrogateSetup" skeleton="form" :label="t(item.labelKey)" v-slot="{ component }"><component :is="component" /></AsyncPanel>
              <AsyncPanel v-else-if="item.id === 'control-library'" :loader="loadLibrary" skeleton="cards" :label="t(item.labelKey)" v-slot="{ component }"><component :is="component" :active="activeSection === item.id" @vue:mounted="panelReady(item.id)" /></AsyncPanel>
              <div v-else-if="item.id === 'control-personalization'" class="control-panel-stack">
                <section class="panel-card"><h2 class="panel-heading">{{ t('appearanceInteraction') }}</h2><UiLanguageSelector show-save-status /><AppearanceLaunchers /></section>
                <DesktopPreferences />
              </div>
              <AsyncPanel v-else-if="item.id === 'control-services'" :loader="loadServices" skeleton="form" :label="t(item.labelKey)" v-slot="{ component }"><component :is="component" :active="activeSection === item.id" @vue:mounted="panelReady(item.id)" /></AsyncPanel>
              <AsyncPanel v-else-if="item.id === 'control-share'" :loader="loadShare" skeleton="form" :label="t(item.labelKey)" v-slot="{ component }"><component :is="component" @vue:mounted="panelReady(item.id)" /></AsyncPanel>
              <AsyncPanel v-else-if="item.id === 'control-storage'" :loader="loadStorage" skeleton="cards" :label="t(item.labelKey)" v-slot="{ component }"><component :is="component" :active="activeSection === item.id" @vue:mounted="panelReady(item.id)" /></AsyncPanel>
              <AsyncPanel v-else-if="item.id === 'control-logs'" :loader="loadLogs" skeleton="list" :label="t(item.labelKey)" v-slot="{ component }"><component :is="component" :active="activeSection === item.id" @vue:mounted="panelReady(item.id)" /></AsyncPanel>
            </template>
          </div>
        </main>
      </div>
    </div>
  </div>
</template>
<script setup lang="ts">
import { controlText as t } from '@/i18n/control'
import UiLanguageSelector from '@/components/UiLanguageSelector.vue'
import { shellText } from '@/i18n/shell'
import { useMediaQuery } from '@vueuse/core'
import type { ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import { settingsRepository } from '@/storage/settingsRepository'
import { LOCAL_SETUP_DRAFT_SETTING } from '@/storage/inferenceSetupRecovery'
import '@/assets/css/fluid-workspaces.css'
import { onActivated, onDeactivated, onMounted, onUnmounted, ref, watch, computed, nextTick, reactive } from 'vue'
import { prefetchAsyncPanel, scheduleIdlePrewarm, type AsyncPanelLoader } from '@/utils/asyncPanelCache'
import { useRouter, useRoute } from 'vue-router'
import AppearanceLaunchers from '@/components/AppearanceLaunchers.vue'
import BrandLogo from '@/components/BrandLogo.vue'
import TaskCenterButton from '@/components/tasks/TaskCenterButton.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AppSoundToggle from '@/components/AppSoundToggle.vue'
import AppThemeToggle from '@/components/AppThemeToggle.vue'
import DesktopPreferences from '@/components/DesktopPreferences.vue'
import ControlIntro from '@/components/ControlIntro.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import ControlWelcome from '@/components/control/ControlWelcome.vue'
import ControlOperation from '@/components/control/ControlOperation.vue'
import { provideControlContext } from '@/composables/control/useControlContext'
import { useNavigationFeedback } from '@/composables/useNavigationFeedback'

function useLocalSetupPanelLoading() {
  const hasOperation = () => !!settingsRepository.get(LOCAL_SETUP_DRAFT_SETTING)?.operation
  const localSetupRequested = ref(hasOperation())
  function checkRecovery() {
    if (hasOperation()) localSetupRequested.value = true
  }
  function onStorage(event: StorageEvent) {
    if (event.key === null || event.key === LOCAL_SETUP_DRAFT_SETTING.key) checkRecovery()
  }
  onMounted(() => {
    window.addEventListener('huiyu:setup-operation', checkRecovery)
    window.addEventListener('huiyu:profile-sync-complete', checkRecovery)
    window.addEventListener('storage', onStorage)
    // Catch hydration or a late operation receipt between setup and mounting.
    checkRecovery()
  })
  onUnmounted(() => {
    window.removeEventListener('huiyu:setup-operation', checkRecovery)
    window.removeEventListener('huiyu:profile-sync-complete', checkRecovery)
    window.removeEventListener('storage', onStorage)
  })
  return { localSetupRequested }
}

type ControlKey = Parameters<typeof t>[0]
const controlSections: Array<{ id: string; groupKey: ControlKey; labelKey: ControlKey; icon: ArchiveIconName; descriptionKey?: ControlKey }> = [
  { id: 'control-overview', groupKey: 'gettingStarted', labelKey: 'overview', icon: 'eye' },
  { id: 'control-setup', groupKey: 'gettingStarted', labelKey: 'drawingModels', icon: 'download' },
  { id: 'control-voice', groupKey: 'gettingStarted', labelKey: 'voiceReading', icon: 'sound' },
  { id: 'control-interrogate', groupKey: 'extensions', labelKey: 'imageAnalysis', icon: 'search' },
  { id: 'control-library', groupKey: 'gettingStarted', labelKey: 'assets', icon: 'image' },
  { id: 'control-personalization', groupKey: 'preferences', labelKey: 'appearanceDesktop', icon: 'palette' },
  { id: 'control-services', groupKey: 'preferences', labelKey: 'services', icon: 'gear' },
  { id: 'control-share', groupKey: 'preferences', labelKey: 'share', icon: 'upload' },
  { id: 'control-storage', groupKey: 'preferences', labelKey: 'storage', icon: 'download' },
  { id: 'control-logs', groupKey: 'preferences', labelKey: 'logs', icon: 'book' },
]
const aliases: Record<string, string> = {
  'control-inference': 'control-setup', 'control-image-resources': 'control-setup', 'control-remote': 'control-setup',
  'control-comfy': 'control-setup', 'setup-chat-options': 'control-setup',
  'control-resources': 'control-services', 'control-service-status': 'control-services',
  'control-companion-channels': 'control-services',
  'control-connection-settings': 'control-services', 'control-service-webui': 'control-services',
  'control-service-comfy': 'control-services', 'control-service-llama': 'control-services',
  'control-service-voice': 'control-voice', 'control-service-ollama': 'control-services',
}
function useControlNavigation({ imageProvider, statusLoaded, statusError }: ReturnType<typeof provideControlContext>['status']) {
  const route = useRoute()
  const activeSection = computed(() => {
    const id = route.hash.slice(1) || (typeof route.query.section === 'string' ? route.query.section : '')
    if (controlSections.some(section => section.id === id)) return id
    if (aliases[id]) return aliases[id]
    if (route.query.resource === 'pixai') return 'control-interrogate'
    if (route.query.model || route.query.resource) return 'control-setup'
    if (route.query.engine === 'native') return 'control-setup'
    if (route.query.engine) {
      if (['sd', 'video'].includes(String(route.query.engine))) return 'control-services'
      // Anima and Krea links depend on the active provider. Do not mount and
      // probe a native installer just to replace it with the ComfyUI controls.
      if (!statusLoaded.value && !statusError.value) return 'control-resolving'
      return imageProvider.value === 'comfy' ? 'control-services' : 'control-setup'
    }
    return 'control-overview'
  })
  const visited = reactive(new Set<string>([activeSection.value]))
  const currentSection = computed<{ groupKey: ControlKey; labelKey: ControlKey; icon: ArchiveIconName; descriptionKey?: ControlKey }>(() => controlSections.find(section => section.id === activeSection.value)
    ?? { labelKey: 'drawingService', groupKey: 'gettingStarted', icon: 'gear', descriptionKey: 'checkingEngine' })
  const groups = [...new Set(controlSections.map(section => section.groupKey))].map(key => ({
    key, sections: controlSections.filter(section => section.groupKey === key),
  }))
  let navigation = 0
  async function reveal(focus: boolean) {
    const ticket = ++navigation
    visited.add(activeSection.value)
    await nextTick()
    if (ticket !== navigation) return
    // Nested setup panels resolve their own async resource links when ready.
    const hash = route.hash.slice(1)
    const isSectionRoot = !hash || controlSections.some(section => section.id === hash)
    const target = isSectionRoot ? null : document.getElementById(hash)
    if (target instanceof HTMLDetailsElement) target.open = true
    if (target) {
      const visibleTarget = target.getClientRects().length ? target : document.getElementById('control-section-intro')
      visibleTarget?.scrollIntoView({ block: 'start', behavior: 'instant' })
    } else if (window.scrollY > 2) {
      window.scrollTo({ top: 0, behavior: 'instant' })
    }
    const heading = document.getElementById('control-section-heading')
    // The service panel may load after the link is followed. Move the next
    // Tab to that row, but do not steal focus if the user has moved on.
    if (activeSection.value === 'control-services' && target?.matches('.service-row, #control-service-status, #control-resources')
      && target.getClientRects().length
      && (focus || document.activeElement === heading || document.activeElement === document.body)) {
      target.focus({ preventScroll: true })
    } else if (focus) heading?.focus({ preventScroll: true })
  }
  watch([() => route.fullPath, activeSection], () => { if (route.path === '/control') void reveal(true) })
  function panelReady(id: string) {
    // Legacy links can target an element inside a lazily loaded subsection.
    // Ordinary section loads keep the user's current scroll and focus.
    if (id === activeSection.value && route.hash && !controlSections.some(section => section.id === route.hash.slice(1))) void reveal(false)
  }
  const compact = useMediaQuery('(max-width: 1000px)')
  function focusNavigation() {
    document.querySelector<HTMLElement>(compact.value ? '.control-compact-nav [role="combobox"]' : '.control-rail-link[aria-current]')?.focus({ preventScroll: true })
  }
  watch(compact, async () => {
    const origin = document.activeElement
    if (!(origin instanceof HTMLElement) || !origin.closest('.control-rail, .control-compact-nav')) return
    await nextTick()
    if (origin.getClientRects().length || document.activeElement !== origin && document.activeElement !== document.body) return
    focusNavigation()
  })
  onMounted(() => { void reveal(false) })
  return { activeSection, currentSection, groups, visited, focusNavigation, panelReady }
}

const router = useRouter()
const { status } = provideControlContext()
const { statusError, serviceChecking, canRecheckStatus, recheckStatus } = status
const { activeSection, currentSection, groups, visited, focusNavigation, panelReady } = useControlNavigation(status)
const sectionMotionDir = ref<'up' | 'down'>('up')
watch(activeSection, (next, prev) => {
  const nextIndex = controlSections.findIndex(section => section.id === next)
  const prevIndex = controlSections.findIndex(section => section.id === prev)
  if (nextIndex >= 0 && prevIndex >= 0 && nextIndex !== prevIndex) {
    sectionMotionDir.value = nextIndex > prevIndex ? 'up' : 'down'
  }
}, { flush: 'sync' })
watch(() => activeSection.value === 'control-share', status.setShareVisible, { immediate: true })
const { localSetupRequested } = useLocalSetupPanelLoading()
const compactOptions = computed(() => groups.map(group => ({ label: t(group.key), options: group.sections.map(section => ({ value: section.id, label: t(section.labelKey) })) })))
const loadInterrogateSetup = () => import('@/components/InterrogateSetupPanel.vue')
const loadSetup = () => import('@/components/control/ControlSetupPanel.vue')
const loadVoice = () => import('@/components/control/ControlVoicePanel.vue')
const loadLibrary = () => import('@/components/ResourceLibraryPanel.vue')
const loadServices = () => import('@/components/control/ControlServicesPanel.vue')
const loadShare = () => import('@/components/control/ControlSharePanel.vue')
const loadStorage = () => import('@/components/control/ControlStoragePanel.vue')
const loadLogs = () => import('@/components/control/ControlLogsPanel.vue')
const sectionLoaders: Record<string, AsyncPanelLoader> = {
  'control-setup': loadSetup,
  'control-voice': loadVoice,
  'control-interrogate': loadInterrogateSetup,
  'control-library': loadLibrary,
  'control-services': loadServices,
  'control-share': loadShare,
  'control-storage': loadStorage,
  'control-logs': loadLogs,
}
function prewarmSection(id: string) {
  const loader = sectionLoaders[id]
  if (loader) prefetchAsyncPanel(loader, id === 'control-setup' ? 'control:setup' : undefined)
}
function selectSection(id: string | number) { void router.push({ path: '/control', hash: '#' + id }) }
function focusMain() { document.getElementById('control-main')?.focus({ preventScroll: true }) }
// Controls stay mounted to preserve drafts. Pause speculative imports as soon
// as another route is resolving, and resume the remainder on return or failure.
const { pendingPath } = useNavigationFeedback()
const pendingWarmups = new Set(['control-setup', 'control-voice', 'control-services', 'control-logs', 'control-library', 'control-share', 'control-interrogate'])
watch(
  () => router.currentRoute.value.name === 'control' && (!pendingPath.value || pendingPath.value === '/control'),
  (active, _, onCleanup) => {
    if (!active || !pendingWarmups.size) return
    onCleanup(scheduleIdlePrewarm([...pendingWarmups].map(id => () => {
      pendingWarmups.delete(id)
      prewarmSection(id)
    }), 120, 60))
  },
  { immediate: true },
)
onMounted(status.startPolling)
onActivated(() => status.setViewActive(true))
onDeactivated(() => status.setViewActive(false))
onUnmounted(status.stopPolling)
</script>
<style src="@/assets/css/control-view.css"></style>
