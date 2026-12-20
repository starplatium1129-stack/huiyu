<script setup lang="ts">
import { PopoverRoot, PopoverTrigger } from 'reka-ui'
import { defineAsyncComponent, nextTick, onActivated, onBeforeUnmount, onDeactivated, ref, watch } from 'vue'
import { focusPortalTrigger, useModalPortalHost } from '@/composables/useModalPortalHost'
import { acquireOverlayBackdrop } from '@/utils/overlayBackdrop'

const StudioPopoverContent = defineAsyncComponent(() => import('./StudioPopoverContent.vue'))

const props = withDefaults(defineProps<{ label: string; contentClass?: string; align?: 'start' | 'center' | 'end'; side?: 'top' | 'right' | 'bottom' | 'left'; prioritizePosition?: boolean; portalTo?: HTMLElement | null; instant?: boolean; keepMounted?: boolean }>(), { align:'end', side:'bottom', prioritizePosition:false, contentClass:'' })
const open = defineModel<boolean>('open', { default:false })
const trigger = ref<{ $el?: unknown } | HTMLElement | null>(null)
const contentLayer = ref<{ hasExpandedChild?: () => boolean } | null>(null)
const hasOpened = ref(open.value)
const retained = ref(false)
watch(open, (shown, _, cleanup) => {
  if (!shown) return
  hasOpened.value = true
  if (props.keepMounted) retained.value = true
  cleanup(acquireOverlayBackdrop())
}, { immediate: true, flush: 'sync' })
const { portalTarget, collisionBoundary } = useModalPortalHost(() => trigger.value, open, () => props.portalTo)
const emit = defineEmits<{ openAutoFocus: [event: Event]; closeAutoFocus: [event: Event] }>()
let viewActive = true
onActivated(() => { viewActive = true })
onDeactivated(() => {
  viewActive = false
  open.value = false
})
onBeforeUnmount(() => { viewActive = false })

function focusTrigger() { focusPortalTrigger(trigger.value) }

// Cached and unmounted owners must not restore focus from an exiting portal.
function onCloseAutoFocus(event: Event) {
  if (!viewActive || open.value) event.preventDefault()
  emit('closeAutoFocus', event)
  // The opener may hand focus to a destination or another dialog. An instant
  // popover has no exiting surface and Reka already handles ordinary returns.
  if (event.defaultPrevented || props.instant) return
  void nextTick(() => {
    if (viewActive && !open.value && document.activeElement === document.body) focusTrigger()
  })
}
function onEscape(event: KeyboardEvent) {
  if (!open.value || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
  // Let an expanded child select/menu own Escape before closing this surface.
  if (contentLayer.value?.hasExpandedChild?.()) return
  event.preventDefault()
  event.stopPropagation()
  open.value = false
  focusTrigger()
}
</script>

<template>
  <PopoverRoot v-model:open="open">
    <PopoverTrigger ref="trigger" as-child @keydown.esc.capture="onEscape"><slot name="trigger" /></PopoverTrigger>
    <StudioPopoverContent
      v-if="hasOpened"
      ref="contentLayer"
      :open="open"
      :label="label"
      :content-class="contentClass"
      :align="align"
      :side="side"
      :prioritize-position="prioritizePosition"
      :portal-target="portalTarget"
      :collision-boundary="collisionBoundary"
      :instant="instant"
      :keep-mounted="keepMounted"
      :retained="retained"
      @open-auto-focus="emit('openAutoFocus', $event)"
      @close-auto-focus="onCloseAutoFocus"
      @escape="onEscape"
    >
      <slot />
    </StudioPopoverContent>
  </PopoverRoot>
</template>

<!-- Reka portals cross component roots; keep these uniquely prefixed rules global. -->
<style>
@reference "../../assets/css/tailwind.css";
.studio-popover { @apply tw:[z-index:var(--z-popover)] tw:[width:min(340px,calc(100vw_-_32px))] tw:[max-height:var(--reka-popover-content-available-height,_calc(100dvh_-_32px))] tw:overflow-y-auto tw:overscroll-contain tw:p-s-4 tw:border tw:border-solid tw:border-soft tw:rounded-xl tw:bg-surface tw:text-primary tw:shadow-(--shadow-lg); }
.studio-popover-seat { z-index:var(--z-popover); }
/* FluidTransition owns the surface spring; Reka owns placement/dismissal. */
.studio-popover { --surface-enter-x:0px; --surface-enter-y:-4px; max-width:var(--reka-popover-content-available-width,calc(100vw - 32px)); transform-origin:var(--reka-popover-content-transform-origin,top right); }
.studio-popover[data-side='top'] { --surface-enter-y:4px; }
.studio-popover[data-side='left'] { --surface-enter-x:4px; --surface-enter-y:0px; }
.studio-popover[data-side='right'] { --surface-enter-x:-4px; --surface-enter-y:0px; }
@media(forced-colors:active) { .studio-popover { background:Canvas; border-color:CanvasText; } }
</style>
