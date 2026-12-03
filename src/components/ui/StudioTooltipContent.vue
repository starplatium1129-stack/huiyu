<script setup lang="ts">
import { TooltipArrow, TooltipContent, TooltipPortal } from 'reka-ui'
import FluidTransition from '@/components/visual/FluidTransition.vue'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'

defineProps<{ open: boolean; content: string; side: 'top' | 'right' | 'bottom' | 'left'; target?: HTMLElement }>()
</script>

<template>
  <TooltipPortal :to="target">
    <FluidTransition small panel=".studio-tooltip">
      <TooltipContent v-if="open" force-mount class="studio-tooltip" :side="side" :side-offset="6"
        :collision-padding="12" :data-fluid-glass="target ? undefined : ''" v-glass-optics="!target" :data-in-dialog="target ? '' : undefined">
        {{ content }}
        <TooltipArrow class="studio-tooltip-arrow" :width="10" :height="5" />
      </TooltipContent>
    </FluidTransition>
  </TooltipPortal>
</template>
