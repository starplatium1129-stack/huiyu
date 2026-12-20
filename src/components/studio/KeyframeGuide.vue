<template>
  <fieldset ref="section" class="studio-keyframe-guide" tabindex="-1" :disabled="locked">
    <legend class="sr-only">{{ guidedFramesText('title') }}</legend>
    <div class="studio-guide-modes" role="group" :aria-label="guidedFramesText('mode')">
      <button
        v-for="mode in modes"
        :key="mode.value"
        type="button"
        class="studio-guide-mode"
        :aria-pressed="guide.mode === mode.value"
        data-spring-button
        @click="tools.update({ mode: mode.value })"
      >
        <ArchiveIcon :name="mode.icon" />
        <span>{{ mode.label }}</span>
        <ArchiveIcon name="success" class="studio-guide-check" />
      </button>
    </div>
    <div class="studio-guide-selection">
      <StudioAssetThumb v-if="character" :version="character" />
      <div>
        <label :for="prefix + '-character'">{{ guidedFramesText('character') }}</label>
        <StudioSelect
          :id="prefix + '-character'"
          :model-value="guide.characterVersionId"
          :options="characters"
          :disabled="locked || !characters.length"
          :placeholder="guidedFramesText('selectPortrait')"
          searchable
          @update:model-value="tools.update({ characterVersionId: String($event) })"
        />
      </div>
      <button v-if="!characters.length" type="button" class="btn btn-ghost btn-sm" :disabled="importing" @click="$emit('import', 'character')">{{ guidedFramesText('importPortrait') }}</button>
    </div>
    <template v-if="character && guide.mode === 'outfit'">
      <KeyframeTagChoices
        v-if="characterOutfits.length"
        :label="guidedFramesText('wardrobe')"
        :tags="characterOutfits"
        :selected="guide.outfitIds"
        :limit="4"
        :disabled="locked"
        @toggle="toggle('outfitIds', $event)"
      />
      <div v-if="wardrobeError" class="studio-actions">
        <p class="studio-caption" role="status">{{ wardrobeError }}</p>
        <button type="button" class="btn btn-ghost btn-sm" :disabled="wardrobeLoading" @click="tools.loadWardrobe">{{ guidedFramesText('reloadWardrobe') }}</button>
      </div>
      <KeyframeTagChoices :label="guidedFramesText('generalWardrobe')" :tags="universal" :selected="guide.outfitIds" :limit="4" :disabled="locked" @toggle="toggle('outfitIds', $event)" />
      <details class="studio-guide-parts">
        <StudioDisclosureSummary>{{ guidedFramesText('combine') }}</StudioDisclosureSummary>
        <div data-disclosure-content>
          <KeyframeTagChoices :label="guidedFramesText('pieces')" :tags="clothingParts" :selected="guide.partIds" :limit="4" :disabled="locked" @toggle="toggle('partIds', $event)" />
        </div>
      </details>
    </template>
    <div v-if="character && (guide.mode === 'difference' || guide.mode === 'scene')" class="studio-guide-selection">
      <StudioAssetThumb v-if="look" :version="look" />
      <div>
        <label :for="prefix + '-look'">{{ guidedFramesText('look') }}</label>
        <StudioSelect
          :id="prefix + '-look'"
          :model-value="guide.lookVersionId"
          :options="looks"
          :disabled="locked"
          searchable
          @update:model-value="tools.update({ lookVersionId: String($event) })"
        />
      </div>
    </div>
    <template v-if="character && guide.mode === 'difference'">
      <div class="studio-segments studio-segments--compact" role="group" :aria-label="guidedFramesText('variation')">
        <AnimatedSelection />
        <button type="button" :aria-pressed="guide.difference === 'expression'" @click="setDifference('expression')">{{ guidedFramesText('expression') }}</button>
        <button type="button" :aria-pressed="guide.difference === 'pose'" @click="setDifference('pose')">{{ guidedFramesText('action') }}</button>
      </div>
      <KeyframeTagChoices :label="guide.difference === 'expression' ? guidedFramesText('expression') : guidedFramesText('action')" :tags="differences"
        :selected="guide.differenceIds" :limit="4" :disabled="locked" @toggle="toggle('differenceIds', $event)" />
    </template>
    <template v-if="character && guide.mode === 'scene'">
      <div class="studio-guide-selection">
        <div>
          <label :for="prefix + '-scene'">{{ guidedFramesText('scene') }}</label>
          <StudioSelect :id="prefix + '-scene'" :model-value="guide.scene" :groups="sceneGroups" :disabled="locked"
            :placeholder="guidedFramesText('selectScene')" searchable @update:model-value="tools.update({ scene: String($event) })" />
        </div>
        <button type="button" class="btn btn-ghost btn-sm" :disabled="importing" @click="$emit('import', 'scene')">{{ guidedFramesText('importScene') }}</button>
      </div>
      <KeyframeTagChoices :label="guidedFramesText('composition')" :tags="framingTags" :selected="guide.framingIds" :limit="4" :disabled="locked" @toggle="toggle('framingIds', $event)" />
    </template>
    <div v-if="character && guide.mode === 'neutral' && anchor" class="studio-guide-selection">
      <StudioAssetThumb :version="anchor" />
      <button type="button" class="btn btn-ghost btn-sm" @click="tools.update({ mode: 'outfit' })">{{ guidedFramesText('start') }}</button>
    </div>
  </fieldset>
</template>

<script setup lang="ts">
import { guidedFramesText } from '@/i18n/guidedFrames'

import { ref, useId } from 'vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioAssetThumb from './StudioAssetThumb.vue'
import KeyframeTagChoices from './KeyframeTagChoices.vue'
import { clothingParts, framingTags } from './keyframePresets'
import type { KeyframeGuideDraft } from './keyframeDraft'
import type { useGuidedKeyframes } from './useGuidedKeyframes'

const props = defineProps<{
  tools: ReturnType<typeof useGuidedKeyframes>
  locked: boolean
  importing: boolean
}>()
defineEmits<{ import: [kind: 'character' | 'scene'] }>()
const { guide, characters, character, anchor, looks, look, sceneGroups, differences, universal, characterOutfits, wardrobeLoading, wardrobeError } = props.tools
const prefix = useId()
const section = ref<HTMLFieldSetElement>()
const modes = [
  { value: 'outfit', get label() { return guidedFramesText('change') }, icon: 'wardrobe' },
  { value: 'difference', get label() { return guidedFramesText('expressionAction') }, icon: 'happy' },
  { value: 'scene', get label() { return guidedFramesText('shoot') }, icon: 'scene' },
  { value: 'neutral', get label() { return guidedFramesText('clean') }, icon: 'broom' },
] as const

function setDifference(difference: KeyframeGuideDraft['difference']) {
  if (difference !== guide.value.difference) props.tools.update({ difference, differenceIds: [] })
}
function toggle(key: 'outfitIds' | 'partIds' | 'differenceIds' | 'framingIds', id: string) {
  const current = guide.value[key]
  if (current.includes(id)) props.tools.update({ [key]: current.filter(choice => choice !== id) })
  else if (current.length < 4) props.tools.update({ [key]: [...current, id] })
}
defineExpose({ focus: () => section.value?.focus() })
</script>
