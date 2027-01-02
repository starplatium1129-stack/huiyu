<script setup lang="ts">
import { computed } from 'vue'
import type { VideoBatch, VideoQuality, VideoQualityOption } from '@/api/videoApi'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import { videoShotEditorText } from '@/i18n/videoShotEditor'

defineProps<{ disabled: boolean; qualities: VideoQualityOption[] }>()
const aspectRatio = defineModel<VideoBatch['aspectRatio']>('aspectRatio', { required: true })
const quality = defineModel<VideoQuality>('quality', { required: true })
const linkLastFrame = defineModel<boolean>('linkLastFrame', { required: true })
const steps = defineModel<4 | 8>('steps', { required: true })
const identityCard = defineModel<string>('identityCard', { required: true })

const aspectOptions = computed<Array<{
  id: VideoBatch['aspectRatio']
  label: string
}>>(() => [
  { id: 'landscape', label: videoShotEditorText('aspectLandscape') },
  { id: 'portrait', label: videoShotEditorText('aspectPortrait') },
  { id: 'square', label: videoShotEditorText('aspectSquare') },
])
</script>

<template>
  <div class="video-choice-group">
    <span class="field-label">{{ videoShotEditorText('settingsAspectLabel') }}</span>
    <div class="video-segmented studio-segments studio-segments--compact" role="group" :aria-label="videoShotEditorText('settingsAspectAria')">
      <AnimatedSelection />
      <button
        v-for="item in aspectOptions"
        :key="item.id"
        type="button"
        :class="{ active: aspectRatio === item.id }"
        :aria-pressed="aspectRatio === item.id"
        :disabled="disabled"
        @click="aspectRatio = item.id"
      >{{ item.label }}</button>
    </div>
  </div>

  <div class="video-quality-row">
    <span class="field-label">{{ videoShotEditorText('settingsQualityLabel') }}</span>
    <div class="video-quality-grid" role="group" :aria-label="videoShotEditorText('settingsQualityAria')">
      <button
        v-for="item in qualities"
        :key="item.id"
        type="button"
        :class="{ active: quality === item.id }"
        :aria-pressed="quality === item.id"
        :disabled="disabled"
        @click="quality = item.id"
      >
        <strong>{{ item.label }}</strong>
        <em>{{ item.sizes[aspectRatio] }}</em>
      </button>
    </div>
  </div>

  <div class="shot-options">
    <ToggleSwitch
      :model-value="linkLastFrame"
      :disabled="disabled"
      :label="videoShotEditorText('settingsLinkLastFrame')"
      @update:model-value="linkLastFrame = $event"
    >
      <span>
        <strong>{{ videoShotEditorText('settingsLinkLastFrame') }}</strong>
      </span>
    </ToggleSwitch>

    <slot name="recipe">
    <ToggleSwitch
      :model-value="steps === 4"
      :disabled="disabled"
      :label="videoShotEditorText('settingsFast4Batch')"
      @update:model-value="steps = $event ? 4 : 8"
    >
      <span>
        <strong>{{ videoShotEditorText('settingsFast4Batch') }}</strong>
        <small>{{ videoShotEditorText('settingsFast4BatchHint') }}</small>
      </span>
    </ToggleSwitch>
    </slot>
  </div>

  <label class="field shot-identity-field">
    <span class="field-label">{{ videoShotEditorText('settingsIdentityLabel') }}</span>
    <textarea
      v-model="identityCard"
      :disabled="disabled"
      class="textarea"
      rows="2"
      maxlength="600"
      :placeholder="videoShotEditorText('settingsIdentityPlaceholder')"
      spellcheck="false"
      autocorrect="off"
      autocapitalize="off"
    ></textarea>
  </label>
</template>

<style scoped>
@reference "../../assets/css/tailwind.css";
.video-choice-group { @apply tw:grid tw:gap-s-2; }
.video-quality-row { @apply tw:grid tw:gap-s-2 tw:mt-s-4; }
.video-quality-grid { @apply tw:grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); @apply tw:gap-s-2; }
.video-quality-grid button {
  @apply tw:grid tw:gap-[4px] tw:min-h-[66px]; padding: var(--s-2) var(--s-3);
  border:1px solid transparent; @apply tw:rounded-md;
  background:var(--bg-base); @apply tw:text-secondary tw:text-left tw:cursor-pointer;
}
.video-quality-grid button.active { @apply tw:border-strong; background:var(--bg-elevated); @apply tw:text-primary; }
.video-quality-grid strong { @apply tw:text-body-sm; }
.video-quality-grid em { @apply tw:text-accent; font: 600 var(--fs-mono-xs) var(--font-mono); @apply tw:not-italic; }
.video-segmented { @apply tw:inline-flex tw:flex-wrap tw:p-s-1; border:0; @apply tw:rounded-md; background:var(--bg-base); }
.video-segmented button { @apply tw:min-h-[32px]; padding: 0 var(--s-3); border: 0; @apply tw:rounded-sm; background: transparent; @apply tw:text-muted tw:cursor-pointer; }
.video-segmented button.active { background:var(--bg-elevated); @apply tw:text-primary; }
.video-quality-grid button:disabled,.video-segmented button:disabled { color:var(--text-disabled); background:var(--bg-elevated); border-color:var(--border-soft); cursor:not-allowed; }
.video-quality-grid button:disabled em,.shot-options :deep([data-disabled] small) { color:var(--text-disabled); }
.shot-options { display:grid; gap:var(--s-3); margin-top:var(--s-4); }
.shot-options strong, .shot-options small { @apply tw:block; }
.shot-options small { @apply tw:mt-[3px] tw:text-muted tw:text-label-xs tw:leading-body; }
.shot-identity-field { @apply tw:grid tw:gap-s-2 tw:mt-s-4; }
@container (max-width:620px) {
  .video-quality-grid { grid-auto-flow: row; grid-template-columns:minmax(0,1fr); }
}
</style>
