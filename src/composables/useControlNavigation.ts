import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch, type Ref } from 'vue'
import { useRoute } from 'vue-router'
import { useMediaQuery } from '@vueuse/core'
import type { ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import { settingsRepository } from '@/storage/settingsRepository'
import { LOCAL_SETUP_DRAFT_SETTING } from '@/storage/inferenceSetupRecovery'

export function useLocalSetupPanelLoading() {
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

export const controlSections: Array<{ id: string; group: string; label: string; icon: ArchiveIconName; description?: string }> = [
  { id: 'control-overview', group: '开始使用', label: '总览与入门', icon: 'eye' },
  { id: 'control-setup', group: '开始使用', label: '绘图与模型', icon: 'download' },
  { id: 'control-voice', group: '开始使用', label: '语音与朗读', icon: 'sound' },
  { id: 'control-interrogate', group: '按需扩展', label: '图片反推', icon: 'search' },
  { id: 'control-library', group: '开始使用', label: '资源与素材', icon: 'image' },
  { id: 'control-personalization', group: '偏好与管理', label: '外观与桌面', icon: 'palette' },
  { id: 'control-services', group: '偏好与管理', label: '服务与连接', icon: 'gear' },
  { id: 'control-share', group: '偏好与管理', label: '分享与访问', icon: 'upload' },
  { id: 'control-logs', group: '偏好与管理', label: '日志与排查', icon: 'book' },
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
export function useControlNavigation(imageProvider: Ref<'native' | 'remote' | 'comfy' | null | undefined>) {
  const route = useRoute()
  const activeSection = computed(() => {
    const id = route.hash.slice(1) || (typeof route.query.section === 'string' ? route.query.section : '')
    if (controlSections.some(section => section.id === id)) return id
    if (aliases[id]) return aliases[id]
    if (route.query.model || route.query.resource) return 'control-setup'
    if (route.query.engine === 'native') return 'control-setup'
    if (route.query.engine) return ['sd', 'video'].includes(String(route.query.engine)) || imageProvider.value === 'comfy' ? 'control-services' : 'control-setup'
    return 'control-overview'
  })
  const visited = reactive(new Set<string>([activeSection.value]))
  const currentSection = computed(() => controlSections.find(section => section.id === activeSection.value)!)
  const groups = [...new Set(controlSections.map(section => section.group))].map(label => ({
    label, sections: controlSections.filter(section => section.group === label),
  }))
  let navigation = 0
  async function reveal(focus: boolean) {
    const ticket = ++navigation
    visited.add(activeSection.value)
    await nextTick()
    if (ticket !== navigation) return
    // Nested setup panels resolve their own async resource links when ready.
    const hash = route.hash.slice(1)
    const target = controlSections.some(section => section.id === hash) ? null : document.getElementById(hash)
    if (target instanceof HTMLDetailsElement) target.open = true
    const visibleTarget = target?.getClientRects().length ? target : document.getElementById('control-section-intro')
    visibleTarget?.scrollIntoView({ block: 'start', behavior: 'instant' })
    if (focus) document.getElementById('control-section-heading')?.focus({ preventScroll: true })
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
