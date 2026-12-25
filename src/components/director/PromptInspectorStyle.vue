<template>
  <div ref="host" class="inspector-artist-entry" :class="{ 'is-pro': pb.directorMode === 'pro' }" role="region" :aria-label="panelText('artistStyle')" tabindex="-1">
    <AsyncPanel v-if="pb.directorMode === 'pro'" :loader="loadArtistStyles" :label="panelText('artistStyle')" v-slot="{ component }">
        <component :is="component"
          :selected="pb.artistStyleIds"
          :engine="engine || drawEngine"
          :curated-artist-styles="pb.currentCuratedArtistStyles"
          @update:selected="selectArtists"
          @limit-reached="onArtistLimitReached"
        />
    </AsyncPanel>
    <button v-else class="inspector-artist-basic-trigger" type="button" data-control-motion @click="enterExpert">
      <span class="inspector-artist-basic-title"><ArchiveIcon name="palette" /><span>{{ panelText('artistStyle') }}</span></span>
      <span class="inspector-artist-basic-action"><span>{{ pb.artistStyleIds.length ? panelText('artistsSelected', { count: pb.artistStyleIds.length }) : panelText('chooseExpert') }}</span><ArchiveIcon name="chevron-down" /></span>
    </button>
    <div class="inspector-era-field">
      <div class="inspector-era-row">
        <label :for="eraId" class="inspector-era-label">{{ panelText('era') }}</label>
        <StudioSelect :id="eraId" size="sm" :label="panelText('era')" :model-value="drawingStyleEra"
          :options="eraOptions" @update:model-value="onEraChange" />
      </div>
      <small v-if="activeEra.stripNegative?.length" class="inspector-era-hint">{{ panelText('retroHelp') }}</small>
      <div class="inspector-atmosphere-row" role="group" :aria-label="panelText('enhance')">
        <span class="inspector-era-label">{{ panelText('atmosphere') }}</span>
        <div class="inspector-atmosphere-chips">
          <StudioTooltip v-for="boost in atmosphereBoosts" :key="boost.id" :content="boost.tip" anchor>
            <button
              type="button"
              class="inspector-atmosphere-chip"
              :class="{ 'is-active': drawingAtmosphereBoosts.includes(boost.id) }"
              :aria-pressed="drawingAtmosphereBoosts.includes(boost.id)"
              @click="toggleAtmosphereBoost(boost.id)"
            >
              {{ boost.label }}
            </button>
          </StudioTooltip>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { drawingInspectorText as panelText } from '@/i18n/drawingInspector'
import { drawingToolsText as toolsText, type DrawingToolsMessageKey } from '@/i18n/drawingTools'
import { computed, ref, useId } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import { ATMOSPHERE_BOOSTS, STYLE_ERAS } from '@/config/promptConstants'
import {
  drawingAtmosphereBoosts, drawingStyleEra, findStyleEra,
  setDrawingStyleEra, toggleAtmosphereBoost,
} from '@/storage/styleEra'
import type { PromptStyleBindings } from '@/composables/prompt/promptPanelBindings'
const loadArtistStyles = () => import('@/components/ArtistStylePicker.vue')
const host = ref<HTMLElement | null>(null)
const eraId = useId()
const eraLabelKeys: Record<string, DrawingToolsMessageKey> = {
  '': 'eraDefault',
  modern: 'eraModern',
  '2010s': 'era2010s',
  '2000s': 'era2000s',
  '1990s': 'era1990s',
}
const eraOptions = computed(() => STYLE_ERAS.map(item => ({
  value: item.id,
  label: eraLabelKeys[item.id] ? toolsText(eraLabelKeys[item.id]) : item.name,
})))
const atmosphereBoostKeys: Record<typeof ATMOSPHERE_BOOSTS[number]['id'], { label: DrawingToolsMessageKey; tip: DrawingToolsMessageKey }> = {
  blurred_bg: { label: 'atmosphereBlurredLabel', tip: 'atmosphereBlurredTip' },
  photo_bg: { label: 'atmospherePhotoLabel', tip: 'atmospherePhotoTip' },
}
const atmosphereBoosts = computed(() => ATMOSPHERE_BOOSTS.map(boost => ({
  id: boost.id,
  label: toolsText(atmosphereBoostKeys[boost.id].label),
  tip: toolsText(atmosphereBoostKeys[boost.id].tip),
})))
const activeEra = computed(() => findStyleEra(drawingStyleEra.value))
function onEraChange(value: string | number) {
  setDrawingStyleEra(String(value))
}

