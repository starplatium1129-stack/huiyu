<script setup lang="ts">
import { videoText as t } from '@/i18n/video'
import { ref } from 'vue'
import type { VideoDefaults } from '@/api/videoApi'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioSelect, { type StudioSelectOption } from '@/components/ui/StudioSelect.vue'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'

const props = defineProps<{
  aspectOptions: readonly StudioSelectOption[]
  durationOptions: readonly StudioSelectOption[]
  qualityOptions: readonly StudioSelectOption[]
  canGenerate: boolean
  submitting: boolean
  submitTitle: string
  submitDescription: string
  notice: string
  error: string
}>()
const aspectRatio = defineModel<VideoDefaults['aspectRatio']>('aspectRatio', { required: true })
const duration = defineModel<VideoDefaults['duration']>('duration', { required: true })
const quality = defineModel<VideoDefaults['quality']>('quality', { required: true })
const emit = defineEmits<{ generate: [] }>()
const region = ref<HTMLElement | null>(null)
function generate(event: MouseEvent) {
  if (!props.canGenerate) return
  if (document.activeElement === event.currentTarget) region.value?.focus({ preventScroll: true })
  emit('generate')
}
</script>

<template>
  <section ref="region" class="video-generation-bar" data-fluid-glass v-glass-optics :aria-label="t('generationOptions')" tabindex="-1" :data-ready="canGenerate || undefined">
    <div class="video-generation-fields" :class="{ 'has-resolution': $slots.resolution }">
      <label class="video-generation-field video-generation-aspect"><span>{{ t('aspect') }}</span>
        <StudioSelect :model-value="aspectRatio" :options="aspectOptions" :label="t('chooseAspect')" :disabled="submitting"
          @update:model-value="aspectRatio = $event as VideoDefaults['aspectRatio']" />
      </label>
      <slot name="resolution" />
      <label class="video-generation-field"><span>{{ t('duration') }}</span>
        <StudioSelect :model-value="duration" :options="durationOptions" :label="t('chooseDuration')" :disabled="submitting"
          @update:model-value="duration = $event as VideoDefaults['duration']" />
      </label>
      <label class="video-generation-field"><span>{{ t('quality') }}</span>
        <StudioSelect :model-value="quality" :options="qualityOptions" :label="t('chooseQuality')" :disabled="submitting || !qualityOptions.length" :placeholder="t('waitingEnvironment')"
          @update:model-value="quality = $event as VideoDefaults['quality']" />
      </label>
    </div>
    <div class="video-generation-summary">
      <div id="video-generation-summary" role="status"><strong>{{ submitTitle }}</strong><p v-if="submitDescription">{{ submitDescription }}</p></div>
      <slot name="recovery" />
    </div>
    <button class="btn btn-primary btn-lg" type="button" aria-describedby="video-generation-summary" :aria-disabled="!canGenerate" @click="generate">
      <ArchiveIcon name="play" />{{ submitting ? t('submitting') : t('generate') }}
    </button>
    <p class="video-generation-notice" role="status">{{ notice }}</p>
    <p v-if="error" class="video-generation-error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
@reference "../../assets/css/tailwind.css";
.video-generation-bar {
  container: video-generation / inline-size;
  display: grid; grid-template-columns: minmax(0, 1fr) auto;
  align-items: center; gap: var(--s-3); padding: var(--s-3) var(--s-4);
  border: 1px solid var(--border-soft); border-radius: var(--r-xl); background: var(--bg-surface);
  box-shadow:none;
}
.video-generation-bar[data-ready="true"] { border-color: color-mix(in srgb, var(--accent) 40%, var(--border-soft)); }
.video-generation-bar:focus-visible { outline:2px solid var(--focus-color); outline-offset:2px; }
.video-generation-fields { grid-column:1 / -1; display:grid; grid-template-columns:minmax(0,1.7fr) repeat(2,minmax(0,1fr)); gap:var(--s-3); min-width:0; }
.video-generation-fields.has-resolution { grid-template-columns: minmax(0, 1.7fr) repeat(3, minmax(0, 1fr)); }
.video-generation-field { display: grid; gap: var(--s-1); min-width: 0; }
.video-generation-field > span { color: var(--text-secondary); font-size: var(--fs-label-sm); font-weight: 600; }
.video-generation-summary { display:grid; min-inline-size:0; justify-items:start; gap:var(--s-1); overflow-wrap:anywhere; }
.video-generation-summary strong { color: var(--text-primary); font-size: var(--fs-body-sm); }
.video-generation-summary p { margin: var(--s-1) 0 0; color: var(--text-muted); font-size: var(--fs-label-sm); line-height: var(--lh-body); }
.video-generation-bar > .btn { white-space: nowrap; }
.video-generation-bar > .btn[aria-disabled="true"] { color:var(--text-disabled); background:var(--bg-elevated); cursor:not-allowed; }
.video-generation-notice,.video-generation-error { grid-column:1 / -1; margin:0; color:var(--text-secondary); font-size:var(--fs-label-sm); overflow-wrap:anywhere; }
.video-generation-notice:empty { position:absolute; }
.video-generation-error { color:var(--danger-text,var(--text-primary)); }
@media (max-width:480px) {
  .video-generation-bar { grid-template-columns:minmax(0,1fr); }
  .video-generation-bar > .btn { width:100%; }
}
@container video-generation (max-width:25rem) {
  .video-generation-fields, .video-generation-fields.has-resolution { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .video-generation-aspect { grid-column:1 / -1; }
}
@media (forced-colors:active) { .video-generation-bar:focus-visible { outline:2px solid Highlight; outline-offset:2px; } }
</style>
