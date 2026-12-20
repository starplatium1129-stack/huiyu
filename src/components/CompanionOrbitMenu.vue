<template>
  <FluidTransition small panel=".orbit-wheel">
    <section v-if="open" ref="root" class="companion-orbit" :class="{ 'is-compact': compact, 'has-category': category }"
      :style="{ '--orbit-size': size + 'px' }" :aria-label="companionOrbitText('radialMenu')" @keydown="key" @contextmenu.prevent.stop="emit('close')">
      <div v-if="!compact || !category" class="orbit-wheel" role="group" :aria-label="companionOrbitText('quickActions')">
        <div v-for="(action, index) in actions" :key="action.id" class="orbit-segment"
          :data-active="active(action) || undefined" :data-tone="action.id" @click="activate(action, $event)">
          <svg viewBox="0 0 440 440" aria-hidden="true"><path :d="orbitSector(index, actions.length)" /></svg>
          <button type="button" class="orbit-action" :class="{ 'orbit-settings-trigger': action.id === 'settings' }"
            :style="{ '--orbit-x': position(orbitAngle(index, actions.length), 127).left, '--orbit-y': position(orbitAngle(index, actions.length), 127).top }" :aria-label="action.label" :aria-pressed="action.toggle ? active(action) : undefined"
            :aria-haspopup="action.id === 'characters' || action.id === 'watch' ? 'dialog' : undefined"
            :aria-expanded="action.id === 'characters' ? !!characterOpener : action.category ? category === action.category : undefined" :data-category-button="action.category || undefined">
            <ArchiveIcon :name="action.icon" /><span>{{ action.short }}</span>
          </button>
        </div>
        <div v-if="category && !compact" v-content-motion:fade="`${category}:${page}`" class="orbit-options-surface">
          <StudioTooltip v-for="(option, index) in visibleOptions" :key="`${category}-${option.id}`" anchor :content="option.label"
            class="orbit-option-tooltip" :style="{ '--orbit-x': position(-67.5 + index * 360 / 8, 193).left, '--orbit-y': position(-67.5 + index * 360 / 8, 193).top }">
          <button type="button" class="orbit-option" :data-value="option.id" :aria-label="option.label"
            :disabled="!controls?.ready || expressionBusy" @click="choose(option)">
            <ArchiveIcon :name="category === 'motions' ? 'spark' : 'happy'" />
            <span>{{ option.label }}</span>
          </button>
          </StudioTooltip>
        </div>
      </div>
      <section v-if="category" class="orbit-selection" :class="{ 'orbit-selection-compact': compact }" data-fluid-glass="regular" data-liquid-only v-glass-optics :aria-label="categoryLabel">
        <header>
          <button type="button" :aria-label="companionOrbitText('backQuickActions')" @click="category = null"><ArchiveIcon name="chevron-down" /></button>
          <strong>{{ categoryLabel }}</strong><span>{{ companionOrbitText('optionCount', { length: options.length }) }}</span>
        </header>
        <div v-if="compact" v-content-motion:fade="`${category}:${page}`" class="orbit-option-list">
          <button v-for="option in visibleOptions" :key="option.id" type="button" :data-value="option.id" :aria-label="option.label"
            :disabled="!controls?.ready || expressionBusy" @click="choose(option)">
            <ArchiveIcon :name="category === 'motions' ? 'spark' : 'happy'" /><span>{{ option.label }}</span>
          </button>
        </div>
        <p v-if="!controls?.ready" role="status">{{ controls?.hint || companionOrbitText('loadPortraitFirst') }}</p>
        <p v-else-if="!options.length">{{ companionOrbitText('noCategoryOptions', { categoryLabel }) }}</p>
        <p v-else-if="category === 'expressions' && options.some(option => option.id.startsWith('emotion:'))">{{ companionOrbitText('emotionDuration') }}</p>
        <footer v-if="pages > 1" class="orbit-pagination">
          <button class="btn btn-ghost btn-sm" type="button" :aria-label="companionOrbitText('previousPage')" :disabled="page === 0" @click="page--">{{ companionOrbitText('previousPage') }}</button>
          <span>{{ page + 1 }} / {{ pages }}</span>
          <button class="btn btn-ghost btn-sm" type="button" :aria-label="companionOrbitText('nextPage')" :disabled="page + 1 === pages" @click="page++">{{ companionOrbitText('nextPage') }}</button>
        </footer>
      </section>
      <p v-if="feedback || category === 'motions' && controls?.hint" class="orbit-feedback" data-fluid-glass="regular" data-liquid-only v-glass-optics role="status">{{ feedback || controls?.hint }}</p>
    </section>
  </FluidTransition>
  <AsyncPanel v-if="characterOpener" class="orbit-picker-loader" :loader="loadCharacterDialog" :label="companionOrbitText('characterList')">
    <template #default="{ component }">
      <component :is="component" :opener="characterOpener" :selected-id="characterId"
        @dismiss="characterOpener = null" @select="emit('character', $event)">
        <template #actions="{ close }">
          <button type="button" class="btn btn-ghost btn-sm" @click="close(() => emit('appearance'))"><ArchiveIcon name="model" />{{ companionCommonText('characterAppearance') }}</button>
        </template>
      </component>
    </template>
    <template #feedback="{ failed, retry }">
      <div class="orbit-picker-feedback" data-companion-interactive>
        <button v-if="failed" class="btn btn-ghost btn-sm" type="button" @click="retry">{{ companionOrbitText('reloadCharacters') }}</button>
        <span v-else role="status">{{ companionOrbitText('readingCharacters') }}</span>
      </div>
    </template>
  </AsyncPanel>
