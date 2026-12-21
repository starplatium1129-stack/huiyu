<template>
  <TabsRoot v-model="active" as="aside" :unmount-on-hide="false" id="drawing-inspector"
    class="director-inspector inspector-workbench" :aria-label="t('creationSettings')">
    <div class="inspector-heading"><strong><i class="workbench-heading-icon" aria-hidden="true"><ArchiveIcon name="gear" /></i>{{ t('drawingTools') }}</strong><span v-if="busy" role="status">{{ t('drawingBusy') }}</span></div>
    <TabsList class="workbench-tabs inspector-tabs" :aria-label="t('settingsTabs')">
      <AnimatedSelection variant="underline" />
      <TabsTrigger v-for="tab in tabs" :key="tab.id" :value="tab.id" as-child>
        <button :id="`inspector-tab-${tab.id}`" type="button" data-spring-button :aria-controls="`inspector-${tab.id}`" :title="t(tab.key)"
          @pointerenter="warmTab(tab.id)" @focus="warmTab(tab.id)">
          <span class="studio-control-label">{{ t(tab.key) }}</span><span v-if="tab.id === 'delivery' && queueCount" class="inspector-count">{{ queueCount }}</span>
        </button>
      </TabsTrigger>
    </TabsList>
    <!-- Each panel owns its scroll position. Mount on first visit/hover, then retain drafts and running tools. -->
    <template v-for="tab in tabs" :key="tab.id">
      <section v-if="visited.has(tab.id) || warmed.has(tab.id)" v-show="active === tab.id"
        role="tabpanel" data-orientation="horizontal" :data-state="active === tab.id ? 'active' : 'inactive'"
        v-content-motion:up="active === tab.id" :id="`inspector-${tab.id}`" :data-panel="tab.id"
        class="inspector-scroll inspector-section" :aria-labelledby="`inspector-tab-${tab.id}`" tabindex="0">
        <DeferredPanel :active="visible && active === tab.id" :warm="visible && warmed.has(tab.id)"><slot :name="tab.id" /></DeferredPanel>
      </section>
    </template>
    <slot name="actions" />
  </TabsRoot>
</template>

