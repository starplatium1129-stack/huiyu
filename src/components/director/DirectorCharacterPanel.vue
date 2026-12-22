<template>
  <div class="panel step-panel" id="stepChar">
    <div class="panel-title">{{ panelText('character') }}</div>
    <div class="char-source studio-segments studio-segments--compact" data-fluid-glass role="group" :aria-label="panelText('source')">
      <AnimatedSelection />
      <button type="button" class="char-source-btn"
        :title="panelText('studio')"
        :aria-label="panelText('studio')"
        :aria-pressed="!pb.isPopular && !pb.isUnbound && pb.castLead?.source !== 'custom'" @click="selectStudio">
        <ArchiveIcon name="character" class="char-source-icon" />
        <span class="char-source-label studio-control-label">{{ panelText('studioTab') }}</span>
      </button>
      <button type="button" class="char-source-btn"
        :title="panelText('popular')"
        :aria-label="panelText('popular')"
        :aria-pressed="pb.isPopular"
        :aria-busy="popularSourceState === 'loading' || undefined"
        :aria-disabled="popularSourceState === 'loading' || undefined"
        @pointerenter="warmPopularSource"
        @focus="warmPopularSource"
        @click="$emit('selectSource', 'popular')">
        <ArchiveIcon name="spark" class="char-source-icon" />
        <span class="studio-control-label"><span class="char-source-label">{{ panelText('popularTab') }}</span></span>
      </button>
      <button type="button" class="char-source-btn"
        :title="panelText('unbound')"
        :aria-label="panelText('unbound')"
        :aria-pressed="pb.isUnbound" @click="$emit('selectSource', 'none')">
        <ArchiveIcon name="image" class="char-source-icon" />
        <span class="char-source-label studio-control-label">{{ panelText('unboundTab') }}</span>
      </button>
    </div>

    <p v-if="popularSourceState !== 'idle'" class="tw:text-secondary tw:text-body-sm" role="status">
      <template v-if="popularSourceState === 'loading'">{{ panelText('loading') }}</template>
      <template v-else-if="popularSourceState === 'failed'">{{ panelText('loadFailed') }}</template>
      <template v-else>{{ panelText('noneAvailable') }}</template>
    </p>
    <div v-if="pb.isUnbound" v-content-motion:[sourceMotionDir]="'none'" class="character-source-content">
      <p class="tw:text-secondary tw:text-body-sm">{{ panelText('freeCreation') }}</p>
    </div>
    <div v-else-if="!pb.isPopular && pb.cast.length <= 1 && pb.castLead?.source !== 'custom'" v-content-motion:[sourceMotionDir]="'studio'" class="character-source-content">
      <div class="char-row studio-character-gallery" role="group" :aria-label="panelText('studio')">
        <button v-for="c in charOptions" :key="c.id"
          class="char-btn studio-character-choice" type="button"
          :class="{ active: pb.char === c.id, 'studio-character-natsume': c.id === 'natsume' }"
          :aria-label="c.label"
          :aria-pressed="pb.char === c.id"
          @click="selectStudioCharacter(c.id)">
          <span class="studio-character-art" aria-hidden="true">
            <CharacterPortrait v-if="c.id !== 'natsume'" :src="characterArtEntry('nene')?.thumbnailUrl || neneShelfPortrait" fallback="/assets/characters/nene-portrait.webp" :name="panelText('neneShort')" />
            <CharacterPortrait v-if="c.id !== 'nene'" :src="characterArtEntry('natsume')?.thumbnailUrl || natsumeShelfPortrait" fallback="/assets/characters/natsume-portrait.webp" :name="panelText('natsumeShort')" />
          </span>
          <span class="studio-character-copy"><strong>{{ c.label }}</strong><small>{{ c.fullName }}</small></span>
          <Transition name="studio-character-check">
            <ArchiveIcon v-if="pb.char === c.id" name="success" class="studio-character-check" />
          </Transition>
        </button>
      </div>
      <p class="studio-traits-label">{{ panelText('traits') }}</p>
      <div class="traits-row">
        <button v-for="t in currentTraits" :key="t.tag"
          class="trait-chip"
          :class="{ active: pb.manualTags.has(t.tag) }"
          :aria-pressed="pb.manualTags.has(t.tag)"
          type="button"
          @click="pb.toggleManualTag(t.tag)"><span class="studio-control-label">{{ t.label }}</span></button>
      </div>
    </div>

    <div v-else-if="pb.isPopular && pb.cast.length <= 1" v-content-motion:[sourceMotionDir]="'popular'" class="character-source-content">
      <AsyncPanel :loader="loadPopularCharacterPicker" cache-key="director:popular-picker" :label="panelText('popular')" v-slot="{ component }">
      <component :is="component"
        v-model:search="popularSearch"
        :characters="pb.popularCharacters"
        :selected-character-id="pb.subject.kind === 'popular' ? pb.subject.characterId : ''"
        :selected-outfit-id="pb.subject.kind === 'popular' && !pb.outfitOverride ? pb.subject.outfitId : ''"
        @select="$emit('selectCharacter', $event)"
        @select-outfit="$emit('selectOutfit', $event)"
      />
      </AsyncPanel>
    </div>
    <DirectorCastRoster v-bind="{ engine, canvasSize, sizeManuallySet, customMossLayout }" />
  </div>
