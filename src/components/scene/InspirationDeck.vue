<template>
  <section v-if="rails.length" class="inspiration-deck" :aria-label="t('browseDeck')">
    <div class="inspiration-deck-intro">
      <span class="inspiration-deck-kicker"><ArchiveIcon name="spark" /> {{ t('ideaNotebook') }}</span>
      <p :id="hintId" class="sr-only">{{ t('deckHint') }}</p>
      <div class="inspiration-deck-controls">
        <button class="btn btn-quiet btn-sm btn-icon" type="button" :aria-label="t('previousIdea')" :disabled="rails.length < 2" @click="step(-1, $event.detail === 0)"><ArchiveIcon name="chevron-down" class="previous-icon" /></button>
        <span class="inspiration-deck-count" role="status" aria-live="polite" aria-atomic="true">
          <span aria-hidden="true">{{ String(index + 1).padStart(2, '0') }} / {{ String(rails.length).padStart(2, '0') }}</span>
          <span class="sr-only">{{ t('deckPosition', { index: index + 1, count: rails.length, title: entries[index]?.title || '' }) }}</span>
        </span>
        <button class="btn btn-quiet btn-sm btn-icon" type="button" :aria-label="t('nextIdea')" :disabled="rails.length < 2" @click="step(1, $event.detail === 0)"><ArchiveIcon name="chevron-down" class="next-icon" /></button>
      </div>
    </div>
    <div ref="host" class="inspiration-deck-stage" tabindex="0" role="group" :aria-label="t('deckControls')"
      :aria-describedby="hintId" :class="{ dragging, still: !canAnimate }" :style="{ '--inspiration-side-count': Math.max(1, cards.length - 1) }"
      @pointerdown="pointerDown" @pointermove="pointerMove" @pointerup="pointerUp"
      @pointercancel="cancel" @lostpointercapture="cancel" @keydown="keydown" @click.capture="clickCapture"
      @pointerleave="!dragging && cancel()" @dragstart.prevent>
      <article v-for="(item, depth) in cards" :key="item.key" class="inspiration-deck-card"
        :class="{ front: depth === 0, 'inspiration-feature': depth === 0, 'only-card': cards.length === 1 }" :data-character="item.rail.character">
        <div v-if="depth === 0" class="inspiration-feature-copy">
          <span class="inspiration-feature-label">{{ item.artwork ? sceneCharacter(item.rail.character) : item.scene ? sceneCharacter(item.scene.char) : t('ideaNotebook') }}</span>
          <h2>{{ item.title }}</h2>
          <p>{{ item.rail.subtitle }}</p>
          <div class="inspiration-feature-actions">
            <RouterLink v-if="item.scene" class="btn btn-primary btn-sm" :to="'/prompt-builder?scene=' + encodeURIComponent(item.scene.id)"><ArchiveIcon name="spark" />{{ item.artwork ? t('drawRecommended') : t('drawMoment') }}</RouterLink>
            <button class="btn btn-quiet btn-sm inspiration-deck-open" type="button" :aria-label="t('exploreNamed', { title: item.rail.title })" @click="emit('select', item.rail)">{{ t('exploreScene') }} <ArchiveIcon name="chevron-down" class="next-icon" /></button>
          </div>
        </div>
        <button class="inspiration-deck-image" :class="{ 'inspiration-feature-image': depth === 0, 'inspiration-header-image': item.artwork }" type="button" :disabled="!item.artwork && !item.scene" :data-scene-id="item.scene?.id"
          :aria-label="item.artwork ? t('exploreArt', { title: item.rail.title }) : item.scene ? t('viewFullScene', { title: item.scene.title || t('untitled') }) : t('noSceneImages')"
          @click="item.artwork ? emit('select', item.rail) : item.scene && emit('open', item.scene)">
          <InspirationArtwork :scene="item.scene" :artwork="item.artwork" :icon="railIconName(item.rail.icon)" :full="depth === 0" />
        </button>
        <div v-if="depth !== 0" class="inspiration-deck-copy">
          <h2>{{ item.title }}</h2>
          <span class="inspiration-deck-subtitle">{{ item.rail.subtitle }}</span>
          <button class="btn btn-quiet btn-sm inspiration-deck-open" type="button" :aria-label="t('exploreNamed', { title: item.rail.title })" @click="emit('select', item.rail)">{{ t('exploreScene') }} <ArchiveIcon name="chevron-down" class="next-icon" /></button>
        </div>
      </article>
    </div>
  </section>
  <section v-else class="inspiration-deck inspiration-deck--empty" :aria-label="t('ideaNotebook')">
    <div class="card card-info tw:p-s-4 tw:flex tw:items-center tw:justify-between tw:gap-s-3">
      <div class="tw:flex tw:items-center tw:gap-s-2">
        <ArchiveIcon name="spark" class="tw:text-accent" />
        <span class="tw:text-secondary tw:text-body-sm">{{ t('noIdeas') }}</span>
      </div>
      <button class="btn btn-ghost btn-sm" type="button" @click="$emit('reset')">{{ t('reset') }}</button>
    </div>
  </section>
