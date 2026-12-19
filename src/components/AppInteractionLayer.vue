<template>
  <div class="route-loader" :class="{ active: loading }" aria-hidden="true"><i></i></div>
  <span class="sr-only" role="status" :aria-label="t('pageStatus')" aria-live="polite" aria-atomic="true">{{ loading ? t('openingPage', { page: pendingTitle }) : '' }}</span>
</template>
<script setup lang="ts">
import { shellText as t } from '@/i18n/shell'
import { onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { hasUnifiedDocumentPolicy, needsDocumentReload } from '@/router/documentPolicy'
import { canPrewarmChunks, scheduleIdlePrewarm } from '@/utils/asyncPanelCache'
import { announceNavigationIntent, useNavigationFeedback } from '@/composables/useNavigationFeedback'
import { playInterfaceTone } from '@/composables/useInterfaceFeedback'

const warmedRouteLoaders = new WeakSet<() => Promise<unknown>>()
const IDLE_WARM_ROUTES = [
  '/prompt-builder',
  '/character',
  '/gallery',
  '/scene-explorer',
  '/showcase',
  '/control',
  '/video-studio',
  '/',
] as const

const router = useRouter()
const { loading, pendingTitle, pendingPath } = useNavigationFeedback()

/** Warm route JS/CSS and nested panels, never catalog or API data. */
function prefetchRouteChunk(path: string) {
  if (!canPrewarmChunks()) return
  const resolved = router.resolve(path)
  if (!resolved.matched.length || resolved.name === 'not-found' || resolved.path === router.currentRoute.value.path) return
  if (!hasUnifiedDocumentPolicy() && needsDocumentReload(router.currentRoute.value.path, resolved.path)) return
  for (const record of resolved.matched) {
    const component = record.components?.default
    if (typeof component !== 'function') continue
    const loader = component as () => Promise<unknown>
    if (warmedRouteLoaders.has(loader)) continue
    warmedRouteLoaders.add(loader)
    void Promise.resolve().then(loader).catch(() => { warmedRouteLoaders.delete(loader) })
  }
  void import('@/router/routeFeatures').then(m => m.prefetchRouteSubchunks(resolved.path)).catch(() => {})
}

function linkTarget(event: Event) {
  return event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null
}
function resolveLinkDestination(el: HTMLAnchorElement | null): string | null {
  if (!el || (el.target && el.target.toLowerCase() !== '_self') || el.hasAttribute('download')) return null
  const url = new URL(el.href, location.href)
  if (url.origin !== location.origin || url.href === location.href) return null
  return import.meta.env.MODE === 'desktop' ? url.hash.slice(1) || '/' : `${url.pathname}${url.search}${url.hash}`
}

function announceLink(event: Event): string | null {
  const destination = resolveLinkDestination(linkTarget(event))
  if (destination) announceNavigationIntent(destination)
  return destination
}
let hoverTimer: ReturnType<typeof setTimeout> | undefined
let stopIdleWarm = () => {}

function pointerHover(event: PointerEvent) {
  if (event.pointerType === 'touch') return
  const link = linkTarget(event)
  if (!link || (event.relatedTarget instanceof Node && link.contains(event.relatedTarget))) return
  if (hoverTimer !== undefined) clearTimeout(hoverTimer)
  hoverTimer = setTimeout(() => {
    hoverTimer = undefined
    // Ignore transient passes over a link or a menu that has already closed.
    if (!link.isConnected || !link.matches(':hover')) return
    const destination = resolveLinkDestination(link)
    if (destination) prefetchRouteChunk(destination)
  }, 30)
}
function focusPrefetch(event: FocusEvent) {
  const destination = resolveLinkDestination(linkTarget(event))
  if (destination) prefetchRouteChunk(destination)
}
// Show press feedback immediately and warm route JS chunks on hover/focus/pointerdown.
function pointerActivate(event: PointerEvent) {
  if (event.button !== 0 || !event.isPrimary || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return
  if (hoverTimer !== undefined) { clearTimeout(hoverTimer); hoverTimer = undefined }
  const destination = announceLink(event)
  if (destination) prefetchRouteChunk(destination)
}
function keyboardActivate(event: KeyboardEvent) {
  // Space scrolls a native link; modified Enter belongs to another browsing context.
  if (event.key !== 'Enter' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return
  const destination = announceLink(event)
  if (destination) prefetchRouteChunk(destination)
}
function click(event: MouseEvent) {
  const el = event.target instanceof Element ? event.target.closest('button,a[href],summary') : null
  if (!el || el.matches('[data-interface-sound-toggle],:disabled,[aria-disabled="true"]')) return
  playInterfaceTone(el.matches('.btn-danger,[data-tone="danger"]') ? 'warning' : el.matches('.btn-primary') ? 'confirm' : 'tap')
}
onMounted(() => {
  document.addEventListener('pointerover', pointerHover, { passive: true })
  document.addEventListener('focusin', focusPrefetch, { passive: true })
  document.addEventListener('pointerdown', pointerActivate, { passive: true })
  document.addEventListener('keydown', keyboardActivate)
  document.addEventListener('click', click)
  stopIdleWarm = scheduleIdlePrewarm(
    IDLE_WARM_ROUTES.map(path => () => prefetchRouteChunk(path)),
    1200,
    140,
    // Only speculative work waits. Hover, focus and activation still load their target immediately.
    () => !!pendingPath.value || !!document.querySelector('[data-route-entering], [data-route-leaving]'),
  )
})
onUnmounted(() => {
  if (hoverTimer !== undefined) clearTimeout(hoverTimer)
  stopIdleWarm()
  document.removeEventListener('pointerover', pointerHover)
  document.removeEventListener('focusin', focusPrefetch)
  document.removeEventListener('pointerdown', pointerActivate)
  document.removeEventListener('keydown', keyboardActivate)
  document.removeEventListener('click', click)
})
</script>
<style scoped>
@reference "../assets/css/tailwind.css";
.route-loader { @apply tw:fixed; z-index: var(--z-toast); inset: 0 0 auto; @apply tw:h-[2px] tw:pointer-events-none tw:overflow-hidden; opacity: 0; transition: opacity var(--motion-hover) ease; }
.route-loader.active { opacity: 1; }
.route-loader i { @apply tw:block tw:w-[35%] tw:h-full; background: var(--accent); transform: translateX(-110%); }
.route-loader.active i { animation: route-progress 1.2s ease-in-out infinite; }
@keyframes route-progress { to { transform: translateX(390%); } }
/* Keep the pending-route signal visible when motion is reduced. */
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .route-loader i { animation:none; width:100%; transform:none; }
@media (prefers-reduced-motion: reduce) { :root:not([data-motion='full']) .route-loader i { animation:none; width:100%; transform:none; } }
</style>
