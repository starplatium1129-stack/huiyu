<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useLocaleTravel } from '@/composables/useLocaleTravel'

const { journey, announcement } = useLocaleTravel()
const layerRef = ref<HTMLElement | null>(null)

function syncTopLayer(open: boolean) {
  const el = layerRef.value as (HTMLElement & { showPopover?: () => void; hidePopover?: () => void }) | null
  if (!el || typeof el.showPopover !== 'function' || typeof el.hidePopover !== 'function') return
  try {
    const isOpen = el.matches(':popover-open')
    if (open && !isOpen) el.showPopover()
    else if (!open && isOpen) el.hidePopover()
  } catch {
    // Graceful fallback: fixed z-index positioning remains active if popover API rejects.
  }
}

watch(
  () => journey.value?.id ?? 0,
  async id => {
    await nextTick()
    syncTopLayer(id > 0)
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  syncTopLayer(false)
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="journey"
      ref="layerRef"
      class="locale-travel-layer"
      popover="manual"
      aria-hidden="true"
    >
      <div
        :key="journey.id"
        class="locale-travel-card"
        :data-phase="journey.phase"
        :data-direction="journey.direction > 0 ? 'forward' : 'backward'"
      >
        <div class="locale-travel-sheen" />

        <div class="locale-travel-head">
          <span class="locale-travel-coords">
            <span>{{ journey.from.coords }}</span>
            <span class="locale-travel-coords-arrow">→</span>
            <span>{{ journey.to.coords }}</span>
          </span>
          <span class="locale-travel-stamp" :lang="journey.to.locale">{{ journey.to.stamp }}</span>
        </div>

        <div class="locale-travel-route">
          <div class="locale-travel-station locale-travel-station--from" :lang="journey.from.locale">
            <span class="locale-travel-code">{{ journey.from.code }}</span>
            <span class="locale-travel-endonym">{{ journey.from.endonym }}</span>
          </div>

          <div class="locale-travel-arc-box">
            <svg class="locale-travel-arc-svg" viewBox="0 0 180 48" fill="none">
              <path class="locale-travel-arc-guide" d="M 14 34 Q 90 4 166 34" />
              <path class="locale-travel-arc-progress" d="M 14 34 Q 90 4 166 34" />
              <circle class="locale-travel-dot" cx="14" cy="34" r="3.5" />
              <circle class="locale-travel-dot locale-travel-dot--to" cx="166" cy="34" r="4" />
            </svg>
            <span class="locale-travel-plane">
              <svg viewBox="0 0 24 24" fill="currentColor">
                <path d="M21.5 12 3.2 4.4l3.5 7.6-3.5 7.6L21.5 12Z" />
              </svg>
            </span>
          </div>

          <div class="locale-travel-station locale-travel-station--to" :lang="journey.to.locale">
            <span class="locale-travel-code">{{ journey.to.code }}</span>
            <span class="locale-travel-endonym">{{ journey.to.endonym }}</span>
          </div>
        </div>

        <div class="locale-travel-divider" />

        <div class="locale-travel-footer" :lang="journey.to.locale">
          <p class="locale-travel-greeting">{{ journey.to.greeting }}</p>
          <span class="locale-travel-place">{{ journey.to.place }}</span>
        </div>
      </div>
    </div>
    <span class="locale-travel-sr" role="status" aria-live="polite" aria-atomic="true">{{ announcement }}</span>
  </Teleport>
</template>