</template>

<script lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch, type Ref, useId } from 'vue'
import { useEventListener } from '@vueuse/core'
import { useVisualActivity } from '../../composables/useVisualActivity'

/** Browsing only. Selection is a separate button; gestures never apply a filter. */
function useInspirationDeck(host: Ref<HTMLElement | null>, keys: () => string[]) {
  const { canPresent, canAnimate } = useVisualActivity(host)
  const index = ref(0)
  const dragging = ref(false)
  const count = computed(() => keys().length)
  let pointer: { id: number; x: number; y: number; width: number; offset: number } | null = null
  let dragCard: HTMLElement | null = null
  let motion: { card: HTMLElement; animation: Animation } | null = null
  let revision = 0
  let suppressClick = false
  const wrap = (value: number) => (value + count.value) % Math.max(1, count.value)

  function presentation(card: HTMLElement) {
    const style = getComputedStyle(card)
    return { transform: style.transform, opacity: style.opacity }
  }
  function stopMotion() {
    revision++
    motion?.animation.cancel()
    motion = null
  }
  function settle(card: HTMLElement, from: { transform: string; opacity: string }) {
    if (!canAnimate.value || !card.isConnected || typeof card.animate !== 'function') return
    const style = getComputedStyle(card)
    const durationToken = style.getPropertyValue('--motion-hover').trim()
    const duration = Number.parseFloat(durationToken) * (durationToken.endsWith('ms') ? 1 : 1000)
    if (!Number.isFinite(duration) || duration <= 0) return
    const animation = card.animate([from, { transform: style.transform, opacity: 1 }], {
      duration, easing: style.getPropertyValue('--ease-out').trim() || 'ease-out',
    })
    motion = { card, animation }
    const release = () => {
      if (motion?.animation === animation) motion = null
      animation.cancel()
    }
    void animation.finished.then(release, release)
  }

  function releasePointer() {
    const id = pointer?.id
    pointer = null
    if (id !== undefined && host.value?.hasPointerCapture?.(id)) host.value.releasePointerCapture(id)
    dragging.value = false
    dragCard?.style.removeProperty('transform')
    dragCard = null
  }
  function finish() {
    stopMotion()
    releasePointer()
  }
  function step(direction: 1 | -1, instant = false) {
    if (count.value < 2 || !canPresent.value) return
    const movingCard = dragCard ?? motion?.card
    const from = movingCard ? presentation(movingCard) : { transform: `translate3d(${direction * 16}px,0,0)`, opacity: '.92' }
    const focused = host.value?.contains(document.activeElement) ? document.activeElement : null
    stopMotion()
    releasePointer()
    // Commit browsing immediately. Vue removes obsolete cards without an
    // interactive exit copy; the new primary card owns only a short visual settle.
    index.value = wrap(index.value + direction)
    const token = revision
    void nextTick(() => {
      if (token !== revision) return
      if (focused && !focused.isConnected && document.activeElement === document.body)
        host.value?.focus({ preventScroll: true })
      const card = host.value?.querySelector<HTMLElement>('.inspiration-deck-card.front')
      if (card && !instant) settle(card, from)
    })
  }
  function pointerDown(event: PointerEvent) {
    suppressClick = false
    if (!event.isPrimary || event.button !== 0 || pointer || count.value < 2 || !canPresent.value) return
    if ((event.target as Element).closest('button, a, input, select, textarea, [contenteditable="true"]')) return
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, width: host.value?.clientWidth || 400, offset: 0 }
  }
  function pointerMove(event: PointerEvent) {
    if (!pointer || pointer.id !== event.pointerId) return
    const x = event.clientX - pointer.x, y = event.clientY - pointer.y
    if (!dragging.value) {
      if (Math.abs(y) > 8 && Math.abs(y) >= Math.abs(x)) { releasePointer(); return }
      if (Math.abs(x) < 10 || Math.abs(x) < Math.abs(y) * 1.25) return
      dragCard = host.value?.querySelector<HTMLElement>('.inspiration-deck-card.front') ?? null
      if (!dragCard) { releasePointer(); return }
      pointer.offset = new DOMMatrixReadOnly(getComputedStyle(dragCard).transform).m41
      stopMotion()
      dragging.value = true
      host.value?.setPointerCapture?.(event.pointerId)
    }
    event.preventDefault()
    suppressClick = true
    // Keep the card within its local scene-atlas slot, including a narrow desktop window.
    if (dragCard && canAnimate.value)
      dragCard.style.transform = `translate3d(${Math.max(-100, Math.min(100, pointer.offset + x * 0.48))}px,0,0)`
  }
  function pointerUp(event: PointerEvent) {
    if (!pointer || pointer.id !== event.pointerId) return
    const x = event.clientX - pointer.x
    const crossed = dragging.value && Math.abs(x) >= Math.min(90, pointer.width * 0.18)
    if (crossed) step(x < 0 ? 1 : -1)
    else cancel()
  }
  function cancel(event?: PointerEvent) {
    if (!pointer || (event && event.pointerId !== pointer.id)) return
    const card = dragCard
    const from = card ? presentation(card) : null
    releasePointer()
    if (card && from) settle(card, from)
  }
  function clickCapture(event: MouseEvent) {
    if (suppressClick && event.detail !== 0) { event.preventDefault(); event.stopPropagation(); suppressClick = false }
  }
  function keydown(event: KeyboardEvent) {
    // Arrow keys belong to the focusable deck, never to nested buttons or text fields.
    if (event.key === 'Escape') { cancel(); return }
    if (event.target !== host.value || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault()
      step(event.key === 'ArrowRight' ? 1 : -1, true)
    }
  }
  // Catalog reloads clone the same rails after a search; preserve the page being read.
  watch(() => keys().join('\u0000'), () => { finish(); index.value = 0 }, { flush: 'sync' })
  watch([canPresent, canAnimate], ([present, animate]) => { if (!present || !animate) finish() }, { flush: 'sync' })
  useEventListener(window, 'blur', finish)
  useEventListener(window, 'resize', finish)
  onBeforeUnmount(finish)
  return { index, dragging, canAnimate, step, pointerDown, pointerMove,
    pointerUp, cancel, clickCapture, keydown }
}
</script>