const props = defineProps<{ bindings: PromptStyleBindings; engine?: 'moss' }>()
const { pb, drawEngine, onArtistLimitReached } = props.bindings
function enterExpert(event: MouseEvent) {
  if (document.activeElement === event.currentTarget) host.value?.focus({ preventScroll: true })
  pb.directorMode = 'pro'
}
function selectArtists(ids: string[]) {
  pb.setArtistStyleIds(ids)
}
</script>

<style scoped>
.inspector-artist-entry { display:grid; gap:var(--s-2); min-width:0; }
.inspector-era-field { display:grid; gap:var(--s-2); padding-top:var(--s-2); border-top:1px solid var(--border-soft); }
.inspector-era-row { display:grid; grid-template-columns:auto minmax(0, 1fr); align-items:center; gap:var(--s-2); }
.inspector-era-label { color:var(--text-secondary); font:600 var(--fs-label)/var(--lh-label) var(--font-sans); white-space:nowrap; }
.inspector-era-hint { color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-label); }
.inspector-atmosphere-row { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); flex-wrap:wrap; }
.inspector-atmosphere-chips { display:flex; align-items:center; gap:var(--s-1); flex-wrap:wrap; }
.inspector-atmosphere-chip {
  min-height:28px; padding:2px var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-pill);
  background:var(--bg-surface); color:var(--text-secondary); font:500 var(--fs-label-xs)/var(--lh-label) var(--font-sans);
  cursor:pointer; transition:border-color 140ms ease, background-color 140ms ease, color 140ms ease;
}
.inspector-atmosphere-chip.is-active {
  border-color:var(--accent); background:var(--accent-soft, var(--bg-elevated)); color:var(--accent); font-weight:600;
}
.inspector-atmosphere-chip:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
@media (hover:hover) and (pointer:fine) { .inspector-atmosphere-chip:hover { border-color:var(--border-strong); color:var(--text-primary); } }
.inspector-artist-entry.is-pro,.inspector-artist-entry :deep(.async-panel-feedback) { min-height:var(--control-height); }
.inspector-artist-entry :deep(.async-panel-feedback) { padding:var(--s-2); }
.inspector-artist-entry :deep(.async-panel-failure) { min-height:0; padding:0; }
.inspector-artist-entry :deep(.async-panel-failure .archive-state-panel) { min-height:0; margin:0; padding:var(--s-2); }
.inspector-artist-entry :deep(.async-panel-failure .archive-state-mark) { display:none; }
.inspector-artist-entry :deep(.studio-orbit-spinner) { width:24px; height:24px; }
.inspector-artist-basic-trigger { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); width:100%; min-height:var(--control-height); padding:var(--s-2) 0; border:0; border-radius:var(--r-md); background:transparent; color:var(--text-primary); font:600 var(--fs-label)/var(--lh-label) var(--font-sans); cursor:pointer; }
.inspector-artist-basic-title { display:inline-flex; align-items:center; gap:var(--s-2); }
.inspector-artist-basic-title .archive-icon { width:16px; height:16px; color:var(--accent); }
.inspector-artist-basic-action { display:inline-flex; align-items:center; gap:var(--s-1); color:var(--text-secondary); font-weight:400; }
.inspector-artist-basic-action .archive-icon { width:15px; height:15px; transform:rotate(-90deg); }
.inspector-artist-basic-trigger:focus-visible,.inspector-artist-entry:focus-visible { outline:none; border-radius:var(--r-md); box-shadow:var(--focus-shadow); }
@media (hover:hover) and (pointer:fine) { .inspector-artist-basic-trigger:hover { color:var(--accent); } }
@media (forced-colors:active) { .inspector-artist-basic-trigger:focus-visible,.inspector-artist-entry:focus-visible { outline:2px solid Highlight; box-shadow:none; } }
</style>
