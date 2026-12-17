<script setup lang="ts">
import { computed } from 'vue'
import type { VideoPromptAudio } from '../../../types/videoPrompt'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { videoMusicChoices, videoMusicSections, videoSoundChoices, videoSoundSections, type VideoPromptBlockOption } from './videoPromptPresets'

const props = defineProps<{ idPrefix: string; audio?: VideoPromptAudio; supportsDialogueAndMusic: boolean; disabled: boolean }>()
const emit = defineEmits<{
  toggle: [key: 'sound' | 'music', option: VideoPromptBlockOption]
  clear: [key: 'sound' | 'music']
  dialogue: [text: string]
  language: [value: VideoPromptAudio['language']]
}>()

const tracks = [
  { key: 'sound', title: '声景', emptyLabel: '随场景', choices: videoSoundChoices, sections: videoSoundSections },
  { key: 'music', title: '配乐', emptyLabel: '随描述', choices: videoMusicChoices, sections: videoMusicSections },
] as const
const visibleTracks = computed(() => props.supportsDialogueAndMusic ? tracks : tracks.slice(0, 1))
const languages = [
  { value: '', label: '自动识别' }, { value: 'zh', label: '中文' }, { value: 'en', label: '英文' }, { value: 'ja', label: '日文' },
]

const audioSummaryText = computed(() => {
  const parts: string[] = []
  const soundLabel = selectedChoiceLabel(videoSoundChoices, props.audio?.sound)
  if (soundLabel) parts.push(soundLabel)
  if (props.supportsDialogueAndMusic) {
    const musicLabel = selectedChoiceLabel(videoMusicChoices, props.audio?.music)
    if (musicLabel) parts.push(musicLabel)
    if (props.audio?.dialogue?.trim()) parts.push('含对白')
  }
  return parts.join(' · ')
})

function setLanguage(value: string | number) {
  emit('language', value === 'zh' || value === 'en' || value === 'ja' ? value : undefined)
}

function selectedChoiceLabel(choices: readonly { value: string; label: string }[], current?: string) {
  if (!current) return ''
  return choices.find(choice => choice.value === current)?.label ?? ''
}

function selectedChoiceText(choices: readonly { value: string; text: string }[], current?: string) {
  if (!current) return ''
  return choices.find(choice => choice.value === current)?.text ?? ''
}
</script>

<template>
  <details class="workbench-details">
    <StudioDisclosureSummary class="workbench-summary">
      <span>{{ supportsDialogueAndMusic ? '声音与配乐' : '声景' }}</span>
      <small v-if="audioSummaryText" class="workbench-disclosure-meta">{{ audioSummaryText }}</small>
    </StudioDisclosureSummary>
    <div class="workbench-audio-stack" data-disclosure-content>
      <fieldset v-for="track in visibleTracks" :key="track.key" class="workbench-group workbench-audio-panel" :disabled="disabled">
        <div class="workbench-panel-head">
          <legend class="workbench-panel-title">{{ track.title }}</legend>
          <small class="workbench-panel-count">{{ selectedChoiceLabel(track.choices, audio?.[track.key]) || track.emptyLabel }}</small>
          <button v-if="audio?.[track.key]" class="btn btn-quiet btn-sm workbench-panel-reset" type="button"
            @click="emit('clear', track.key)">恢复{{ track.emptyLabel }}</button>
        </div>
        <div class="workbench-sections">
          <section v-for="section in track.sections" :key="section.id" class="workbench-section">
            <header class="workbench-section-head">
              <span class="workbench-section-label">{{ section.label }}</span>
              <small class="workbench-section-count">{{ section.options.length }}</small>
            </header>
            <div class="workbench-options">
              <button
                v-for="choice in section.options"
                :key="choice.value"
                type="button"
                class="workbench-chip"
                :aria-pressed="(audio?.[track.key] ?? '') === choice.value"
                :title="choice.text || undefined"
                @click="emit('toggle', track.key, choice)"
              >
                <ArchiveIcon v-if="(audio?.[track.key] ?? '') === choice.value" class="workbench-chip-check" name="success" />
                <span>{{ choice.label }}</span>
              </button>
            </div>
          </section>
        </div>
        <p v-if="audio?.[track.key]" class="workbench-effect-strip is-active">
          <span>{{ selectedChoiceText(track.choices, audio?.[track.key]) }}</span>
        </p>
      </fieldset>
      <div v-if="supportsDialogueAndMusic" class="workbench-dialogue-row">
        <div class="field">
          <label :for="`${idPrefix}-dialogue`" class="field-label">一句对白（可选）</label>
          <input :id="`${idPrefix}-dialogue`" :name="`${idPrefix}-dialogue`" class="input" maxlength="300" :disabled="disabled"
            placeholder="如：等雨停了再走吧。"
            :value="audio?.dialogue ?? ''" @input="emit('dialogue', ($event.target as HTMLInputElement).value)" />
        </div>
        <div class="field">
          <label :for="`${idPrefix}-dialogue-language`" class="field-label">对白语言</label>
          <StudioSelect :id="`${idPrefix}-dialogue-language`" label="对白语言" :options="languages" :disabled="disabled"
            :model-value="audio?.language ?? ''" @update:model-value="setLanguage" />
        </div>
      </div>
    </div>
  </details>
</template>

<style scoped>
.workbench-audio-stack {
  display: grid;
  min-inline-size: 0;
  gap: var(--s-3);
}
.workbench-audio-stack { padding-block-start: var(--s-2); }

.workbench-audio-panel {
  display: grid;
  gap: var(--s-3);
  padding: var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-base);
  min-inline-size: 0;
}

.workbench-group:disabled small {
  color: var(--text-disabled);
  cursor: not-allowed;
}

.workbench-dialogue-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--s-3);
}
@container video-prompt-workbench (min-width: 28rem) {
  .workbench-dialogue-row { grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); }
}
</style>
