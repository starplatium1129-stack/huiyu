<script setup lang="ts" generic="T">
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch, type ComponentPublicInstance } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { defaultRangeExtractor, useVirtualizer, useWindowVirtualizer, type Range } from '@tanstack/vue-virtual'

/** Render complete, measured rows rather than guessing individual card heights.
 * The owner's existing panel (or the page on narrow screens) keeps the scrollbar. */
const props = withDefaults(defineProps<{
  items: readonly T[]
  itemKey: (item: T) => string
  estimate: number
  threshold?: number
  keepKeys?: readonly string[]
  followEnd?: boolean
}>(), { threshold: 24 })
const emit = defineEmits<{ ready: [element: HTMLElement] }>()
const root = ref<HTMLElement | null>(null)
const host = shallowRef<HTMLElement | null>(null)
const ready = ref(false), width = ref(0), columns = ref(1), margin = ref(0), gap = ref(0)
const focused = ref<string | null>(null), requested = ref<string | null>(null)
const keys = computed(() => props.items.map(props.itemKey))
const count = computed(() => Math.ceil(props.items.length / columns.value))
const virtual = computed(() => props.items.length > props.threshold)
const rowKey = computed(() => {
  const ids = keys.value, n = columns.value
  return (index: number) => ids[index * n]!
})

