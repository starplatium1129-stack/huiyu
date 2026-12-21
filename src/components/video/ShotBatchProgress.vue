<template>
  <section class="video-panel shot-progress-panel" aria-live="polite">
    <div class="video-panel-heading">
      <div><span class="video-step">{{ videoShotEditorText('progressStep') }}</span><h2>{{ statusLabel }}</h2></div>
      <span class="shot-progress-stats">{{ videoShotEditorText('progressStats', { succeeded, total, failed }) }}</span>
    </div>
    <div class="video-progress" role="progressbar" :aria-label="videoShotEditorText('progressBarAria')" :aria-valuenow="progressPercent" aria-valuemin="0" aria-valuemax="100"><i :style="{ '--progress': progressPercent + '%' }"></i></div>
    <p class="video-install-note">
      {{ videoShotEditorText(linkLastFrame ? 'progressNoteLinked' : 'progressNoteUnlinked') }}
    </p>
    <template v-if="concatUrl">
      <div class="shot-concat-heading"><strong>{{ videoShotEditorText('progressFullPreview') }}</strong><TaskMediaDownload class="btn btn-ghost" :src="concatUrl">{{ videoShotEditorText('progressDownloadMp4') }}</TaskMediaDownload></div>
      <StudioMediaPlayer :key="concatUrl" class="shot-concat-player" kind="video" :deferred-preview-ratio="previewRatio" :src="concatUrl" :label="videoShotEditorText('progressFullPreview')" :transcript="transcript" />
    </template>
  </section>
</template>

<script setup lang="ts">
import StudioMediaPlayer from '@/components/ui/StudioMediaPlayer.vue'
import TaskMediaDownload from '@/components/tasks/TaskMediaDownload.vue'
import { videoShotEditorText } from '@/i18n/videoShotEditor'

defineProps<{
  statusLabel: string
  succeeded: number
  total: number
  failed: number
  progressPercent: number
  linkLastFrame: boolean
  previewRatio: number
  concatUrl: string
  transcript: string
}>()
</script>

<style scoped>
@reference "../../assets/css/tailwind.css";
.shot-progress-panel { display:grid; gap:var(--s-3); padding:clamp(18px,2.4vw,28px); border:1px solid var(--border-soft); border-radius:var(--r-xl); background:var(--bg-surface); }
.video-panel-heading { display:flex; flex-wrap:wrap; align-items:start; justify-content:space-between; gap:var(--s-3); }
.video-panel-heading h2 { margin:var(--s-1) 0 0; font-size:var(--fs-title-sm); }
.video-step { color:var(--accent); font:600 var(--fs-label-xs) var(--font-mono); letter-spacing:.08em; }
.shot-progress-stats { color:var(--text-secondary); font:500 var(--fs-label-sm)/var(--lh-body) var(--font-mono); }
.video-progress { height:4px; overflow:hidden; border-radius:var(--r-pill); background:var(--bg-deep); }
.video-progress i { display:block; width:100%; height:100%; transform-origin:left center; transform:scaleX(var(--progress,0%)); background:var(--accent); transition:transform var(--motion-hover) var(--ease-out); }
.video-install-note { margin:0; color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-body); }
.shot-concat-heading { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--s-3); }
.shot-concat-player { --media-max-height:min(68vh,700px); width:100%; }
@media (prefers-reduced-motion:reduce) { :root:not([data-motion='full']) .video-progress i { transition:none; } }
:root:is([data-motion='reduce'],[data-motion='reduced']) .video-progress i { transition:none; }
</style>