<script setup lang="ts">
import { sceneExplorerText as t } from '@/i18n/sceneExplorer'
import { RouterLink } from 'vue-router'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import InspirationArtwork from './InspirationArtwork.vue'
import { CHARACTERS } from '@/config/characters'
import { DEFAULT_RAILS, railIconName, type ExplorerScene } from '@/composables/scene/useSceneExplorerFilters'
import { analyzeQuery, matchesSearch, prepareSceneSearch, searchScore } from '@/utils/sceneUX'

interface MoodRail { character: string; icon?: string; title: string; subtitle: string; query: string }
const props = withDefaults(defineProps<{ rails: MoodRail[]; scenes?: ExplorerScene[] }>(), { scenes: () => [] })
const emit = defineEmits<{ select: [rail: MoodRail]; open: [scene: ExplorerScene]; reset: [] }>()
const hintId = useId()
const host = ref<HTMLElement | null>(null)
// Visible recommendations share the loaded catalog, with one distinct
// scene per rail. Missing matches keep their usable exploration link.
const entries = computed(() => {
  const used = new Set<string>()
  const documents = new Map<ExplorerScene, ReturnType<typeof prepareSceneSearch>>()
  return props.rails.map((rail, i) => {
    const analysis = analyzeQuery(rail.query, null)
    let scene: ExplorerScene | undefined, bestScore = -Infinity
    for (const candidate of props.scenes) {
      if (used.has(candidate.id)
        || (rail.character !== 'shared' && candidate.char !== rail.character)) continue
      let document = documents.get(candidate)
      if (!document) { document = prepareSceneSearch(candidate); documents.set(candidate, document) }
      if (!matchesSearch(document, analysis)) continue
      const score = searchScore(document, analysis)
      if (score > bestScore) { scene = candidate; bestScore = score }
    }
    if (scene) used.add(scene.id)
    // Editorial headers illustrate these specific rails, never a catalog render.
    const artwork = DEFAULT_RAILS.find(item => item.character === rail.character && item.title === rail.title && item.query === rail.query)?.artwork
    return { rail, scene, artwork, title: artwork ? rail.title : scene?.title || rail.title, key: `${i}:${rail.title}:${rail.query}` }
  })
})
const keys = computed(() => entries.value.map(item => item.key))
const { index, dragging, canAnimate, step, pointerDown, pointerMove,
  pointerUp, cancel, clickCapture, keydown } = useInspirationDeck(host, () => keys.value)
