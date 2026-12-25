<script setup lang="ts">
import { asyncPanelText as t } from '@/i18n/asyncPanel'
import { onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch, type Component, type ShallowRef } from 'vue'
import { loadAsyncPanel, peekAsyncPanel, type AsyncPanelLoader } from '@/utils/asyncPanelCache'
import StudioOrbitSpinner from './StudioOrbitSpinner.vue'
import StudioPageSkeleton from './StudioPageSkeleton.vue'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'

const props = defineProps<{
  loader: AsyncPanelLoader
  label: string
  cacheKey?: string
  skeleton?: 'director' | 'gallery' | 'home' | 'form' | 'cards' | 'list' | 'inspector'
}>()
const initialComponent = peekAsyncPanel(props.loader, props.cacheKey)
const panel: ShallowRef<Component | null> = shallowRef(initialComponent)
const host = ref<HTMLElement | null>(null)
const loading = ref(false), failed = ref(false), retried = ref(false)
const showSpinner = ref(false)
const showFeedback = ref(false)
watch(loading, (pending, _, onCleanup) => {
  showSpinner.value = false
  showFeedback.value = false
  if (!pending) return
  const timer = setTimeout(() => {
    if (!active) return
    showFeedback.value = true
    if (!props.skeleton) showSpinner.value = true
  }, 180)
  onCleanup(() => clearTimeout(timer))
}, { flush: 'sync' })
let available: Component | null = initialComponent, active = true, disposed = false

async function load() {
  if (loading.value || panel.value || !active || disposed) return
  const cached = peekAsyncPanel(props.loader, props.cacheKey)
  if (cached) {
    available = cached
    panel.value = cached
    return
  }
  loading.value = true; failed.value = false
  try {
    const result = await loadAsyncPanel(props.loader, props.cacheKey)
    if (disposed) return
    available = result.default
    if (active) panel.value = available
  } catch { if (!disposed) failed.value = true }
  finally { if (!disposed) loading.value = false }
}
function retry() {
  if (loading.value || !failed.value || !active || disposed) return
  retried.value = true
  // Keep a keyboard retry on this region as its button becomes loading feedback.
  host.value?.focus({ preventScroll: true })
  void load()
}
function reload() { window.location.reload() }
onMounted(() => { if (!panel.value) void load() })
onActivated(() => {
  active = true
  if (available) panel.value = available
  else if (!failed.value) void load()
})
onDeactivated(() => { active = false; showSpinner.value = false; showFeedback.value = false })
onBeforeUnmount(() => { disposed = true })
</script>

<template>
  <div ref="host" class="async-panel" role="region" :aria-label="label" :aria-busy="loading" tabindex="-1">
    <div v-if="panel" class="async-panel-content"><slot :component="panel" /></div>
    <slot v-else name="feedback" :failed="failed" :retried="retried" :retry="retry" :reload="reload">
      <div class="async-panel-feedback-shell" :class="{ 'is-deferred': !failed && !showFeedback }">
        <StudioPageSkeleton v-if="!failed && skeleton" :variant="skeleton" :label="t('panelOpening', { name: label })" />
        <div v-else-if="failed" class="async-panel-feedback async-panel-failure">
          <ArchiveStatePanel compact kind="error" heading-level="h3" :title="t(retried ? 'panelReload' : 'panelLoadFailed', { name: label })">
            <button class="btn btn-primary" type="button" @click="retried ? reload() : retry()">{{ retried ? t('reloadApp') : t('retry') }}</button>
          </ArchiveStatePanel>
        </div>
        <div v-else class="async-panel-feedback">
          <p class="async-panel-loading" role="status"><span class="async-panel-spinner-slot" aria-hidden="true"><StudioOrbitSpinner v-if="showSpinner" /></span>{{ t('panelOpening', { name: label }) }}</p>
        </div>
      </div>
    </slot>
  </div>
</template>

<style scoped>
.async-panel { min-width:0; }
.async-panel:focus-visible { outline:none; box-shadow:var(--focus-shadow); border-radius:var(--r-md); }
.async-panel-feedback-shell { opacity:1; transition:opacity var(--motion-hover) var(--ease-out); }
.async-panel-feedback-shell.is-deferred { opacity:0; pointer-events:none; transition:none; }
:root[data-reduced-motion='true'] .async-panel-feedback-shell { transition:none; }
.async-panel-feedback { display:grid; align-content:center; justify-items:start; min-height:180px; gap:var(--s-3); padding:var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-surface); color:var(--text-primary); }
.async-panel-feedback p { margin:0; line-height:var(--lh-body); }
.async-panel-loading { display:flex; align-items:center; gap:var(--s-3); }
.async-panel-failure { justify-items:center; padding:var(--s-4); border:0; background:transparent; }
.async-panel-failure :deep(.archive-state-panel) { width:min(100%, 40rem); margin:0; }
.async-panel-spinner-slot { display:block; flex:none; inline-size:40px; block-size:40px; }
@media (forced-colors:active) { .async-panel:focus-visible { outline:2px solid Highlight; outline-offset:2px; box-shadow:none; } }
</style>

<style>
.async-panel > .async-panel-content {
  min-width:0;
  height:100%;
  opacity:1;
  translate:0 0;
  transition:opacity var(--motion-control) var(--ease-out), translate var(--motion-control) var(--ease-out);
}
@starting-style {
  .async-panel > .async-panel-content {
    opacity:0;
    translate:0 6px;
  }
}
@media (prefers-reduced-motion:reduce) {
  :root:not([data-motion='full']) .async-panel > .async-panel-content {
    translate:none;
    transition-duration:var(--motion-press);
  }
  @starting-style {
    :root:not([data-motion='full']) .async-panel > .async-panel-content {
      translate:none;
    }
  }
}
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .async-panel > .async-panel-content {
  translate:none;
  transition-duration:var(--motion-press);
}
@starting-style {
  :root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .async-panel > .async-panel-content {
    translate:none;
  }
}
</style>
