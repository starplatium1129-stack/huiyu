<template>
  <div class="camp-stage-frame" :data-activity="activity">
    <div ref="stageBox" class="camp-stage-viewport">
      <canvas
        ref="canvasEl"
        class="camp-stage-canvas"
        :width="CAMP_WIDTH"
        :height="CAMP_HEIGHT"
        role="img"
        :aria-label="stageSummary"
        @pointermove="onCanvasMove"
        @pointerleave="onCanvasLeave"
        @click="onCanvasClick"
      />
      <div class="camp-hotspots" role="group" :aria-label="t('hotspotsAria')">
        <button
          v-for="spot in buildingButtons"
          :key="spot.id"
          type="button"
          class="camp-hotspot"
          :style="spot.style"
          :aria-label="spot.ariaLabel"
          @pointerenter="setHovered(spot.id)"
          @pointerleave="clearHovered(spot.id)"
          @focus="setHovered(spot.id)"
          @blur="clearHovered(spot.id)"
          @click="activateBuilding(spot.id)"
        >
          <span class="tw:sr-only">{{ spot.label }}</span>
        </button>
      </div>
      <div v-if="speech" :key="`${speech.speaker}:${speech.text}`" class="camp-speech-bubble" role="status" aria-live="polite">
        <span class="camp-speech-speaker">{{ speech.speaker }}</span>
        <span class="camp-speech-text">{{ speech.text }}</span>
      </div>
    </div>

    <div class="camp-stage-footer">
      <p class="camp-stage-caption" role="status">{{ captionText }}</p>
      <div class="camp-actor-bar" role="group" :aria-label="t('actorBarAria')">
        <button
          type="button"
          class="btn btn-ghost btn-sm camp-actor-btn"
          :aria-label="t('greetNeneAria')"
          @pointerenter="setHovered('nene')"
          @pointerleave="clearHovered('nene')"
          @focus="setHovered('nene')"
          @blur="clearHovered('nene')"
          @click="greetActor('nene')"
        >
          <span class="camp-actor-dot camp-actor-dot-nene" aria-hidden="true"></span>
          <span>{{ t('neneShort') }}</span>
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-sm camp-actor-btn"
          :aria-label="t('greetNatsumeAria')"
          @pointerenter="setHovered('natsume')"
          @pointerleave="clearHovered('natsume')"
          @focus="setHovered('natsume')"
          @blur="clearHovered('natsume')"
          @click="greetActor('natsume')"
        >
          <span class="camp-actor-dot camp-actor-dot-natsume" aria-hidden="true"></span>
          <span>{{ t('natsumeShort') }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { homeCampText as t, type HomeCampMessageKey } from '@/i18n/homeCamp'
import { computed, onActivated, onDeactivated, onMounted, onScopeDispose, ref, watch } from 'vue'
import { useIntersectionObserver } from '@vueuse/core'
import { observeWindowVisibility } from '@/platform/windowVisibility'
import { useMotionPreference } from '@/composables/useMotionPreference'
import type { TerrariaSkyPhase } from '@/utils/terrariaDaylight'
import type {
  CampActivityKind,
  CampBuildingId,
  CampCharacter,
  CampUnlocks,
} from '@/utils/terrariaCamp'
import {
  CAMP_BUILDING_RECTS,
  CAMP_HEIGHT,
  CAMP_WIDTH,
  createCampSimulation,
  getActorHotspots,
  renderCampScene,
  stepCampSimulation,
  triggerActorBounce,
  triggerCampfireStoke,
  triggerChestCelebration,
} from '@/utils/terrariaCampRenderer'

const props = defineProps<{
  phase: TerrariaSkyPhase
  activity: CampActivityKind
  activeTaskLabel?: string
  unlocks: CampUnlocks
  featured: CampCharacter | null
  artworkCount: number
  speech: { speaker: string; text: string } | null
}>()

const emit = defineEmits<{
  building: [id: CampBuildingId]
  character: [id: CampCharacter]
}>()

const FRAME_MS = 84 // ~12 FPS retro pixel cadence
const stageBox = ref<HTMLElement | null>(null)
const canvasEl = ref<HTMLCanvasElement | null>(null)
const reducedMotion = useMotionPreference()
const hoveredId = ref<CampBuildingId | CampCharacter | null>(null)

const visible = ref(false)
const windowShown = ref(true)
const pageActive = ref(true)
const sim = createCampSimulation()
let rafId = 0
let lastTick = 0

const skyBadgeKeys: Record<TerrariaSkyPhase, HomeCampMessageKey> = {
  dawn: 'skyDawnBadge',
  day: 'skyDayBadge',
  dusk: 'skyDuskBadge',
  night: 'skyNightBadge',
}

const buildingMeta = computed<Record<CampBuildingId, { label: string; hint: string }>>(() => ({
  easel: {
    label: t('buildingEaselLabel'),
    hint: props.activity === 'drawing' ? t('buildingEaselHintDrawing') : t('buildingEaselHintIdle'),
  },
  cabin: {
    label: t('buildingCabinLabel'),
    hint: props.unlocks.cozyBench ? t('buildingCabinHintBench') : t('buildingCabinHintIdle'),
  },
  campfire: {
    label: t('buildingCampfireLabel'),
    hint: t('buildingCampfireHint'),
  },
  projector: {
    label: t('buildingProjectorLabel'),
    hint: props.activity === 'video'
      ? t('buildingProjectorHintVideo')
      : props.unlocks.goldenProjector
        ? t('buildingProjectorHintGold')
        : t('buildingProjectorHintIdle'),
  },
  chest: {
    label: t('buildingChestLabel'),
    hint: props.activity === 'celebrating' ? t('buildingChestHintCelebrating') : t('buildingChestHintIdle'),
  },
}))

const buildingButtons = computed(() =>
  CAMP_BUILDING_RECTS.map(rect => {
    const id = rect.id as CampBuildingId
    const meta = buildingMeta.value[id]
    return {
      id,
      label: meta.label,
      ariaLabel: meta.hint,
      style: {
        left: `${(rect.x / CAMP_WIDTH) * 100}%`,
        top: `${(rect.y / CAMP_HEIGHT) * 100}%`,
        width: `${(rect.w / CAMP_WIDTH) * 100}%`,
        height: `${(rect.h / CAMP_HEIGHT) * 100}%`,
      },
    }
  }),
)

const stageSummary = computed(() => t('stageSummary', { sky: t(skyBadgeKeys[props.phase]) }))

const captionText = computed(() => {
  const target = hoveredId.value
  if (target === 'nene') return t('captionNene')
  if (target === 'natsume') return t('captionNatsume')
  if (target) return buildingMeta.value[target].hint
  if (props.activity === 'drawing') return t('captionDrawing', { task: props.activeTaskLabel || t('captionDrawingFallback') })
  if (props.activity === 'video') return t('captionVideo', { task: props.activeTaskLabel || t('captionVideoFallback') })
  if (props.activity === 'celebrating') return t('captionCelebrating')
  return t('captionDefault')
})

function drawNow() {
  const ctx = canvasEl.value?.getContext('2d')
  if (!ctx) return
  renderCampScene(ctx, sim, {
    phase: props.phase,
    activity: props.activity,
    unlocks: props.unlocks,
    featured: props.featured,
    hoveredId: hoveredId.value,
    artworkCount: props.artworkCount,
    reducedMotion: reducedMotion.value,
  })
}

const shouldAnimate = computed(() => visible.value && windowShown.value && pageActive.value && !reducedMotion.value)

function stopLoop() {
  if (rafId) {
    cancelAnimationFrame(rafId)
    rafId = 0
  }
}

function frame(now: number) {
  rafId = 0
  if (!shouldAnimate.value) return
  if (now - lastTick >= FRAME_MS) {
    lastTick = now
    stepCampSimulation(sim, {
      phase: props.phase,
      activity: props.activity,
      unlocks: props.unlocks,
      featured: props.featured,
      hoveredId: hoveredId.value,
      artworkCount: props.artworkCount,
      reducedMotion: false,
    })
    drawNow()
  }
  rafId = requestAnimationFrame(frame)
}

function syncLoop() {
  drawNow()
  if (shouldAnimate.value) {
    if (!rafId) {
      lastTick = performance.now()
      rafId = requestAnimationFrame(frame)
    }
  } else {
    stopLoop()
  }
}

function canvasPoint(event: MouseEvent): { x: number; y: number } | null {
  const canvas = canvasEl.value
  if (!canvas) return null
  const rect = canvas.getBoundingClientRect()
  if (!rect.width || !rect.height) return null
  return {
    x: ((event.clientX - rect.left) / rect.width) * CAMP_WIDTH,
    y: ((event.clientY - rect.top) / rect.height) * CAMP_HEIGHT,
  }
}

function hitActor(event: MouseEvent): CampCharacter | null {
  const pt = canvasPoint(event)
  if (!pt) return null
  for (const spot of getActorHotspots(sim)) {
    if (pt.x >= spot.x && pt.x <= spot.x + spot.w && pt.y >= spot.y && pt.y <= spot.y + spot.h) {
      return spot.id as CampCharacter
    }
  }
  return null
}

function onCanvasMove(event: MouseEvent) {
  const actor = hitActor(event)
  if (actor) {
    hoveredId.value = actor
    if (canvasEl.value) canvasEl.value.style.cursor = 'pointer'
  } else if (hoveredId.value === 'nene' || hoveredId.value === 'natsume') {
    hoveredId.value = null
    if (canvasEl.value) canvasEl.value.style.cursor = ''
  }
}

function onCanvasLeave() {
  if (hoveredId.value === 'nene' || hoveredId.value === 'natsume') hoveredId.value = null
  if (canvasEl.value) canvasEl.value.style.cursor = ''
}

function onCanvasClick(event: MouseEvent) {
  const actor = hitActor(event)
  if (actor) greetActor(actor)
}

function setHovered(id: CampBuildingId | CampCharacter) {
  hoveredId.value = id
  drawNow()
}

function clearHovered(id: CampBuildingId | CampCharacter) {
  if (hoveredId.value === id) {
    hoveredId.value = null
    drawNow()
  }
}

function activateBuilding(id: CampBuildingId) {
  if (id === 'campfire') {
    triggerCampfireStoke(sim)
    drawNow()
  }
  emit('building', id)
}

function greetActor(id: CampCharacter) {
  triggerActorBounce(sim, id)
  drawNow()
  emit('character', id)
}

function celebrate() {
  triggerChestCelebration(sim)
  drawNow()
}

defineExpose({ celebrate, stoke: () => { triggerCampfireStoke(sim); drawNow() } })

useIntersectionObserver(stageBox, entries => {
  visible.value = entries.some(entry => entry.isIntersecting)
  syncLoop()
}, { rootMargin: '120px' })

const stopVisibility = observeWindowVisibility(shown => {
  windowShown.value = shown
  syncLoop()
})

watch(
  [() => props.phase, () => props.activity, () => props.unlocks, () => props.artworkCount, reducedMotion],
  () => syncLoop(),
  { deep: true },
)

onMounted(() => syncLoop())
onActivated(() => { pageActive.value = true; syncLoop() })
onDeactivated(() => { pageActive.value = false; stopLoop() })
onScopeDispose(() => { stopLoop(); stopVisibility() })
</script>

<style scoped>
.camp-stage-frame {
  display: grid;
  gap: var(--s-2);
}

.camp-stage-viewport {
  position: relative;
  width: 100%;
  aspect-ratio: 320 / 112;
  overflow: hidden;
  border: 3px solid var(--terraria-outline, var(--border-strong));
  background: var(--bg-deep);
  box-shadow: var(--shadow-sm);
}

.camp-stage-canvas {
  display: block;
  width: 100%;
  height: 100%;
  --frame-image-interpolation: pixelated;
  image-rendering: pixelated;
}

.camp-hotspots {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.camp-hotspot {
  position: absolute;
  padding: 0;
  border: 2px solid transparent;
  background: transparent;
  pointer-events: auto;
  cursor: pointer;
  transition: border-color var(--motion-hover) var(--ease-out);
}

.camp-hotspot:focus-visible {
  outline: none;
  border-color: var(--editorial-gold);
  box-shadow: var(--focus-shadow);
}

.camp-speech-bubble {
  position: absolute;
  left: var(--s-3);
  bottom: var(--s-3);
  max-width: min(76%, 420px);
  display: flex;
  align-items: baseline;
  gap: var(--s-2);
  padding: var(--s-2) var(--s-3);
  border: 2px solid var(--terraria-outline, var(--border-strong));
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: var(--fs-label-sm);
  line-height: var(--lh-label);
  box-shadow: var(--shadow-sm);
  z-index: var(--z-raised);
  pointer-events: none;
}

.camp-speech-speaker {
  flex: none;
  color: var(--accent);
  font-weight: 700;
}

.camp-speech-text {
  min-width: 0;
}

.camp-stage-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2) var(--s-3);
}

.camp-stage-caption {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-sm);
  line-height: var(--lh-label);
}

.camp-actor-bar {
  display: flex;
  align-items: center;
  gap: var(--s-2);
}

.camp-actor-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--s-2);
  min-height: var(--control-height-sm);
}

.camp-actor-dot {
  width: 8px;
  height: 8px;
  display: inline-block;
  border: 1px solid var(--terraria-outline, var(--border-strong));
}

.camp-actor-dot-nene {
  background: var(--nene-violet);
}

.camp-actor-dot-natsume {
  background: var(--natsume-amber);
}
</style>