function sceneCharacter(character?: string) { return character === 'natsume' || character === 'nene' ? CHARACTERS[character].name : t('duoIdea') }
const cards = computed(() => Array.from({ length: Math.min(3, entries.value.length) }, (_, depth) =>
  entries.value[(index.value + depth) % entries.value.length]))
</script>

<style scoped>
.inspiration-deck { grid-area:moods; min-width:0; width:100%; }
.inspiration-deck-intro { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); margin-bottom:var(--s-3); }
.inspiration-deck-kicker { display:flex; align-items:center; gap:var(--s-1); color:var(--text-secondary); font-size:var(--fs-label-sm); font-weight:600; }
.inspiration-deck-kicker .archive-icon { width:16px; height:16px; }
.inspiration-deck-controls { display:flex; align-items:center; gap:var(--s-1); border-radius:var(--r-md); }
.inspiration-deck-image:disabled { color:var(--text-disabled); cursor:default; }
.inspiration-deck-count { color:var(--text-muted); font:500 var(--fs-label-xs)/1 var(--font-mono); font-variant-numeric:tabular-nums; white-space:nowrap; }
.previous-icon { transform:rotate(90deg); }
.next-icon { transform:rotate(-90deg); }
.inspiration-deck-stage { --inspiration-height:clamp(216px,22dvh,256px); display:grid; grid-template-columns:minmax(0,1.8fr) repeat(var(--inspiration-side-count),minmax(0,1fr)); align-items:stretch; gap:var(--s-4); position:relative; min-width:0; touch-action:pan-y; border-radius:var(--r-lg); }
.inspiration-deck-stage.dragging { cursor:var(--cursor-grabbing, grabbing); user-select:none; }
.inspiration-deck-card { --card-focus-lift:0px; --card-focus-scale:1; display:grid; grid-template-rows:minmax(0,1fr) auto; height:var(--inspiration-height); min-width:0; padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-surface); transform:translateY(var(--card-focus-lift)); transition:transform var(--motion-surface) var(--ease-out); }
.inspiration-deck-card.only-card { grid-column:1/-1; }
.inspiration-deck-card.front { transform:translate3d(0,var(--card-focus-lift),0); }
.inspiration-deck-stage:not(.dragging):not(.still) .inspiration-deck-card:has(:focus-visible) { --card-focus-lift:-6px; --card-focus-scale:1.06; border-color:var(--border-strong); box-shadow:var(--shadow-md); }
.inspiration-deck-card:has(:focus-visible) :deep(.inspiration-artwork.ready::after) { opacity:1; }
.inspiration-deck-card :deep(.inspiration-artwork.ready > img) { transform:scale(var(--card-focus-scale)); }
.inspiration-deck-image:is(:hover,:focus-visible) :deep(.sensitive-preview-veil) { opacity:0; }
@media (hover:hover) and (pointer:fine) {
  .inspiration-deck-stage:not(.dragging):not(.still) .inspiration-deck-card:hover { --card-focus-lift:-6px; --card-focus-scale:1.06; border-color:var(--border-strong); box-shadow:var(--shadow-md); }
  .inspiration-deck-card:hover :deep(.inspiration-artwork.ready::after) { opacity:1; }
}
.inspiration-deck-stage.dragging .front, .inspiration-deck-stage.still .front { transition:none; }
.inspiration-deck-stage.still .inspiration-deck-card { transition:none; --card-focus-lift:0px; --card-focus-scale:1; }
.inspiration-deck-image { --inspiration-art-height:100%; display:flex; align-items:center; justify-content:center; width:100%; min-width:0; min-height:0; padding:0; border:0; background:transparent; cursor:var(--cursor-zoom-in, zoom-in); }
.inspiration-deck-image :deep(.inspiration-artwork) { width:100%; height:100%; border:0; background:transparent; }
.inspiration-header-image { cursor:pointer; }
.inspiration-deck-copy { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; justify-items:start; gap:var(--s-1) var(--s-2); padding-top:var(--s-2); min-width:0; }
.inspiration-deck-copy h2 { margin:0; color:var(--text-primary); font:600 var(--fs-label-sm)/var(--lh-body) var(--font-display); letter-spacing:0; }
.inspiration-deck-subtitle { grid-column:1/-1; color:var(--text-muted); font-size:var(--fs-label-xs); }
.inspiration-deck-copy .inspiration-deck-open { grid-column:2; grid-row:1; }
.inspiration-deck-open { color:var(--accent); }
.inspiration-deck-open:hover { text-decoration:underline; text-underline-offset:3px; }
.inspiration-deck-stage:focus-visible, .inspiration-deck-image:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.inspiration-feature { grid-template-columns:minmax(0,1fr) minmax(0,1fr); grid-template-rows:minmax(0,1fr); align-items:stretch; gap:var(--s-3); padding:var(--s-4); }
.inspiration-feature-copy { display:flex; flex-direction:column; align-items:flex-start; align-self:center; gap:var(--s-2); min-width:0; }
.inspiration-feature-label { color:var(--accent); font:500 var(--fs-label-xs)/var(--lh-label) var(--font-sans); letter-spacing:.04em; }
.inspiration-feature-copy h2 { margin:0; color:var(--text-primary); font:500 clamp(22px,2vw,30px)/1.35 var(--font-display); letter-spacing:0; }
.inspiration-feature-copy p { margin:0; color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:var(--lh-body); }
.inspiration-feature-actions { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-1) var(--s-3); margin-top:var(--s-2); }
@media (max-width:900px) {
  .inspiration-deck-stage { grid-template-columns:repeat(var(--inspiration-side-count),minmax(0,1fr)); }
  .inspiration-feature { grid-column:1/-1; }
  .inspiration-deck-card:not(.front) { grid-template-columns:minmax(80px,.6fr) minmax(0,1fr); grid-template-rows:minmax(0,1fr); height:160px; gap:var(--s-3); }
  .inspiration-deck-copy { grid-template-columns:minmax(0,1fr); align-content:center; padding:0; }
  .inspiration-deck-copy .inspiration-deck-open { grid-column:1; grid-row:auto; }
}
@media (max-width:768px) {
  .inspiration-deck-stage { grid-template-columns:minmax(0,1fr); gap:var(--s-3); }
  .inspiration-feature { gap:var(--s-2); padding:var(--s-3); }
  .inspiration-deck-card:not(.front) { height:140px; }
}
@media (prefers-reduced-motion:reduce) { :root:not([data-motion='full']) .inspiration-deck-card.front { transition:none; } }
:root:is([data-motion='reduce'],[data-motion='reduced']) .inspiration-deck-card.front { transition:none; }
</style>
