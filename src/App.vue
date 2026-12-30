<template>
  <TooltipProvider :delay-duration="400">
    <DesktopTitleBar v-if="atelierWindow && !isCompanion" />
    <RuntimeConnectionNotice />
    <RouteRecoveryBanner />
    <DesktopUpdateBanner v-if="atelierWindow" />
    <div class="route-stage tw:relative tw:grid tw:[align-items:start] tw:min-w-0">
      <StudioPageSkeleton v-if="atelierWindow && !route.matched.length && !routeRecovery" class="startup-route-skeleton" variant="home" :label="t('openingStudio')" />
      <RouterView v-slot="{ Component }">
        <Transition appear :css="false" @before-enter="layoutMotion.onBeforeEnter" @enter="layoutMotion.onEnter" @leave="layoutMotion.onLeave" @enter-cancelled="layoutMotion.onEnterCancelled" @leave-cancelled="layoutMotion.onLeaveCancelled">
          <KeepAlive :include="['AppLayout', 'ControlView']"><component :is="Component" v-if="!startupProfilePending || route.matched[0]?.path === '/'" :key="route.matched[0]?.path" :data-route-path="route.fullPath" /></KeepAlive>
        </Transition>
      </RouterView>
    </div>
    <AppInteractionLayer v-if="!isCompanion" />
    <AppToast v-if="!isCompanion" :placement="route.path === '/prompt-builder' ? 'bottom-left' : 'bottom-right'" />
    <ConfirmDialog v-if="confirmation.visible" />
    <MediaPacksOnboardingModal v-if="!isCompanion && mediaOnboardingMounted" />
    <ReleaseNotesModal
      v-if="!isCompanion && releaseNotesMounted"
      v-model:open="releaseNotesOpen"
      :current-version="releaseNotesVersion"
      :previous-version="releaseNotesPrevious"
      :just-updated="releaseNotesJustUpdated"
    />
    <AppearanceHost />
    <LocaleTravelOverlay v-if="!isCompanion && localeTravelMounted" />
    <TaskCenter v-if="!isCompanion" />
    <GlobalSearch v-if="!isCompanion" />
  </TooltipProvider>
</template>

<script setup lang="ts">
import { shellText as t } from '@/i18n/shell'
import { characterArtApi, CHARACTER_ART_CHANNEL, CHARACTER_ART_SENDER } from '@/api/characterArtApi'
import { clearCharacterArtManifest } from '@/platform/characterArtState'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { hasPendingProfileWrites } from '@/platform/web/profileStorage'
import { settingWriteState } from '@/storage/settingWrites'
import { getDesktopCapabilities, onDesktopNavigate } from '@/platform/desktop/capabilities'
import { getDesktopWindowRole, onDesktopRuntime } from '@/platform/desktop/runtime'

import { computed, defineAsyncComponent, onErrorCaptured, onMounted, onUnmounted, ref, watch, onScopeDispose } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { TooltipProvider } from 'reka-ui'
import AppInteractionLayer from '@/components/AppInteractionLayer.vue'
import AppToast from '@/components/AppToast.vue'
import { resolveConfirm, useConfirmState } from '@/composables/useConfirm'
import { startupProfilePending } from '@/platform/startupProfile'
import AppearanceHost from '@/components/AppearanceHost.vue'
import { useLocaleTravel } from '@/composables/localeTravelState'
import GlobalSearch from '@/components/GlobalSearchHost.vue'
import DesktopTitleBar from '@/components/DesktopTitleBar.vue'
import RuntimeConnectionNotice from '@/components/RuntimeConnectionNotice.vue'
import RouteRecoveryBanner from '@/components/RouteRecoveryBanner.vue'
import StudioPageSkeleton from '@/components/ui/StudioPageSkeleton.vue'
import { useRouteTransition } from '@/composables/useRouteTransition'
import { routeRecovery } from '@/router/navigationRequests'
import { isLocalStudioHost, offHostEvent, onHostEvent } from '@/platform/desktop/hostApi'
import { useDesktopDiagnostics } from '@/composables/useDesktopDiagnostics'
import { scheduleBackgroundSteps } from '@/utils/taskScheduler'
import { onDesktopShellMenuAction } from '@/platform/desktop/shell'

