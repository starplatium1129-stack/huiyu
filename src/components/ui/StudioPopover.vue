<script setup lang="ts">
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui'
import { nextTick, onActivated, onBeforeUnmount, onDeactivated, ref, Transition, watch } from 'vue'
import { focusPortalTrigger, handleDismissEscape, useModalPortalHost } from '@/composables/useModalPortalHost'
import FluidTransition from '@/components/visual/FluidTransition.vue'
import { acquireOverlayBackdrop } from '@/utils/overlayBackdrop'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'

const props = withDefaults(defineProps<{ label: string; contentClass?: string; align?: 'start' | 'center' | 'end'; side?: 'top' | 'right' | 'bottom' | 'left'; prioritizePosition?: boolean; portalTo?: HTMLElement | null; instant?: boolean; keepMounted?: boolean }>(), { align:'end', side:'bottom', prioritizePosition:false, contentClass:'' })
const open = defineModel<boolean>('open', { default:false })
const trigger = ref<{ $el?: unknown } | HTMLElement | null>(null)
const content = ref<HTMLElement | null>(null)
const liveHost = ref<HTMLElement | null>(null)
const retained = ref(false)
watch(open, (shown, _, cleanup) => {
  if (!shown) return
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
  if (content.value?.querySelector('[aria-haspopup][aria-expanded="true"], [role="combobox"][aria-expanded="true"]')) return
  event.preventDefault()
  event.stopPropagation()
  open.value = false
  focusTrigger()
}
</script>

<template>
  <PopoverRoot v-model:open="open">
    <PopoverTrigger ref="trigger" as-child @keydown.esc.capture="onEscape"><slot name="trigger" /></PopoverTrigger>
    <PopoverPortal v-if="!instant || open || retained" :to="portalTarget" force-mount>
      <!-- PopoverContent owns Reka's active FocusScope, dismiss stack and anchor
           observers. Never force a CLOSED scope onto those stacks. Park just the
           expensive slot tree; its elements, directives and component state live on. -->
      <div v-if="retained" hidden inert aria-hidden="true">
        <Teleport :to="liveHost ?? 'body'" :disabled="!open || !liveHost">
          <div ref="content" data-fluid-glass v-glass-optics class="studio-popover" :class="contentClass"
            :inert="!open" @keydown.esc.capture="onEscape"><slot /></div>
        </Teleport>
      </div>
      <component :is="instant ? Transition : FluidTransition" v-bind="instant ? { css:false } : { small:true, panel:'.studio-popover' }">
        <PopoverContent v-if="open" force-mount :align="align" :side="side" :prioritize-position="prioritizePosition" :side-offset="10" :collision-padding="{ top: 88, right: 16, bottom: 16, left: 16 }" :collision-boundary="collisionBoundary"
          as-child @escape-key-down="handleDismissEscape" @open-auto-focus="emit('openAutoFocus', $event)" @close-auto-focus="onCloseAutoFocus">
          <div v-if="keepMounted" ref="liveHost" class="studio-popover-seat" :aria-label="label" :aria-labelledby="undefined" />
          <div v-else ref="content" data-fluid-glass v-glass-optics :aria-label="label" :aria-labelledby="undefined" class="studio-popover" :class="contentClass" @keydown.esc.capture="onEscape"><slot /></div>
        </PopoverContent>
      </component>
    </PopoverPortal>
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