</template>

<script setup lang="ts">
import { companionCommonText } from '@/i18n/companionCommon'
import { companionOrbitText } from '@/i18n/companionOrbit'
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { useWindowSize } from '@vueuse/core'
import ArchiveIcon from './visual/ArchiveIcon.vue'
import FluidTransition from './visual/FluidTransition.vue'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'
import AsyncPanel from './ui/AsyncPanel.vue'
import StudioTooltip from './ui/StudioTooltip.vue'
import type { ArchiveIconName } from './visual/icons/types'
import '@/assets/css/companion-orbit.css'
import { loadCompanionDirectory } from '@/router/companionResources'

const props = defineProps<{
  open: boolean; characterId: string; pinned: boolean; watching: boolean
  controls?: { ready: boolean; motions: { id: string; label: string }[]; expressions: { id: string; label: string }[]; hint: string }
  setExpression?: (id: string) => Promise<boolean>
}>()
const emit = defineEmits<{
  close: []; settings: []; chat: []; atelier: []; watch: []; pin: []; move: []; hide: []; appearance: []
  character: [id: string]; motion: [id: string]
}>()
type Category = 'motions' | 'expressions'
interface Action { id: string; short: string; label: string; icon: ArchiveIconName; category?: Category; toggle?: boolean }
interface Option { id: string; label: string }
const root = ref<HTMLElement | null>(null)
const characterOpener = shallowRef<HTMLButtonElement | null>(null)
watch(() => props.open, open => { if (!open) characterOpener.value = null })
const { width, height } = useWindowSize()
const compact = computed(() => width.value < 460 || height.value < 580)
const size = computed(() => Math.max(180, Math.min(width.value - 24, height.value - 24, 440)))
const category = ref<Category | null>(null)
const page = ref(0)
let returnFocus: HTMLElement | null = null
watch(() => props.open, async value => {
  category.value = null; page.value = 0
  if (value) {
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    await nextTick()
    if (props.open) root.value?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
  } else if (root.value?.contains(document.activeElement)) {
    if (returnFocus?.isConnected && !root.value.contains(returnFocus)) returnFocus.focus({ preventScroll: true })
    else document.querySelector<HTMLElement>('.companion-page')?.focus({ preventScroll: true })
  }
}, { flush: 'sync', immediate: true })
watch(category, async (value, previous) => {
  page.value = 0
  await nextTick()
  if (!props.open || category.value !== value) return
  if (value && compact.value) root.value?.querySelector<HTMLButtonElement>('.orbit-selection button')?.focus({ preventScroll: true })
  else if (!value && previous) root.value?.querySelector<HTMLButtonElement>(`[data-category-button="${previous}"]`)?.focus({ preventScroll: true })
})
function key(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault(); event.stopPropagation()
    emit('close')
    return
  }
  if (!['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const buttons = [...(root.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || [])].filter(el => el.getClientRects().length)
  if (!buttons.length) return
  event.preventDefault(); event.stopPropagation()
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
  const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp'
  const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (backward ? -1 : 1) + buttons.length) % buttons.length
  buttons[index]?.focus({ preventScroll: true })
}
function orbitPoint(angle: number, radius: number) {
  const radians = angle * Math.PI / 180
  return { x: 220 + Math.cos(radians) * radius, y: 220 + Math.sin(radians) * radius }
}
/** A 60° opening above the character keeps tall models' faces clear. */
function orbitAngle(index: number, count: number) { return -60 + (index + .5) * 300 / count }
/** Rounded annular sectors; a fixed viewBox makes all eight targets scale together. */
function orbitSector(index: number, count: number) {
  const angle = orbitAngle(index, count), half = 150 / count - 2.25
  const start = angle - half, end = angle + half
  const outerStart = orbitPoint(start + 2, 162), outerEnd = orbitPoint(end - 2, 162)
  const cornerA = orbitPoint(end, 162), edgeA = orbitPoint(end, 155)
  const edgeB = orbitPoint(end, 99), cornerB = orbitPoint(end, 92), innerEnd = orbitPoint(end - 4, 92)
  const innerStart = orbitPoint(start + 4, 92), cornerC = orbitPoint(start, 92), edgeC = orbitPoint(start, 99)
  const edgeD = orbitPoint(start, 155), cornerD = orbitPoint(start, 162)
  const p = (point: { x: number; y: number }) => `${point.x.toFixed(2)} ${point.y.toFixed(2)}`
  return `M ${p(outerStart)} A 162 162 0 0 1 ${p(outerEnd)} Q ${p(cornerA)} ${p(edgeA)} L ${p(edgeB)} Q ${p(cornerB)} ${p(innerEnd)} A 92 92 0 0 0 ${p(innerStart)} Q ${p(cornerC)} ${p(edgeC)} L ${p(edgeD)} Q ${p(cornerD)} ${p(outerStart)} Z`
}
const feedbackText = shallowRef<() => string>()
const feedback = computed(() => feedbackText.value?.() ?? '')
const expressionBusy = ref(false)
let expressionTurn = 0
watch([() => props.characterId, () => props.open, category], () => { feedbackText.value = undefined; expressionBusy.value = false; expressionTurn++ })
const actions = computed<Action[]>(() => [
  { id: 'settings', short: companionCommonText('settings'), label: companionCommonText('settings'), icon: 'gear' },
  { id: 'chat', short: companionOrbitText('chat'), label: companionOrbitText('openChat'), icon: 'chat' },
  { id: 'atelier', short: companionOrbitText('studio'), label: companionCommonText('openStudio'), icon: 'palette' },
  { id: 'characters', short: companionCommonText('character'), label: companionCommonText('switchCompanion'), icon: 'character' },
  { id: 'expressions', short: companionOrbitText('expressions'), label: companionOrbitText('characterExpressions'), icon: 'happy', category: 'expressions' },
  { id: 'motions', short: companionOrbitText('motions'), label: companionOrbitText('interactiveMotions'), icon: 'spark', category: 'motions' },
  { id: 'pin', short: companionOrbitText('pin'), label: companionOrbitText('pinWindow'), icon: 'pin', toggle: true },
  { id: 'move', short: companionOrbitText('move'), label: companionOrbitText('moveCompanion'), icon: 'expand' },
  { id: 'watch', short: companionCommonText('screenWatch'), label: companionOrbitText('screenWatchSettings'), icon: 'eye' },
  { id: 'hide', short: companionOrbitText('hide'), label: companionOrbitText('hideCompanion'), icon: 'moon' },
])
const options = computed<Option[]>(() => category.value === 'motions' ? props.controls?.motions || []
  : props.controls?.expressions.length ? [{ id: '', label: companionOrbitText('restoreDefault') }, ...props.controls.expressions] : [])