function useCharacterArtRefresh() {
  let controller: AbortController | null = null
  let channel: BroadcastChannel | null = null
  let stopStartupRefresh: (() => void) | undefined
  async function refresh() {
    controller?.abort()
    if (!isLocalStudioHost()) { clearCharacterArtManifest(); return }
    const current = new AbortController(); controller = current
    try { await characterArtApi.get({ signal: current.signal }) }
    catch { /* Optional overrides leave the builtin catalog available while disconnected. */ }
  }
  // Invalidation must still be immediate when the user switches workspaces.
  function refreshNow() { stopStartupRefresh?.(); void refresh() }
  watch(runtimeResourceIdentity, () => { clearCharacterArtManifest(); refreshNow() })
  onMounted(() => {
    stopStartupRefresh = scheduleBackgroundSteps([refresh])
    if (isLocalStudioHost() && typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(CHARACTER_ART_CHANNEL)
        channel.onmessage = ({ data }) => {
          if (data?.identity === runtimeResourceIdentity() && data?.sender !== CHARACTER_ART_SENDER) refreshNow()
        }
      } catch { /* Builtin art remains available if this origin disallows channels. */ }
    }
  })
  onUnmounted(() => { stopStartupRefresh?.(); controller?.abort(); channel?.close() })
}

const IDLE_DELAY_MS = 5 * 60_000
const DIRTY_RECHECK_MS = 30_000

function useAtelierIdle(enabled: boolean) {
  const idle = ref(false)
  if (!enabled) return idle
  let hostVisible = true
  let hiddenSince = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let subscription: number | undefined
  function refresh() {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (hostVisible && !document.hidden) {
      hiddenSince = 0
      if (idle.value) {
        idle.value = false
        document.dispatchEvent(new Event('aics:resume-idle-gallery-media'))
      }
      return
    }
    if (idle.value) return
    const now = Date.now()
    hiddenSince ||= now
    const delay = IDLE_DELAY_MS - (now - hiddenSince)
    if (delay > 0) {
      timer = setTimeout(refresh, delay)
      return
    }
    if (hasPendingProfileWrites() || settingWriteState.value.pending) {
      timer = setTimeout(refresh, DIRTY_RECHECK_MS)
      return
    }
    idle.value = true
    document.dispatchEvent(new Event('aics:release-idle-gallery-media'))
  }
  onMounted(() => {
    document.addEventListener('visibilitychange', refresh)
    subscription = onHostEvent<unknown>('aics:atelier-visibility', visible => {
      if (typeof visible === 'boolean') { hostVisible = visible; refresh() }
    }, 'current-window')
    refresh()
  })
  onScopeDispose(() => {
    document.removeEventListener('visibilitychange', refresh)
    if (subscription !== undefined) offHostEvent(subscription)
    if (timer !== undefined) clearTimeout(timer)
  })
  return idle
}

