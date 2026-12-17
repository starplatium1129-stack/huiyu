<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from 'vue'
import type { StudioSelectOption } from './StudioSelect.vue'

const MeasuredVirtualRows = defineAsyncComponent(() => import('./MeasuredVirtualRows.vue'))

const props = defineProps<{ options: readonly StudioSelectOption[]; virtualize: boolean; selected: string | number; searchable: boolean }>()
const rows = ref<{ reveal(index: number): Promise<HTMLElement | null> } | null>(null)
const windowed = computed(() => props.virtualize && props.options.length > 16)
const id = (option: StudioSelectOption) => String(option.value)
let text = '', lastInput = 0, revision = 0
function focusSelection(root: HTMLElement) {
  if (props.searchable) return
  const generation = revision
  requestAnimationFrame(() => {
    if (generation !== revision || !root.isConnected || !root.closest('[role="listbox"][data-state="open"]')) return
    const item = root.querySelector<HTMLElement>('[role="option"][aria-selected="true"]:not([data-disabled])')
      ?? root.querySelector<HTMLElement>('[role="option"]:not([data-disabled])')
    if (!item) return
    // Reka's positioning pass can precede the first measured row. Bring only
    // this select viewport to its checked option, never the editor beneath it.
    const viewport = root.closest<HTMLElement>('.studio-select-viewport')
    if (viewport) {
      const a = item.getBoundingClientRect(), b = viewport.getBoundingClientRect()
      if (a.top < b.top) viewport.scrollTop += a.top - b.top
      else if (a.bottom > b.bottom) viewport.scrollTop += a.bottom - b.bottom
    }
    item.focus({ preventScroll: true })
  })
}
function navigate(event: KeyboardEvent) {
  if (!windowed.value || event.defaultPrevented || event.isComposing || event.keyCode === 229
    || event.ctrlKey || event.altKey || event.metaKey || !(event.target instanceof HTMLElement)
    || event.target.closest('input,textarea')) return
  const options = props.options
  const active = event.target.closest<HTMLElement>('[data-virtual-key]')?.dataset.virtualKey ?? String(props.selected)
  const origin = options.findIndex(item => id(item) === active)
  let next = -1
  if (['Home', 'End', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
    const step = event.key === 'End' || event.key === 'ArrowUp' ? -1 : 1
    const from = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : origin + step
    for (let i = from; i >= 0 && i < options.length; i += step) {
      if (!options[i]!.disabled) { next = i; break }
    }
    text = ''
  } else if (!props.searchable && event.key.length === 1 && (event.key !== ' ' || text && performance.now() - lastInput < 1000)) {
    const now = performance.now()
    text = (now - lastInput < 1000 ? text : '') + event.key.toLocaleLowerCase()
    lastInput = now
    const repeated = [...text].every(char => char === text[0])
    const prefix = repeated ? text[0]! : text
    for (let step = repeated ? 1 : 0, end = step + options.length; step < end; step++) {
      const i = (Math.max(0, origin) + step) % options.length, option = options[i]!
      if (!option.disabled && option.label.trim().toLocaleLowerCase().startsWith(prefix)) { next = i; break }
    }
  } else return
  event.preventDefault()
  event.stopPropagation()
  const generation = ++revision
  if (next >= 0) void rows.value?.reveal(next).then(cell => {
    if (generation === revision && cell?.isConnected) cell.querySelector<HTMLElement>('[role="option"]')?.focus({ preventScroll: true })
  })
}
defineExpose({ navigate })
</script>

<template>
  <MeasuredVirtualRows v-if="windowed" ref="rows" @ready="focusSelection" :items="options" :item-key="id" :estimate="36" :threshold="16" :keep-keys="[String(selected)]" v-slot="{ item, index }">
    <slot :option="item" :position="index + 1" :total="options.length" />
  </MeasuredVirtualRows>
  <template v-else v-for="option in options" :key="id(option)">
    <slot :option="option" :position="undefined" :total="undefined" />
  </template>
</template>
