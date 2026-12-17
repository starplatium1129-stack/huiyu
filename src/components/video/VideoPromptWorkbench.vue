<script setup lang="ts">
import './videoPromptWorkbenchControls.css'
import { computed, nextTick, ref, shallowRef, toRaw, useId, watch } from 'vue'
import type { VideoPromptAudio, VideoPromptMode, VideoPromptRecipe, VideoVisualSlot } from '../../../types/videoPrompt'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { summarizeVideoRecipe, type VideoPromptBlockOption, type VideoPromptPreset, type VideoPromptSlotGroup, type VideoRecipeSummaryItem } from './videoPromptPresets'
import VideoPromptAudioFields from './VideoPromptAudioFields.vue'
import VideoPromptBlockBrowser from './VideoPromptBlockBrowser.vue'
import VideoPromptPresetPicker from './VideoPromptPresetPicker.vue'

const props = defineProps<{
  mode: VideoPromptMode
  supportsAudio: boolean
  supportsDialogueAndMusic: boolean
  disabled: boolean
}>()
const recipe = defineModel<VideoPromptRecipe>({ required: true })
const id = useId()
const ratingId = `${id}-preset-rating`
const rating = ref<string | number>('all')
const summary = computed(() => summarizeVideoRecipe(props.mode, recipe.value, props.supportsAudio, props.supportsDialogueAndMusic))
const previous = shallowRef<{
  recipe: VideoPromptRecipe
  applied: VideoPromptRecipe
  button: HTMLElement | null
  kind: 'preset' | 'clear'
}>()
const restorable = computed(() => previous.value?.applied === toRaw(recipe.value) ? previous.value : undefined)
const notice = ref('')
// A draft recovery can replace the recipe without remounting the same creative mode.
watch(recipe, () => {
  if (previous.value && !restorable.value) {
    previous.value = undefined
    notice.value = ''
  }
})

function withAudio(next: VideoPromptRecipe, audio: VideoPromptAudio) {
  if (Object.keys(audio).length) next.audio = audio
  else delete next.audio
  return next
}

function applyPreset(preset: VideoPromptPreset, button: HTMLElement | null) {
  const { dialogue, language } = recipe.value.audio ?? {}
  const audio = { ...preset.recipe.audio, ...(dialogue ? { dialogue } : {}), ...(language ? { language } : {}) }
  const next = withAudio({ ...preset.recipe }, audio)
  previous.value = { recipe: recipe.value, applied: next, button, kind: 'preset' }
  recipe.value = next
  notice.value = `已载入「${preset.title}」。`
}

function clearRecipe(event: MouseEvent) {
  if (!summary.value.items.length) return
  const next: VideoPromptRecipe = {}
  previous.value = { recipe: recipe.value, applied: next, button: event.currentTarget as HTMLButtonElement, kind: 'clear' }
  recipe.value = next
  notice.value = '已清空已选积木。'
}

async function undoPrevious() {
  const edit = restorable.value
  if (!edit) return
  recipe.value = edit.recipe
  previous.value = undefined
  notice.value = edit.kind === 'clear' ? '已恢复清空前的积木。' : '已恢复选预设前的积木。'
  await nextTick()
  if (document.activeElement === document.body) {
    const target = edit.button?.isConnected ? edit.button : document.getElementById(ratingId)
    target?.focus({ preventScroll: true })
  }
}

function setSlot(slot: VideoVisualSlot, value: string) {
  const next = { ...recipe.value }
  if (value) next[slot] = value
  else delete next[slot]
  recipe.value = next
  previous.value = undefined
}

function toggleSlotOption(group: VideoPromptSlotGroup, option: VideoPromptBlockOption) {
  const alreadySelected = (recipe.value[group.slot] ?? '') === option.value
  if (alreadySelected) {
    setSlot(group.slot, '')
    notice.value = `已取消${group.label}「${option.label}」。`
    return
  }
  setSlot(group.slot, option.value)
  notice.value = `已选择${group.label}「${option.label}」。`
}

function clearSlot(group: VideoPromptSlotGroup) {
  if (!recipe.value[group.slot]) return
  setSlot(group.slot, '')
  notice.value = `已重置${group.label}为${group.emptyLabel}。`
}

function setAudio<K extends keyof VideoPromptAudio>(key: K, value: VideoPromptAudio[K]) {
  const audio = { ...recipe.value.audio }
  if (value) audio[key] = value
  else delete audio[key]
  recipe.value = withAudio({ ...recipe.value }, audio)
  previous.value = undefined
}