<script setup lang="ts">
import { drawingText as t } from '@/i18n/drawing'
import { nextTick, reactive, ref, watch } from 'vue'
import { TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import DeferredPanel from './DeferredPanel.vue'
import AnimatedSelection from '../visual/AnimatedSelection.vue'
import ArchiveIcon from '../visual/ArchiveIcon.vue'

const props = defineProps<{ queueCount: number; busy: boolean; visible: boolean }>()
const emit = defineEmits<{ prefetch: [section: string] }>()
const tabs = [
  { id: 'render', key: 'renderTab' }, { id: 'image', key: 'imageTab' },
  { id: 'prompt', key: 'promptTab' }, { id: 'delivery', key: 'tasksTab' },
] as const
const active = ref('render')
const visited = reactive(new Set<string>([active.value]))
const warmed = reactive(new Set<string>())
watch(active, value => { visited.add(value) }, { flush: 'sync' })
function warmTab(section: string) {
  emit('prefetch', section)
  if (props.visible && section !== active.value) warmed.add(section)
}

async function selectSection(section: string, scrollToStart = false) {
  if (!tabs.some(tab => tab.id === section)) return
  active.value = section
  await nextTick()
  if (scrollToStart) document.getElementById(`inspector-${section}`)?.scrollTo({ top: 0, behavior: 'instant' })
  const button = document.getElementById(`inspector-tab-${section}`)
  button?.focus({ preventScroll: true })
  const bounds = button?.getBoundingClientRect()
  if (bounds && (bounds.top < 0 || bounds.bottom > innerHeight)) button?.scrollIntoView({ block: 'nearest' })
}
defineExpose({ selectSection })
</script>

<style>
@reference "../../assets/css/tailwind.css";
/* Panel internals: fixed headings, scrollable content, and readable controls.
   layout.css owns viewport allocation and all outer column placement. */
.pb .inspector-section { @apply tw:flex tw:flex-col tw:gap-s-4 tw:min-w-0; }
.pb .inspector-heading { @apply tw:flex tw:items-center tw:justify-between tw:gap-s-2 tw:p-s-4; background:var(--bg-surface); }
.pb .inspector-heading strong { @apply tw:text-body; letter-spacing: .04em; }
.pb .inspector-heading span { @apply tw:text-label tw:text-muted; }
.pb .inspector-section > * { @apply tw:shrink-0; }
.pb .director-inspector .result-frame { @apply tw:m-0; }
.pb .director-inspector #stepResult { @apply tw:min-h-0; }
.pb .material-content { scroll-padding-block:var(--s-2); }
.pb[data-director-mode="basic"] .inspector-scroll { @apply tw:flex tw:flex-col tw:gap-s-4; }
.pb[data-director-mode="basic"] .inspector-section { @apply tw:shrink-0; }
.pb[data-director-mode] .director-inspector { border: 1px solid var(--border-soft); @apply tw:rounded-xl; background: var(--bg-surface); @apply tw:overflow-hidden; }
.pb[data-director-mode] .inspector-scroll { @apply tw:p-s-4 tw:overflow-y-auto; scrollbar-width: thin; overscroll-behavior: contain; @apply tw:min-h-0; }
.pb[data-director-mode="pro"] .director-inspector .panel,
.pb[data-director-mode="pro"] .director-inspector .result-frame { border: 0; box-shadow: none; background: transparent; @apply tw:p-0; }
@media (min-width: 1024px) {
  .pb[data-director-mode] .director-inspector { @apply tw:flex tw:flex-col; }
  .pb.journal-workspace[data-director-mode] .inspector-heading,
  .pb.journal-workspace[data-director-mode] .inspector-tabs { @apply tw:shrink-0; }
  .pb.journal-workspace[data-director-mode] .stage-placeholder { @apply tw:min-h-0 tw:h-full; max-height: none; }
  .pb.journal-workspace[data-director-mode] .result-image-wrap { @apply tw:h-full tw:flex tw:flex-col tw:overflow-hidden; }
  .pb.journal-workspace[data-director-mode] .result-image { flex: 1; @apply tw:w-full tw:min-h-0; max-height: none; @apply tw:object-contain; }
  .pb.journal-workspace[data-director-mode] .result-image-actions { @apply tw:shrink-0; }
  .pb.journal-workspace[data-director-mode] .material-drawer { @apply tw:flex tw:flex-col; flex: 1; @apply tw:min-h-0; }
  .pb.journal-workspace[data-director-mode] .material-heading,
  .pb.journal-workspace[data-director-mode] .material-switch { @apply tw:shrink-0; }
  .pb.journal-workspace[data-director-mode] .material-content { flex: 1; @apply tw:min-h-0 tw:overflow-y-auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-gutter: stable; }
}
/* Stacked rails use one bounded reading area for fields, filters and results. */
@media (max-width: 1023px) {
  .pb.journal-workspace .material-content { @apply tw:max-h-[420px] tw:overflow-y-auto; }
}

/* Internal allocation only; layout.css and useDirectorLayout own the canvas and rail widths. */
.pb[data-director-mode] .inspector-workbench { display:flex; flex-direction:column; }
.pb .inspector-workbench .inspector-heading { padding:var(--s-3) var(--s-4); }
.pb .inspector-workbench .inspector-scroll:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.pb .inspector-count { font:600 var(--fs-label-xs)/var(--lh-label) var(--font-sans); }
.pb[data-director-mode] .inspector-workbench .inspector-scroll {
  flex:1 1 auto; gap:var(--s-4); min-height:0; padding:var(--s-4); scrollbar-gutter:stable; scroll-padding-block:var(--s-3);
}
.pb .inspector-workbench .panel,
.pb .inspector-workbench .result-frame { padding:0; border:0; background:transparent; box-shadow:none; }
.pb .inspector-workbench .panel-title { margin-bottom:var(--s-2); }
.pb .inspector-workbench .artist-style-picker { border:0; }
.pb .inspector-workbench .artist-picker-trigger { padding:var(--s-2) 0; gap:var(--s-2); }
.pb .inspector-workbench .artist-summary-right { width:auto; flex:1; }
.pb .inspector-workbench .artist-summary-right strong { text-align:right; }
.pb .inspector-actions { flex-shrink:0; border-top:1px solid var(--border-soft); }

/* All inspector tabs share native disclosure geometry, independent of lazy panels. */
.pb .inspector-workbench .inspector-route { padding:var(--s-3) 0; border-top:1px solid var(--border-soft); color:var(--text-secondary); font-size:var(--fs-label); }
.pb .inspector-workbench .inspector-route > summary { justify-content:space-between; min-height:var(--control-height); padding:0 var(--s-1); margin-inline:calc(-1 * var(--s-1)); border:0; border-radius:var(--r-sm); background:transparent; list-style:none; cursor:pointer; }
.pb .inspector-workbench .inspector-route > summary::-webkit-details-marker { display:none; }
.pb .inspector-workbench .inspector-route[open] > summary { color:var(--text-primary); }
.pb .inspector-workbench .inspector-route > summary:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
@media (hover:hover) and (pointer:fine) { .pb .inspector-workbench .inspector-route > summary:hover { color:var(--text-primary); } }

@media (forced-colors:active) {
  .pb .inspector-workbench .inspector-tabs button[data-state="active"] { border-color:Highlight; color:Highlight; }
  .pb .inspector-workbench .inspector-route > summary:focus-visible { outline:2px solid Highlight; outline-offset:2px; box-shadow:none; }
}
</style>