</template>

<script setup lang="ts">
import { drawingCastEditorText as panelText } from '@/i18n/drawingCastEditor'
import DirectorCastRoster from '@/components/director/DirectorCastRoster.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import neneShelfPortrait from '@/assets/illustrations/nene-portrait-384.webp'
import natsumeShelfPortrait from '@/assets/illustrations/natsume-portrait-384.webp'
import { characterArtEntry } from '@/platform/characterArtState'
import { computed, ref, watch } from 'vue'
import { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import CharacterPortrait from '@/components/library/CharacterPortrait.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import { loadAsyncPanel } from '@/utils/asyncPanelCache'
const loadPopularCharacterPicker = () => import('@/components/popular/PopularCharacterPicker.vue')
import type { PopularCharacter } from '@/utils/popularContent'

const props = defineProps<{
  engine: string
  canvasSize: string
  sizeManuallySet: boolean
  customMossLayout: boolean
  currentTraits: Array<{ tag: string; label: string }>
  popularSourceState: 'idle' | 'loading' | 'failed' | 'empty'
}>()

const emit = defineEmits<{
  selectSource: [source: 'studio' | 'popular' | 'none']
  selectCharacter: [character: PopularCharacter]
  selectOutfit: [outfitId: string]
}>()

const pb = usePromptBuilderStore()
const sourceKey = computed<'studio' | 'popular' | 'none'>(() => pb.isUnbound ? 'none' : pb.isPopular ? 'popular' : 'studio')
const sourceMotionDir = ref<'left' | 'right'>('right')
watch(sourceKey, (next, prev) => {
  const rank = { studio: 0, popular: 1, none: 2 } as const
  sourceMotionDir.value = rank[next] >= rank[prev] ? 'right' : 'left'
}, { flush: 'sync' })
let popularWarmed = false

// A studio scene needs neither the full catalog nor the picker until intent.
function warmPopularSource() {
  if (popularWarmed || props.popularSourceState !== 'idle') return
  popularWarmed = true
  void Promise.all([pb.loadPopularCatalog(), loadAsyncPanel(loadPopularCharacterPicker, 'director:popular-picker')])
    .catch(() => { popularWarmed = false })
}

function selectStudioCharacter(id: 'nene' | 'natsume') {
  if (props.popularSourceState !== 'idle') emit('selectSource', 'studio')
  const slot = pb.cast.findIndex(member => member.source === 'studio' && member.characterId === id)
  if (slot >= 0) pb.selectCastLead(slot)
  else pb.setChar(id)
}
const charOptions = computed(() => [
  { id: 'nene' as const, iconName: 'nene' as const, label: panelText('neneShort'), fullName: panelText('neneFull') },
  { id: 'natsume' as const, iconName: 'natsume' as const, label: panelText('natsumeShort'), fullName: panelText('natsumeFull') },
])
const popularSearch = ref('')

function selectStudio() {
  if (pb.castLead?.source === 'custom') pb.setChar('nene')
  else emit('selectSource', 'studio')
}
</script>

<style>
@reference "../../assets/css/tailwind.css";
  /* ============================================================
   DirectorCharacterPanel 面板样式 —— 随 defineAsyncComponent 组件懒加载
   （2026-08-27 P0 审计分产：自 director/panels.css 规则级切出，
    保留选择器层叠；基础声明由 Tailwind 工具类编译。此文件按需加载）
   ============================================================ */
  /* Character */
  .pb .char-row { @apply tw:flex tw:gap-s-3; }
  .pb .traits-row { @apply tw:flex tw:gap-s-2 tw:flex-wrap tw:mt-s-3; }
  .pb .trait-chip { padding: 3px var(--s-3); background: color-mix(in srgb, var(--bg-elevated) 88%, var(--accent-soft)); border: 1px solid color-mix(in srgb, var(--border-soft) 80%, var(--accent-soft)); @apply tw:rounded-pill; font:inherit; @apply tw:text-label-sm tw:text-primary tw:cursor-pointer; transition: border-color var(--motion-hover), color var(--motion-hover), background var(--motion-hover), transform var(--motion-press) var(--ease-out); }
  .pb .trait-chip:hover:not(:focus-visible) { @apply tw:border-strong tw:text-primary; background: transparent; box-shadow: none; }
  .pb .traits-row:empty { @apply tw:mt-0; }
  .pb .char-source { width:fit-content; max-width:100%; margin-bottom:var(--s-3); }
  .pb .char-source-btn { min-width:0; overflow:hidden; text-align:center; }
  .pb .char-source-label { white-space:normal; line-height:1.25; text-wrap:balance; overflow-wrap:anywhere; }
  .pb .char-source-btn > span { @apply tw:min-w-0; }
  .pb .char-source-icon {
    @apply tw:w-[16px] tw:h-[16px] tw:shrink-0;
    color: currentColor;
  }
  .pb .trait-chip.active {
    background:var(--bg-elevated); @apply tw:text-primary;
    box-shadow:var(--shadow-sm);
  }
  /* Narrow expert rails keep complete labels instead of a column of characters. */
  @container (max-width: 360px) {
    .pb .char-source { @apply tw:w-full; }
    .pb .char-source-btn { flex: 1 1 0; padding-inline: var(--s-2); }
    .pb .char-source-icon { @apply tw:hidden; }
  }

/* 肖像下方留出独立的名字页签，双人选项在同一行保留两位角色。 */
.pb .studio-character-gallery { @apply tw:grid; grid-template-columns:repeat(2,minmax(0,192px)); @apply tw:gap-s-2; }
.pb .char-btn.studio-character-choice { @apply tw:relative tw:flex tw:flex-col tw:items-stretch tw:p-0 tw:gap-0 tw:overflow-hidden tw:whitespace-normal tw:text-left; box-shadow:none; }
.pb .studio-character-art { @apply tw:flex tw:min-w-0; }
.pb .studio-character-art .character-portrait { @apply tw:w-full tw:h-auto; max-height:176px; aspect-ratio:1 / 1; border:0; border-radius:0; }
.pb .studio-character-art .character-portrait img { transform:none; object-position:center 18%; }
.pb .studio-character-copy { @apply tw:flex tw:flex-col tw:gap-s-1; padding:var(--s-2) var(--s-3); }
.pb .studio-character-copy strong { @apply tw:text-primary tw:text-body tw:leading-label; }
.pb .studio-character-copy small { @apply tw:text-secondary tw:text-body-sm tw:leading-label tw:font-normal; }
.pb .studio-character-check { @apply tw:absolute tw:top-s-2 tw:right-s-2 tw:w-[24px] tw:h-[24px] tw:p-[4px] tw:text-primary; background:var(--bg-surface); border:1px solid var(--border-strong); @apply tw:rounded-pill; }
.pb .studio-character-check-enter-active { transition:transform var(--motion-surface) var(--spring-soft),opacity var(--motion-control) var(--ease-out); }
.pb .studio-character-check-leave-active { transition:transform var(--motion-control) var(--ease-out),opacity var(--motion-control) var(--ease-out); }
.pb .studio-character-check-enter-from,.pb .studio-character-check-leave-to { opacity:0; transform:translateY(3px) scale(.72); }
.pb .studio-character-gallery:has(:focus-visible) .studio-character-check { transition:none; }
.pb .studio-character-choice:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.pb .char-btn.studio-character-choice { @apply tw:rounded-lg tw:border-soft; background:var(--bg-surface); transition:transform var(--motion-hover) var(--ease-out); }
.pb .char-btn.studio-character-choice.active { @apply tw:border-strong; box-shadow:var(--shadow-sm); }
.pb .studio-character-copy { padding-block:var(--s-3); }
@media (hover:hover) and (pointer:fine) {
  .pb .char-btn.studio-character-choice:hover:not(:focus-visible) { transform:translateY(-2px); box-shadow:var(--shadow-sm); }
}
@media (prefers-reduced-motion:reduce) {
  :root:not([data-motion='full']) .pb .char-btn.studio-character-choice { transition:none; transform:none; }
  :root:not([data-motion='full']) .pb .studio-character-check { transition:none; }
}
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .pb .studio-character-check { transition:none; }
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .pb .char-btn.studio-character-choice { transition:none; transform:none; }
.pb .studio-traits-label { margin:var(--s-4) 0 0; @apply tw:text-secondary tw:text-body-sm; }
.pb .studio-traits-label + .traits-row { @apply tw:mt-s-2; }
.pb .trait-chip { @apply tw:min-h-[32px] tw:text-body-sm; }
</style>
