<script setup lang="ts">
import { defineAsyncComponent, onDeactivated, ref, shallowRef, useId, watch } from 'vue'
import { TooltipRoot, TooltipTrigger } from 'reka-ui'

const StudioTooltipContent = defineAsyncComponent(() => import('@/components/ui/StudioTooltipContent.vue'))
const props = defineProps<{ root: HTMLElement | null }>()
const anchor = shallowRef<HTMLElement>()
const text = ref('')
const id = useId()
let pointerFocus: EventTarget | null = null
let timer: ReturnType<typeof setTimeout> | undefined
let hideTimer: ReturnType<typeof setTimeout> | undefined
let described: HTMLElement | undefined
let observer: MutationObserver | undefined

function close() {
  clearTimeout(timer)
  clearTimeout(hideTimer)
  observer?.disconnect()
  observer = undefined
  if (described?.getAttribute('aria-describedby') === id) described.removeAttribute('aria-describedby')
  described = undefined
  anchor.value = undefined
  text.value = ''
}

function show(event: PointerEvent | FocusEvent) {
  const pointer = event instanceof PointerEvent
  if (pointer && event.pointerType === 'touch') return
  if (!pointer && event.target === pointerFocus) return
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-tag-hint]') : null
  if (!target) return
  if (target === anchor.value && pointer) {
    clearTimeout(hideTimer)
    return
  }
  const instant = !pointer || !!text.value
  close()
  anchor.value = target
  const update = () => {
    if (!target.isConnected || !target.dataset.tagHint || !props.root?.contains(target)) return close()
    text.value = target.dataset.tagHint
  }
  function open() {
    update()
    if (!text.value || !props.root) return
    described = target?.matches('button') ? target : target?.querySelector('button') ?? undefined
    described?.setAttribute('aria-describedby', id)
    observer = new MutationObserver(update)
    observer.observe(props.root, { subtree: true, childList: true, attributeFilter: ['data-tag-hint'] })
  }
  if (instant) open()
  else timer = setTimeout(open, 400)
}
function leave(event: PointerEvent | FocusEvent) {
  if (event.target instanceof Node && !anchor.value?.contains(event.target)) return
  if (event.relatedTarget instanceof Node && anchor.value?.contains(event.relatedTarget)) return
  // Bridge small gaps between tags without delaying keyboard dismissal.
  if (event instanceof PointerEvent && text.value) {
    clearTimeout(hideTimer)
    hideTimer = setTimeout(close, 150)
  } else close()
}
watch(() => props.root, (root, _, cleanup) => {
  if (!root) return
  const controller = new AbortController()
  const options = { signal: controller.signal }
  root.addEventListener('pointerover', show, options)
  root.addEventListener('pointerout', leave, options)
  root.addEventListener('focusin', show, options)
  root.addEventListener('focusout', leave, options)
  root.addEventListener('pointerdown', event => {
    close()
    pointerFocus = event.target instanceof Element ? event.target.closest('button') : null
  }, options)
  const resetPointer = () => { pointerFocus = null }
  root.addEventListener('keydown', resetPointer, options)
  root.addEventListener('pointercancel', resetPointer, options)
  root.addEventListener('click', resetPointer, options)
  const dialog = root.closest('dialog')
  const viewport = dialog ?? root
  viewport.addEventListener('scroll', event => {
    if (event.target instanceof Element && anchor.value && event.target.contains(anchor.value)) close()
  }, { ...options, capture: true })
  dialog?.addEventListener('close', close, options)
  cleanup(() => { controller.abort(); close() })
})
onDeactivated(close)
</script>

<template>
  <TooltipRoot v-if="anchor && text" :open="true" disable-hoverable-content @update:open="!$event && close()">
    <TooltipTrigger as="span" hidden :reference="anchor" />
    <span :id="id" hidden>{{ text }}</span>
    <StudioTooltipContent open :content="text" side="top" :target="anchor.closest('dialog') ?? undefined" />
  </TooltipRoot>
</template>