function layout() {
  const el = root.value
  if (!el || !el.isConnected || !el.clientWidth) return
  const css = getComputedStyle(el)
  width.value = el.clientWidth
  gap.value = parseFloat(css.rowGap) || 0
  const min = parseFloat(css.getPropertyValue('--virtual-column-width'))
  const nextColumns = min > 0 ? Math.max(1, Math.floor((width.value + gap.value) / (min + gap.value))) : 1
  if (columns.value !== nextColumns) {
    const previous = document.activeElement
    const cell = previous instanceof HTMLElement ? previous.closest<HTMLElement>('[data-virtual-key]') : null
    const controls = 'button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href],[tabindex]'
    const ordinal = cell && el.contains(cell) ? Array.from(cell.querySelectorAll(controls)).indexOf(previous!) : -1
    columns.value = nextColumns
    if (cell && ordinal >= 0) void nextTick(() => {
      if (previous?.isConnected || document.activeElement !== document.body && document.activeElement !== el.closest('dialog')) return
      el.querySelector(`[data-virtual-key="${CSS.escape(cell.dataset.virtualKey!)}"]`)?.querySelectorAll<HTMLElement>(controls)[ordinal]?.focus({ preventScroll: true })
    })
  }
  let parent = el.parentElement
  while (parent && parent !== document.body && !/^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY)) parent = parent.parentElement
  host.value = parent && parent !== document.body ? parent : null
  const bound = el.getBoundingClientRect()
  margin.value = Math.round(host.value
    ? bound.top - host.value.getBoundingClientRect().top - host.value.clientTop + host.value.scrollTop
    : bound.top + window.scrollY)
}
const pins = computed(() => {
  const wanted = new Set([...(props.keepKeys || []), focused.value, requested.value])
  wanted.delete(null)
  const rows: number[] = []
  if (wanted.size) keys.value.forEach((id, index) => {
    if (!wanted.has(id)) return
    const row = Math.floor(index / columns.value)
    // Adjacent rows keep native Tab order when a focused control is scrolled out of sight.
    for (let i = Math.max(0, row - 1); i <= Math.min(count.value - 1, row + 1); i++) rows.push(i)
  })
  return rows
})
const options = computed(() => {
  const pinned = pins.value
  const estimate = props.estimate + gap.value
  return {
    count: count.value, scrollMargin: margin.value, gap: 0, overscan: 2,
    estimateSize: () => estimate, getItemKey: rowKey.value,
    rangeExtractor: (range: Range) => [...new Set([...defaultRangeExtractor(range), ...pinned])].sort((a, b) => a - b),
  }
})
const inner = useVirtualizer<HTMLElement, HTMLElement>(computed(() => ({
  ...options.value, enabled: ready.value && virtual.value && !!host.value, getScrollElement: () => host.value,
  initialOffset: () => host.value?.scrollTop ?? 0,
})))
const outer = useWindowVirtualizer<HTMLElement>(computed(() => ({
  ...options.value, enabled: ready.value && virtual.value && !host.value,
})))
// Read the adapter ref inside each consuming effect. A computed returning the
// same mutable Virtualizer would swallow its shallow-ref scroll notifications.
const engine = () => host.value ? inner.value : outer.value
watch([engine, () => props.followEnd], ([instance, following]) => {
  // While following, the chat's reader exclusively owns tail corrections.
  instance.shouldAdjustScrollPositionOnItemSizeChange = following ? () => false : undefined
}, { immediate: true })
const rows = computed(() => {
  const n = columns.value
  const positions = virtual.value ? engine().getVirtualItems()
    : Array.from({ length: count.value }, (_, index) => ({ index, start: 0, key: rowKey.value(index) }))
  return positions.map(({ index, start, key }) => ({ index, key: String(key), top: start - margin.value,
    cells: props.items.slice(index * n, (index + 1) * n) }))
})
let announced = false
watch(() => rows.value.length, length => {
  if (!announced && length && root.value) { announced = true; emit('ready', root.value) }
}, { flush: 'post' })
function measure(node: Element | ComponentPublicInstance | null) {
  if (virtual.value && node instanceof HTMLElement) engine().measureElement(node)
}
function didFocus(event: FocusEvent) {
  const target = event.target
  if (target instanceof HTMLElement) {
    focused.value = target.closest<HTMLElement>('[data-virtual-key]')?.dataset.virtualKey ?? null
    if (requested.value === focused.value) requested.value = null
  }
}
async function reveal(index: number) {
  const id = keys.value[index]
  if (id === undefined) return null
  if (virtual.value) {
    requested.value = id
    await nextTick()
    if (requested.value !== id) return null
  }
  const cell = root.value?.querySelector<HTMLElement>(`[data-virtual-key="${CSS.escape(id)}"]`) ?? null
  cell?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  return cell
}
useResizeObserver(() => [root.value, root.value?.parentElement, host.value], layout)
watch([width, columns], () => { if (virtual.value) engine().measure() }, { flush: 'post' })
watch(() => props.items, () => layout(), { flush: 'post' })
function activate() { ready.value = true; layout() }
onMounted(() => { activate(); window.addEventListener('resize', layout, { passive: true }) })
onActivated(activate)
onDeactivated(() => { ready.value = false })
onBeforeUnmount(() => { window.removeEventListener('resize', layout) })
defineExpose({ reveal })
</script>

<template>
  <div ref="root" class="measured-rows" :style="{ '--virtual-columns': columns, height: virtual ? engine().getTotalSize() + 'px' : undefined }"
    @focusin="didFocus">
    <div v-for="row in rows" :key="row.key" :ref="measure" :data-index="row.index" class="measured-row"
      :class="{ 'measured-row-window': virtual }"
      :style="{ paddingBottom: row.index + 1 === count ? '0px' : undefined, transform: virtual ? 'translateY(' + row.top + 'px)' : undefined }">
      <div v-for="(item, col) in row.cells" :key="itemKey(item)" :data-virtual-key="itemKey(item)" class="measured-cell">
        <slot :item="item" :index="row.index * columns + col" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.measured-rows { position:relative; min-width:0; row-gap:var(--virtual-gap,0px); overflow-anchor:none; }
.measured-row { display:grid; grid-template-columns:repeat(var(--virtual-columns,1), minmax(0,1fr)); gap:0 var(--virtual-gap,0px); padding-bottom:var(--virtual-gap,0px); min-width:0; }
.measured-cell { display:grid; min-width:0; }
.measured-row-window { position:absolute; inset:0 0 auto; }
</style>
