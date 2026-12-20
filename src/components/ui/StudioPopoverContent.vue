<script setup lang="ts">
import { PopoverContent, PopoverPortal } from 'reka-ui'
import { ref, Transition } from 'vue'
import { handleDismissEscape } from '@/composables/useModalPortalHost'
import FluidTransition from '@/components/visual/FluidTransition.vue'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'

defineProps<{
  open: boolean
  label: string
  contentClass: string
  align: 'start' | 'center' | 'end'
  side: 'top' | 'right' | 'bottom' | 'left'
  prioritizePosition: boolean
  portalTarget?: HTMLElement
  collisionBoundary?: HTMLElement
  instant?: boolean
  keepMounted?: boolean
  retained: boolean
}>()

const emit = defineEmits<{
  openAutoFocus: [event: Event]
  closeAutoFocus: [event: Event]
  escape: [event: KeyboardEvent]
}>()

const content = ref<HTMLElement | null>(null)
const liveHost = ref<HTMLElement | null>(null)

function hasExpandedChild(): boolean {
  return Boolean(content.value?.querySelector('[aria-haspopup][aria-expanded="true"], [role="combobox"][aria-expanded="true"]'))
}

function onInteractOutside(event: Event) {
  const detail = 'detail' in event && typeof event.detail === 'object' && event.detail !== null
    ? (event.detail as { originalEvent?: Event })
    : null
  const target = (detail?.originalEvent?.target ?? event.target) as Node | null
  if ((target instanceof Element && target.closest('.studio-select-content')) || hasExpandedChild()) {
    event.preventDefault()
  }
}

defineExpose({ hasExpandedChild })
</script>

<template>
  <PopoverPortal v-if="!instant || open || retained" :to="portalTarget" force-mount>
    <!-- PopoverContent owns Reka's active FocusScope, dismiss stack and anchor
         observers. Never force a CLOSED scope onto those stacks. Park just the
         expensive slot tree; its elements, directives and component state live on. -->
    <div v-if="retained" hidden inert aria-hidden="true">
      <Teleport :to="liveHost ?? 'body'" :disabled="!open || !liveHost">
        <div ref="content" data-fluid-glass v-glass-optics class="studio-popover" :class="contentClass"
          :inert="!open" @keydown.esc.capture="emit('escape', $event)"><slot /></div>
      </Teleport>
    </div>
    <component :is="instant ? Transition : FluidTransition" v-bind="instant ? { css:false } : { small:true, panel:'.studio-popover' }">
      <PopoverContent v-if="open" force-mount :align="align" :side="side" :prioritize-position="prioritizePosition" :side-offset="10" :collision-padding="{ top: 88, right: 16, bottom: 16, left: 16 }" :collision-boundary="collisionBoundary"
        as-child @escape-key-down="handleDismissEscape" @interact-outside="onInteractOutside" @open-auto-focus="emit('openAutoFocus', $event)" @close-auto-focus="emit('closeAutoFocus', $event)">
        <div v-if="keepMounted" ref="liveHost" class="studio-popover-seat" :aria-label="label" :aria-labelledby="undefined" />
        <div v-else ref="content" data-fluid-glass v-glass-optics :aria-label="label" :aria-labelledby="undefined" class="studio-popover" :class="contentClass" @keydown.esc.capture="emit('escape', $event)"><slot /></div>
      </PopoverContent>
    </component>
  </PopoverPortal>
</template>
