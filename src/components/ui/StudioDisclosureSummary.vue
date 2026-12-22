<script setup lang="ts">
import { onActivated, onDeactivated, onMounted, onScopeDispose, ref } from 'vue'
import StudioToggleIcon from './StudioToggleIcon.vue'

const summary = ref<HTMLElement | null>(null)
const expanded = ref(false)
let details: HTMLDetailsElement | undefined
let styledDetails: HTMLDetailsElement | undefined
const syncOpen = () => { expanded.value = details?.open ?? false }
function start() {
  const parent = summary.value?.parentElement
  if (details || !(parent instanceof HTMLDetailsElement)) return
  // Style only the owning disclosure. A global :has() on ::details-content
  // makes Chromium recheck unrelated ancestors when virtual lists mount rows.
  if (styledDetails !== parent) {
    styledDetails?.removeAttribute('data-studio-disclosure')
    parent.setAttribute('data-studio-disclosure', '')
    styledDetails = parent
  }
  details = parent
  syncOpen()
  details.addEventListener('toggle', syncOpen)
}
function stop() { details?.removeEventListener('toggle', syncOpen); details = undefined }
onMounted(start)
onActivated(start)
onDeactivated(stop)
onScopeDispose(() => {
  stop()
  styledDetails?.removeAttribute('data-studio-disclosure')
  styledDetails = undefined
})
</script>

<template>
  <summary ref="summary" class="studio-disclosure-summary" data-spring-button><slot /><StudioToggleIcon :active="expanded" class="studio-disclosure-chevron" /></summary>
</template>

<style>
/* Keep native details state and each consumer's typography and spacing. */
:where(.studio-disclosure-summary) { display:flex; align-items:center; gap:var(--s-2); min-height:var(--control-height-sm); border-radius:var(--r-sm); overflow-wrap:anywhere; }
/* Lucian #044 · MIT (c) 2026 Seokwoooo. Native details and the shared content
   reveal retain focus and state; only the disclosure glyph changes pose. */
.studio-disclosure-summary > .studio-disclosure-chevron { width:16px; height:16px; flex-shrink:0; margin-inline-start:auto; color:inherit; }
@media (hover:hover) and (pointer:fine) {
  .studio-disclosure-summary:hover:not(:focus-visible) { color:var(--text-primary); }
}
/* Progressive-enhancement native disclosure reveal for all StudioDisclosureSummary
   accordions (Chromium/Edge 131+ WebView2); unsupported engines toggle cleanly. */
:where(details[data-studio-disclosure])::details-content {
  interpolate-size:allow-keywords;
  overflow:clip;
  contain:layout;
  opacity:1;
}
:where(details[data-studio-disclosure]:not([open]))::details-content {
  block-size:0;
  opacity:0;
}
@media (prefers-reduced-motion:no-preference) {
  :where(details[data-studio-disclosure])::details-content {
    transition:block-size var(--motion-control) var(--ease-out), opacity 180ms var(--ease-out), content-visibility var(--motion-control) allow-discrete;
  }
}
:root[data-motion='full'] :where(details[data-studio-disclosure])::details-content {
  transition:block-size var(--motion-control) var(--ease-out), opacity 180ms var(--ease-out), content-visibility var(--motion-control) allow-discrete;
}
:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) :where(details[data-studio-disclosure])::details-content {
  transition:none;
}
</style>