const pages = computed(() => Math.max(1, Math.ceil(options.value.length / 8)))
const visibleOptions = computed(() => options.value.slice(page.value * 8, (page.value + 1) * 8))
const categoryLabel = computed(() => category.value === 'motions' ? companionOrbitText('interactiveMotions') : companionOrbitText('characterExpressions'))
watch(pages, count => { page.value = Math.min(page.value, count - 1) })
function position(angle: number, radius: number) {
  const point = orbitPoint(angle, radius)
  return { left: `${point.x / 4.4}%`, top: `${point.y / 4.4}%` }
}
function active(action: Action) {
  if (action.id === 'watch') return props.watching
  return action.category ? category.value === action.category : action.id === 'pin' && props.pinned
}
// The icon and painted sector share one click owner: a press/release crossing
// their boundary targets this ancestor. Child handlers would silently lose it.
function activate(action: Action, event: MouseEvent) {
  const button = (event.currentTarget as HTMLElement).querySelector<HTMLButtonElement>('button')
  button?.focus({ preventScroll: true })
  if (action.id === 'characters') { characterOpener.value = button; return }
  if (action.category) { category.value = category.value === action.category ? null : action.category; return }
  if (action.id === 'settings') emit('settings')
  else if (action.id === 'chat') emit('chat')
  else if (action.id === 'atelier') emit('atelier')
  else if (action.id === 'watch') emit('watch')
  else if (action.id === 'pin') emit('pin')
  else if (action.id === 'move') emit('move')
  else if (action.id === 'hide') { emit('hide'); emit('close') }
}
const loadCharacterDialog = async () => {
  const [dialog] = await Promise.all([import('./CompanionCharacterDialog.vue'), loadCompanionDirectory()])
  return dialog
}
async function choose(option: Option) {
  if (!props.controls?.ready) return
  if (category.value === 'motions') { feedbackText.value = undefined; emit('motion', option.id); return }
  if (!props.setExpression || expressionBusy.value) return
  expressionBusy.value = true
  const turn = ++expressionTurn
  try {
    const applied = await props.setExpression(option.id)
    if (turn === expressionTurn) feedbackText.value = () => applied ? companionOrbitText('switchedTo', { label: option.label }) : props.controls?.hint || companionOrbitText('expressionFailed')
  } catch { if (turn === expressionTurn) feedbackText.value = () => companionOrbitText('expressionUnavailable') }
  finally { if (turn === expressionTurn) expressionBusy.value = false }
}
</script>

<style scoped>
.orbit-options-surface { position:absolute; inset:0; pointer-events:none; }
.orbit-option-tooltip { position:absolute; left:var(--orbit-x); top:var(--orbit-y); transform:translate(-50%, -50%); pointer-events:auto; }
.orbit-option-tooltip :deep(.orbit-option) { position:relative; left:auto; top:auto; transform:none; }
.orbit-picker-loader { position:absolute; inset:auto 0 var(--s-3); z-index:var(--z-overlay); display:grid; justify-items:center; pointer-events:none; }
.orbit-picker-feedback { padding:var(--s-2) var(--s-3); border-radius:var(--r-md); background:var(--bg-surface); color:var(--text-primary); pointer-events:auto; }
</style>
