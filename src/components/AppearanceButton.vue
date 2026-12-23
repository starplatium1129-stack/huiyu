<template>
  <StudioTooltip :content="shellText('appearance')">
    <button type="button" class="btn btn-ghost btn-icon appearance-button" :class="{ 'btn-sm': compact }" :aria-label="shellText('appearance')" @click="open">
      <ArchiveIcon name="palette" />
    </button>
  </StudioTooltip>
</template>
<script setup lang="ts">
import ArchiveIcon from './visual/ArchiveIcon.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import { shellText } from '@/i18n/shell'
defineProps<{ compact?: boolean }>()
function open() { window.dispatchEvent(new CustomEvent('atelier:appearance-open', { detail: { section: 'appearance' } })) }
</script>