function toggleAudioOption(key: 'sound' | 'music', option: VideoPromptBlockOption) {
  const alreadySelected = (recipe.value.audio?.[key] ?? '') === option.value
  const label = key === 'sound' ? '声景' : '配乐'
  if (alreadySelected) {
    setAudio(key, undefined)
    notice.value = `已取消${label}「${option.label}」。`
    return
  }
  setAudio(key, option.value)
  notice.value = `已选择${label}「${option.label}」。`
}


function removeSummaryItem(item: VideoRecipeSummaryItem) {
  if (item.slot) {
    setSlot(item.slot, '')
    notice.value = `已移除${item.slotLabel}「${item.label}」。`
    return
  }
  if (item.audioKey) {
    setAudio(item.audioKey, undefined)
    notice.value = `已移除${item.slotLabel}「${item.label}」。`
  }
}
</script>

<template>
  <div class="video-prompt-workbench">
    <VideoPromptPresetPicker v-model:rating="rating" :rating-id="ratingId" :mode="mode" :recipe="recipe"
      :disabled="disabled" @apply="applyPreset" />

    <div v-if="summary.items.length || restorable" class="workbench-summary-card" aria-label="当前积木组合">
      <div class="workbench-summary-head">
        <span class="field-label">当前积木组合</span>
        <div class="workbench-summary-actions">
          <button v-if="restorable" class="btn btn-quiet btn-sm" type="button" :disabled="disabled" @click="undoPrevious">
            {{ restorable.kind === 'clear' ? '恢复已清空积木' : '撤销预设' }}
          </button>
          <button v-if="summary.items.length" class="btn btn-quiet btn-sm" type="button" :disabled="disabled" @click="clearRecipe">
            清空积木
          </button>
        </div>
      </div>
      <div v-if="summary.items.length" class="workbench-summary-tags">
        <button v-for="item in summary.items" :key="item.key" type="button" class="workbench-summary-tag"
          :disabled="disabled" :aria-label="`移除 ${item.slotLabel}：${item.label}`" @click="removeSummaryItem(item)">
          <span>{{ item.slotLabel }} · {{ item.label }}</span>
          <ArchiveIcon name="close" class="workbench-tag-remove" />
        </button>
      </div>
      <p v-if="summary.prose" class="workbench-summary-prose">{{ summary.prose }}</p>
    </div>

    <p class="sr-only" role="status">{{ notice }}</p>

    <VideoPromptBlockBrowser :id-prefix="id" :recipe="recipe" :mode="mode" :rating="rating" :disabled="disabled"
      @toggle="toggleSlotOption" @clear="clearSlot" />
    <VideoPromptAudioFields v-if="supportsAudio" :id-prefix="id" :audio="recipe.audio" :supports-dialogue-and-music="supportsDialogueAndMusic"
      :disabled="disabled" @toggle="toggleAudioOption" @clear="setAudio($event, undefined)"
      @dialogue="setAudio('dialogue', $event)" @language="setAudio('language', $event)" />
  </div>
</template>

<style scoped>
.video-prompt-workbench {
  display: grid;
  min-inline-size: 0;
  gap: var(--s-3);
}
.video-prompt-workbench { container: video-prompt-workbench / inline-size; }

.workbench-summary-card {
  display: grid;
  gap: var(--s-2);
  padding: var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-base);
}
.workbench-summary-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
}
.workbench-summary-actions { display: flex; flex-wrap: wrap; gap: var(--s-1); }
.workbench-summary-tags { display: flex; flex-wrap: wrap; gap: var(--s-2); }
.workbench-summary-tag {
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
  min-block-size: var(--control-height-sm);
  padding: var(--s-1) var(--s-2);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: var(--fs-label-xs);
  line-height: var(--lh-label);
  cursor: pointer;
}
.workbench-tag-remove { inline-size: 0.875rem; block-size: 0.875rem; color: var(--text-secondary); }
.workbench-summary-prose {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-body-sm);
  line-height: var(--lh-body);
}

.workbench-summary-tag:disabled {
  color: var(--text-disabled);
  cursor: not-allowed;
}

.workbench-summary-tag:focus-visible {
  outline: 2px solid var(--text-primary);
  outline-offset: 2px;
}

@media (hover: hover) and (pointer: fine) {
  .workbench-summary-tag:not(:disabled):hover { border-color: var(--text-secondary); }
  .workbench-summary-tag:not(:disabled):hover .workbench-tag-remove { color: var(--text-primary); }
}

@media (pointer: coarse) {
  .workbench-summary-tag { min-block-size: 44px; }
}

@media (forced-colors: active) {
  .workbench-summary-tag:focus-visible { outline-color: Highlight; }
}
</style>