const route = useRoute()
const desktop = Boolean(getDesktopCapabilities())
const desktopWindowRole = desktop ? getDesktopWindowRole() : undefined
const localStudioHost = isLocalStudioHost()
const mediaOnboardingMounted = ref(false)
const releaseNotesMounted = ref(false)
const releaseNotesOpen = ref(false)
const releaseNotesVersion = ref(typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0')
const releaseNotesPrevious = ref<string | null>(null)
const releaseNotesJustUpdated = ref(false)
const atelierWindow = desktopWindowRole === 'atelier'
const atelierIdle = useAtelierIdle(atelierWindow)
const diagnostics = atelierWindow ? useDesktopDiagnostics() : undefined
const confirmation = useConfirmState()
const ConfirmDialog = defineAsyncComponent(() => import('@/components/ConfirmDialog.vue').catch(error => {
  resolveConfirm(confirmation.value.requestId, false)
  throw error
}))
const DesktopUpdateBanner = defineAsyncComponent(() => import('@/components/DesktopUpdateBanner.vue'))
const MediaPacksOnboardingModal = defineAsyncComponent(() => import('@/components/MediaPacksOnboardingModal.vue'))
const ReleaseNotesModal = defineAsyncComponent(() => import('@/components/ReleaseNotesModal.vue'))
const LocaleTravelOverlay = defineAsyncComponent(() => import('@/components/LocaleTravelOverlay.vue'))
const TaskCenter = defineAsyncComponent(() => import('@/components/tasks/TaskCenter.vue'))
const { journey: localeJourney } = useLocaleTravel()
const localeTravelMounted = ref(false)
watch(localeJourney, current => { if (current) localeTravelMounted.value = true }, { immediate: true })
useCharacterArtRefresh()
const router = useRouter()
onErrorCaptured((error, instance, info) => {
  if (info !== 'async component loader' && info !== 'https://vuejs.org/error-reference/#runtime-13') return
  console.error('异步组件加载失败', error)
  // A cached page can finish a rejected import after another route is active.
  // Keep its failure from replacing recovery for the page the user now sees.
  for (let source = instance?.$ ?? null; source; source = source.parent) {
    if (source.isDeactivated) return false
  }
  if (routeRecovery.value?.kind !== 'route') routeRecovery.value = { kind: 'panel', target: route.fullPath }
  return false
})
const layoutMotion = useRouteTransition({ shell: true })
let detachDesktopNavigation: (() => void) | undefined
let stopMediaCheck: (() => void) | undefined
let stopReleaseCheck: (() => void) | undefined
let detachReleaseWait: (() => void) | undefined
let detachMediaBootstrap: (() => void) | undefined
let detachDiagnostics: (() => void) | undefined
const onOpenMediaOnboarding = () => {
  if (localStudioHost && !isCompanion.value) mediaOnboardingMounted.value = true
}
const showReleaseNotes = (detail?: { updated?: boolean; version?: string; previousVersion?: string | null }) => {
  if (isCompanion.value) return
  if (detail?.version) releaseNotesVersion.value = detail.version
  releaseNotesPrevious.value = detail?.previousVersion ?? null
  releaseNotesJustUpdated.value = Boolean(detail?.updated)
  releaseNotesMounted.value = true
  releaseNotesOpen.value = true
}
const onOpenReleaseNotes = (event: Event) => {
  const detail = (event as CustomEvent<{ updated?: boolean; version?: string; previousVersion?: string | null }>).detail
  showReleaseNotes(detail)
}
onMounted(() => {
  void import('@/assets/css/control-feedback.css')
  void import('@/assets/css/studio-scrollbars.css')
  void import('@/assets/css/studio-fields.css')
  void import('@/assets/css/interaction-motion.css')
  if (getDesktopCapabilities()) detachDesktopNavigation = onDesktopNavigate(path => { void router.push(path) })
  if (diagnostics) detachDiagnostics = onDesktopShellMenuAction('export-diagnostics', () => { void diagnostics.exportDiagnostics() })
  if (!isCompanion.value) {
    window.addEventListener('huiyu:release-notes', onOpenReleaseNotes)
    stopReleaseCheck = scheduleBackgroundSteps([async signal => {
      try {
        const mod = await import('@/composables/useReleaseNotes')
        if (signal.aborted || isCompanion.value) return
        const result = await mod.checkPostUpdateReleaseNotes()
        if (signal.aborted || isCompanion.value) return
        releaseNotesVersion.value = result.currentVersion
        if (!result.shouldShow) return
        const present = () => {
          if (signal.aborted || isCompanion.value) return
          if (document.querySelector('dialog[open]')) return
          detachReleaseWait?.(); detachReleaseWait = undefined
          showReleaseNotes({ updated: true, version: result.currentVersion, previousVersion: result.previousVersion })
        }
        if (!document.querySelector('dialog[open]')) {
          present()
        } else {
          const onAnyDialogClose = () => { queueMicrotask(present) }
          document.addEventListener('close', onAnyDialogClose, true)
          detachReleaseWait = () => document.removeEventListener('close', onAnyDialogClose, true)
        }
      } finally { if (!signal.aborted) stopReleaseCheck = undefined }
    }])
  }
  if (localStudioHost && !isCompanion.value) {
    window.addEventListener('huiyu:media-packs-onboarding', onOpenMediaOnboarding)
    let scheduledOwner: string | undefined
    const cancelCheck = () => { stopMediaCheck?.(); stopMediaCheck = undefined; scheduledOwner = undefined }
    const check = () => {
      const owner = runtimeResourceIdentity()
      // Ready notifications can repeat while the gateway is publishing state.
      // Do not continually restart the same owner's pending idle window.
      if (stopMediaCheck && owner === scheduledOwner) return
      cancelCheck(); scheduledOwner = owner
      stopMediaCheck = scheduleBackgroundSteps([async signal => {
        try {
          const mod = await import('@/composables/useMediaPacks')
          if (signal.aborted || isCompanion.value) return
          await mod.checkMediaPacksOnboarding()
          if (!signal.aborted && mod.onboardingVisibleState.value) onOpenMediaOnboarding()
        } finally { if (!signal.aborted) stopMediaCheck = undefined }
      }])
    }
    if (desktop) {
      detachMediaBootstrap = onDesktopRuntime(state => {
        if (state.connection === 'ready') check()
        else cancelCheck()
      })
    } else check()
  }
})
onUnmounted(() => {
  detachDesktopNavigation?.()
  detachMediaBootstrap?.()
  stopMediaCheck?.()
  stopReleaseCheck?.()
  detachReleaseWait?.()
  detachDiagnostics?.()
  window.removeEventListener('huiyu:media-packs-onboarding', onOpenMediaOnboarding)
  window.removeEventListener('huiyu:release-notes', onOpenReleaseNotes)
})
const isCompanion = computed(() => desktopWindowRole === 'companion' || desktopWindowRole === 'companion-chat'
  || ['/companion', '/companion-chat', '/companion.html'].includes(route.path.replace(/\/+$/, '')))

let stopThumbnailWarmup: (() => void) | undefined

watch([() => route.path, atelierIdle], async ([path, idle], _, onCleanup) => {
  let cancelled = false
  onCleanup(() => {
    cancelled = true
    stopThumbnailWarmup?.()
    stopThumbnailWarmup = undefined
  })
  if (path !== '/gallery' || idle) return
  const { startGalleryThumbnailWarmup } = await import('@/utils/galleryThumbnailWarmup')
  if (!cancelled) stopThumbnailWarmup = startGalleryThumbnailWarmup()
}, { immediate: true })

// 恢复 Chromium 页面缓存后，按地址栏重新同步 Vue Router。
function onPageShow(event: PageTransitionEvent) {
  if (!event.persisted) return
  const address = import.meta.env.MODE === 'desktop' ? window.location.hash.slice(1) || '/'
    : window.location.pathname + window.location.search + window.location.hash
  if (router.currentRoute.value.fullPath !== address) {
    void router.replace(address)
  }
}
onMounted(() => window.addEventListener('pageshow', onPageShow))
onUnmounted(() => window.removeEventListener('pageshow', onPageShow))
</script>

<style>
.startup-route-status { margin:var(--s-6) var(--workspace-gutter); color:var(--text-secondary); }
.route-stage {
  overflow-x: clip;
}
.route-stage > * {
  grid-area: 1 / 1;
  min-width: 0;
}
.route-stage > [data-route-leaving='true'] {
  position: absolute;
  inset: 0 0 auto 0;
  width: 100%;
  pointer-events: none;
}
.route-stage > [data-route-entering='true'] {
  position: relative;
  z-index: var(--z-base);
}
</style>
