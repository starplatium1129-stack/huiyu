<script setup lang="ts">
import {
  localizeBlueprintDescription,
  localizeBlueprintLocation,
  localizeBlueprintTitle,
  localizeOutfitName,
  localizeSceneCategory,
} from '@/i18n/dataDisplay'
import { popularPickersText as t } from '@/i18n/popularPickers'
import { computed, nextTick, ref, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import type { SceneBlueprint } from '@/utils/popularContent'
import { blueprintContext } from '@/utils/popularScenePresentation'

const props = defineProps<{
  pool: SceneBlueprint[]
  categories: string[]
  recommended: SceneBlueprint[]
  filtered: SceneBlueprint[]
  category: string
  showAll: boolean
  dataReady: boolean
  loading: boolean
  error: string
  selectedBlueprintId: string
  outfitNames?: Record<string, string>
}>()

const emit = defineEmits<{
  'update:category': [value: string]
  'update:showAll': [value: boolean]
  select: [blueprint: SceneBlueprint]
  rotate: []
  toggle: []
  retry: []
}>()
const picker = ref<HTMLElement | null>(null), results = ref<HTMLElement | null>(null)
function retry() {
  results.value?.focus({ preventScroll: true })
  emit('retry')
}
function outfitLabel(blueprint: SceneBlueprint): string {
  if (!blueprint.outfitId) return ''
  const fallback = props.outfitNames?.[blueprint.outfitId] || ''
  return localizeOutfitName(blueprint.characterId, blueprint.outfitId, fallback)
}
watch([() => props.dataReady, () => props.loading, () => props.error, () => props.pool], async () => {
  const region = results.value, origin = document.activeElement
  if (!(origin instanceof HTMLElement) || !region || !picker.value?.contains(origin)) return
  await nextTick()
  // A catalog refresh can remove the old card. Preserve any newer focus choice.
  if (region === results.value && region.isConnected && document.activeElement === document.body
    && (!origin.getClientRects().length || origin.matches(':disabled'))) region.focus({ preventScroll: true })
})

/** 分类计数从 pool 计算（与选择状态解耦）：全部最左、其余按数量降序、成人固定垫底独立色调。 */
const categoryChips = computed(() => {
  const chips = props.categories
    .filter(name => name !== '全部' && name !== 'all')
    .map(name => {
      const adult = name === '成人'
      return {
        id: name,
        label: adult ? t('adultCategory') : localizeSceneCategory(name),
        count: props.pool.filter(bp => (bp.adult ? '成人' : bp.category) === name).length,
        adult,
      }
    })
    .filter(chip => chip.count > 0)
  chips.sort((a, b) => (a.adult ? 1 : b.adult ? -1 : b.count - a.count))
  return [{ id: 'all', label: t('all'), count: props.pool.length, adult: false }, ...chips]
})
</script>

<template>
  <div ref="picker" class="blueprint-picker tw:contents">
    <div class="blueprint-cats tw:flex tw:gap-[6px] tw:flex-wrap" role="group" :aria-label="t('blueprintCategoriesAria')">
      <button v-for="chip in categoryChips" :key="chip.id"
        type="button" class="blueprint-cat-btn tw:inline-flex tw:items-center tw:gap-[5px] tw:rounded-pill tw:text-secondary tw:cursor-pointer"
        :class="{ active: props.category === chip.id, adult: chip.adult }"
        :aria-pressed="props.category === chip.id"
        :disabled="!props.dataReady || props.loading"
        @click="emit('update:category', chip.id === 'all' ? 'all' : chip.id)">
        <ArchiveIcon v-if="props.category === chip.id" name="success" class="blueprint-cat-check" /><span class="studio-control-label">{{ chip.label }}</span><em v-if="chip.count">{{ chip.count }}</em>
      </button>
    </div>
    <div class="blueprint-reco-head">
      <span v-if="!props.dataReady || props.loading" class="blueprint-reco-note"><i class="blueprint-reco-dot" aria-hidden="true" />{{ t('sceneSuggestions') }}</span>
      <span v-else class="blueprint-reco-note" role="status"><i class="blueprint-reco-dot" aria-hidden="true" />{{ props.showAll ? t('allScenesCount', { count: props.filtered.length }) : t('curatedCount', { count: props.recommended.length }) }}</span>
      <div class="blueprint-reco-actions" role="group" :aria-label="t('suggestionActionsAria')">
        <button v-if="!props.showAll" type="button" class="btn btn-quiet btn-sm blueprint-reco-btn" :disabled="!props.dataReady || props.loading" @click="emit('rotate')">
          <ArchiveIcon name="refresh" /><span>{{ t('rotateBatch') }}</span>
        </button>
        <button type="button" class="btn btn-quiet btn-sm blueprint-reco-btn blueprint-reco-btn--toggle" :disabled="!props.dataReady || props.loading" @click="emit('toggle')">
          {{ props.showAll ? t('collapseSuggestions') : t('viewAll') }}
        </button>
      </div>
    </div>
    <div ref="results" class="blueprint-results" tabindex="-1" role="region" :aria-label="t('currentCharSuggestionsAria')" :aria-busy="props.loading || (!props.dataReady && !props.error)">
      <div v-if="props.error" class="blueprint-feedback">
        <ArchiveIcon name="book" aria-hidden="true" />
        <div><strong>{{ t('suggestionsLoadFailed') }}</strong><p role="alert">{{ props.error }}</p></div>
        <button class="btn btn-ghost btn-sm" type="button" @click="retry">{{ t('reloadScenes') }}</button>
      </div>
      <div v-else-if="!props.dataReady || props.loading" class="scene-loading" role="status">{{ t('loadingSuggestions') }}</div>
      <div v-else-if="!props.filtered.length" class="scene-empty" role="status">{{ t('noMatchingSuggestions') }}</div>
      <div v-else v-content-motion:right="`${props.category}:${props.showAll}:${props.recommended[0]?.id}`" class="blueprint-list tw:flex tw:flex-col tw:gap-s-2 tw:p-s-1">
        <button v-for="blueprint in (props.showAll ? props.filtered : props.recommended)"
          :key="blueprint.id" type="button" data-control-motion class="blueprint-card tw:flex tw:flex-col tw:gap-s-2 tw:text-left tw:p-s-3 tw:cursor-pointer"
          :class="{ active: props.selectedBlueprintId === blueprint.id }"
          :data-adult="blueprint.adult ? 'true' : 'false'"
          :aria-pressed="props.selectedBlueprintId === blueprint.id"
          @click="emit('select', blueprint)">
          <span class="blueprint-card-head">
            <span class="blueprint-title">{{ localizeBlueprintTitle(blueprint.id, blueprint.title) }}</span>
            <span class="blueprint-badges">
              <span v-if="blueprint.adult" class="blueprint-rating-pill">R18</span>
              <span v-if="props.selectedBlueprintId === blueprint.id" class="blueprint-check-pill" aria-hidden="true"><ArchiveIcon name="success" class="blueprint-check" /></span>
            </span>
          </span>
          <span class="blueprint-desc">{{ localizeBlueprintDescription(blueprint.id, blueprint.description) }}</span>
          <span class="blueprint-meta">
            <span class="blueprint-tag">{{ localizeSceneCategory(blueprint.category) }}</span>
            <span v-if="outfitLabel(blueprint)" class="blueprint-tag blueprint-outfit"><ArchiveIcon name="wardrobe" class="blueprint-outfit-icon" aria-hidden="true" />{{ outfitLabel(blueprint) }}</span>
            <span v-if="blueprintContext(blueprint).source === 'location'" class="blueprint-tag">{{ localizeBlueprintLocation(blueprint.id, blueprintContext(blueprint).text) }}</span>
            <span class="blueprint-size">{{ blueprint.recommendedSize.replace('x', ' × ') }}</span>
          </span>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
@reference "../../assets/css/tailwind.css";
.blueprint-cats {
  margin: var(--s-2) 0 var(--s-2);
}
.blueprint-reco-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  margin: var(--s-1) 0 var(--s-2);
  padding: var(--s-1) 2px;
}
.blueprint-reco-note {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--text-secondary);
  font: 500 var(--fs-label-xs)/var(--lh-label) var(--font-sans);
  font-variant-numeric: tabular-nums;
}
.blueprint-reco-dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
  background: var(--character-accent, var(--accent));
}
.blueprint-reco-actions {
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
}
.blueprint-results { min-width:0; border-radius:var(--r-md); }
.blueprint-results:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.blueprint-feedback { display:grid; justify-items:start; gap:var(--s-3); padding:var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-xl); background:var(--bg-surface); color:var(--text-primary); overflow-wrap:anywhere; }
.blueprint-feedback > .archive-icon { width:24px; height:24px; color:var(--accent); }
.blueprint-feedback strong { font-size:var(--fs-label); }
.blueprint-feedback p { margin:var(--s-2) 0 0; color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:var(--lh-body); }
.blueprint-cat-btn {
  min-height: 30px;
  padding: 4px 10px;
  border: 1px solid var(--border-soft);
  background: var(--bg-surface);
  font: 600 var(--fs-label-xs)/1 var(--font-sans);
  transition: border-color var(--motion-hover), color var(--motion-hover), background var(--motion-hover), transform var(--motion-hover) var(--ease-out);
}
.blueprint-cat-check { width:13px; height:13px; color:var(--text-primary); flex:none; }
.blueprint-cat-btn em {
  @apply tw:not-italic;
  font: 600 var(--fs-mono-xs)/1 var(--font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--text-muted);
}
.blueprint-cat-btn:hover:not(:disabled) { border-color: var(--border-strong); color: var(--text-primary); background: var(--bg-elevated); }
.blueprint-cat-btn:focus-visible { outline: none; box-shadow: var(--focus-shadow); }
.blueprint-cat-btn.active,
.blueprint-cat-btn.adult.active {
  border-color: var(--border-strong);
  background: var(--bg-elevated);
  color: var(--text-primary);
  box-shadow: inset 0 1px 0 var(--glass-highlight), var(--shadow-sm);
}
.blueprint-cat-btn.active em,
.blueprint-cat-btn.adult.active em { color: var(--text-secondary); }
.blueprint-cat-btn.adult:not(.active) { border-color: var(--border-soft); }
.blueprint-cat-btn.adult:not(.active) em { color: var(--text-secondary); }
.blueprint-cat-btn.adult:not(.active):hover:not(:disabled) {
  border-color: var(--border-strong);
  color: var(--text-primary);
}
.blueprint-reco-btn {
  min-height: 28px;
  padding: 0 10px;
  gap: 5px;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font: 600 var(--fs-label-xs)/1 var(--font-sans);
  transition: border-color var(--motion-hover), color var(--motion-hover), background var(--motion-hover), transform var(--motion-hover) var(--ease-out);
}
.blueprint-reco-btn > .archive-icon { width: 12px; height: 12px; flex: none; }
.blueprint-reco-btn:hover:not(:disabled) { border-color: var(--border-strong); color: var(--text-primary); background: var(--bg-elevated); }
.blueprint-reco-btn:focus-visible { outline: none; box-shadow: var(--focus-shadow); }
.blueprint-picker :is(.blueprint-cat-btn,.blueprint-reco-btn):disabled, .blueprint-cat-btn:disabled em { color:var(--text-disabled); cursor:not-allowed; opacity:1; transform:none; }
.blueprint-card {
  position: relative;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-xl);
  background: var(--bg-surface);
  box-shadow: inset 0 1px 0 var(--glass-highlight);
  color: inherit;
  transition: transform var(--motion-hover) var(--ease-out), border-color var(--motion-hover) var(--ease-out), background var(--motion-hover) var(--ease-out);
}
.blueprint-card:focus-visible { outline: none; box-shadow: var(--focus-shadow); }
@media (hover:hover) and (pointer:fine) {
  .blueprint-card:hover:not(:focus-visible) {
    transform: translateY(-2px);
    border-color: var(--border-strong);
    box-shadow: inset 0 1px 0 var(--glass-highlight), var(--shadow-md);
  }
}
.blueprint-card.active,
.blueprint-card[data-adult="true"].active {
  border-color: var(--border-strong);
  background: var(--bg-elevated);
  box-shadow: inset 0 1px 0 var(--glass-highlight), var(--selection-shadow);
}
.blueprint-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s-2);
  width: 100%;
  min-width: 0;
}
.blueprint-title {
  color: var(--text-primary);
  font: 650 var(--fs-label)/1.35 var(--font-sans);
  letter-spacing: -.01em;
  overflow-wrap: anywhere;
}
.blueprint-badges {
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
  flex: none;
}
.blueprint-rating-pill {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  border: 1px solid var(--border-strong);
  border-radius: var(--r-pill);
  background: var(--bg-base);
  color: var(--text-secondary);
  font: 700 var(--fs-mono-xs)/1 var(--font-mono);
}
.blueprint-check-pill {
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border: 1px solid var(--border-strong);
  border-radius: 50%;
  background: var(--bg-surface);
}
.blueprint-check { width: 11px; height: 11px; color: var(--text-primary); }
.blueprint-desc {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  color: var(--text-secondary);
  font: 400 var(--fs-label-xs)/1.5 var(--font-sans);
}
.blueprint-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-1);
  width: 100%;
  padding-top: var(--s-2);
  border-top: 1px solid var(--border-soft);
}
.blueprint-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-sm);
  background: var(--bg-base);
  color: var(--text-secondary);
  font: 500 var(--fs-mono-xs)/1.3 var(--font-sans);
}
.blueprint-outfit { color: var(--text-secondary); }
.blueprint-outfit .blueprint-outfit-icon { width: 11px; height: 11px; flex-shrink: 0; }
.blueprint-size {
  margin-inline-start: auto;
  color: var(--text-muted);
  font: 600 var(--fs-mono-xs)/1.3 var(--font-mono);
  font-variant-numeric: tabular-nums;
}
@media (prefers-reduced-motion:reduce) { :root:not([data-motion='full']) :is(.blueprint-card,.blueprint-cat-btn,.blueprint-reco-btn) { transition:none; transform:none; } }
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) :is(.blueprint-card,.blueprint-cat-btn,.blueprint-reco-btn) { transition:none; transform:none; }
@media (forced-colors:active) {
  .blueprint-results:focus-visible { outline:2px solid Highlight; outline-offset:2px; box-shadow:none; }
  .blueprint-card.active { border-color:Highlight; outline:2px solid Highlight; outline-offset:-3px; }
}
</style>
