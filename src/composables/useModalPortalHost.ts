import { computed, onActivated, onMounted, shallowRef, watch, type Ref } from 'vue'

function resolveTarget(raw: unknown): HTMLElement | null | undefined {
  if (!raw) return undefined
  if (typeof raw === 'object' && '$el' in raw && (raw as { $el?: unknown }).$el instanceof HTMLElement) {
    return (raw as { $el: HTMLElement }).$el
  }
  return raw instanceof HTMLElement ? raw : undefined
}

export function focusPortalTrigger(raw: unknown, requireVisible = false) {
  const element = resolveTarget(raw)
  if (element?.isConnected && (!requireVisible || element.getClientRects().length)
    && !element.closest('[inert], [hidden]') && !element.matches(':disabled')) {
    element.focus({ preventScroll: true })
  }
}

export function handleDismissEscape(event: KeyboardEvent | CustomEvent<{ originalEvent?: KeyboardEvent }>) {
  const customDetail = 'detail' in event && typeof event.detail === 'object' && event.detail !== null
    ? (event.detail as { originalEvent?: KeyboardEvent })
    : null
  const orig = customDetail?.originalEvent ?? (event instanceof KeyboardEvent ? event : null)
  if (orig?.isComposing || orig?.keyCode === 229) {
    event.preventDefault()
    orig?.preventDefault?.()
    return
  }
  event.stopPropagation?.()
  orig?.stopPropagation?.()
}

/** Reka content stays inside its owning native/custom modal and focus scope. */
export function useModalPortalHost(source: () => HTMLElement | { $el?: unknown } | null | undefined,
  open?: Readonly<Ref<boolean>>, fallback?: () => HTMLElement | null | undefined) {
  const portalTarget = shallowRef<HTMLElement>()
  function syncPortalHost() {
    const el = resolveTarget(source())
    portalTarget.value = el?.closest<HTMLElement>('dialog, [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')
      ?? fallback?.() ?? undefined
  }
  onMounted(syncPortalHost)
  onActivated(syncPortalHost)
  // Text, progress and selection patches do not change a trigger's modal owner.
  watch(source, syncPortalHost, { flush: 'post' })
  if (open) watch(open, value => { if (value) syncPortalHost() }, { flush: 'sync' })
  if (fallback) watch(fallback, syncPortalHost, { flush: 'post' })
  const collisionBoundary = computed(() => portalTarget.value?.tagName !== 'DIALOG'
    && portalTarget.value?.matches('[aria-modal="true"]') ? portalTarget.value : undefined)
  return { portalTarget, collisionBoundary, syncPortalHost }
}
