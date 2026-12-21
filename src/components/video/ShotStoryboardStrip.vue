<template>
  <nav class="shot-storyboard tw:min-w-0 tw:max-w-full tw:p-s-4 tw:rounded-lg" :aria-label="videoShotEditorText('stripNavAria')">
    <header><div><span class="storyboard-kicker tw:text-accent tw:text-body-sm">{{ videoShotEditorText('stripKicker') }}</span><h3>{{ videoShotEditorText('stripHeading') }}</h3></div><span class="storyboard-total tw:text-secondary tw:text-body-sm">{{ videoShotEditorText('stripTotal', { count: shots.length, seconds: totalDuration }) }}</span></header>
    <div class="storyboard-frames tw:flex tw:min-w-0 tw:max-w-full tw:gap-s-3 tw:overflow-x-auto">
      <button v-for="(shot, index) in shots" :key="shotKey(shot)" type="button" class="storyboard-frame tw:flex tw:min-w-0 tw:p-0 tw:rounded-md tw:overflow-hidden tw:text-primary tw:cursor-pointer tw:text-left" :aria-label="videoShotEditorText('stripViewShotAria', { index: index + 1 })" @click="emit('locate', index)">
        <span class="storyboard-sprocket" aria-hidden="true" />
        <span class="storyboard-media tw:block tw:w-full tw:overflow-hidden">
          <img :crossorigin="runtimeResourceCors()" v-if="shot.imageUrl && !failedSources.has(shot.imageUrl)" :key="shot.imageUrl" :src="resolveRuntimeUrl(shot.imageUrl)" :alt="videoShotEditorText('stripFirstFrameAlt', { index: index + 1 })" loading="lazy" decoding="async" @error="markFailed" />
          <span v-else class="storyboard-placeholder tw:flex tw:h-full tw:items-center tw:justify-center tw:flex-col tw:gap-s-2 tw:text-secondary tw:text-body-sm"><ArchiveIcon :name="shot.shotSize === 'wide' ? 'wideshot' : shot.shotSize === 'closeup' ? 'closeup' : 'midshot'" /><span>{{ videoShotEditorText(shot.imageUrl ? 'stripFrameUnreadable' : 'stripFrameMissing') }}</span></span>
        </span>
        <span class="storyboard-caption tw:flex tw:flex-wrap tw:justify-between tw:gap-s-2 tw:text-body-sm"><strong><em class="storyboard-cut">CUT {{ String(index + 1).padStart(2, '0') }}</em> · {{ videoShotEditorText('shotNumber', { index: index + 1 }) }}</strong><span>{{ videoShotEditorText('stripShotMeta', { seconds: shot.duration, size: sizeLabel(shot.shotSize) }) }}</span></span>
        <span class="storyboard-description tw:overflow-hidden tw:text-secondary tw:text-body-sm tw:leading-body">{{ shot.prompt.trim() || videoShotEditorText('stripEmptyPrompt') }}</span>
        <span class="storyboard-sprocket is-bottom" aria-hidden="true" />
      </button>
    </div>
    <div v-if="origins.length" class="tw:flex tw:flex-wrap tw:gap-s-3 tw:mt-s-3">
      <RouterLink v-for="origin in origins" :key="`${origin.scenarioId}:${origin.actId}`" class="btn btn-ghost btn-sm"
        :to="storyOriginRoute(origin)">{{ videoShotEditorText('stripReturnOrigin', { title: origin.title }) }}</RouterLink>
    </div>
  </nav>
</template>

<script setup lang="ts">
import { resolveRuntimeUrl, runtimeResourceCors } from '@/platform/runtimeUrl'

import { computed, ref } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { readStoryOrigin, storyOriginRoute } from '@/utils/artworkNavigation'
import { videoShotEditorText } from '@/i18n/videoShotEditor'
import type { ShotDraft } from './shotListTypes'
const props = defineProps<{ shots: readonly ShotDraft[]; shotKey: (shot: ShotDraft) => symbol }>()
const origins = computed(() => [...new Map(props.shots.flatMap(shot => { const origin = readStoryOrigin(shot.storyOrigin); return origin ? [[`${origin.scenarioId}:${origin.actId}`, origin] as const] : [] })).values()])
const emit = defineEmits<{ locate: [index: number] }>()
const failedSources = ref(new Set<string>())
const totalDuration = computed(() => props.shots.reduce((sum, shot) => sum + shot.duration, 0))
function sizeLabel(value: string) {
  if (value === 'wide') return videoShotEditorText('shotSizeWide')
  if (value === 'medium') return videoShotEditorText('shotSizeMedium')
  if (value === 'closeup') return videoShotEditorText('shotSizeCloseup')
  return videoShotEditorText('stripSizeDefault')
}
function markFailed(event: Event) {
  const src = (event.currentTarget as HTMLImageElement).getAttribute('src')
  if (src) failedSources.value.add(src)
}
</script>

<style scoped>
@reference "../../assets/css/tailwind.css";
.shot-storyboard { margin:0 0 var(--s-2); border:0; background:var(--bg-surface); }
.shot-storyboard header { @apply tw:flex tw:justify-between tw:items-center tw:flex-wrap tw:gap-s-3 tw:mb-s-3; }
.storyboard-kicker { letter-spacing:.05em; font-size:var(--fs-label-xs); }
.shot-storyboard h3 { margin:var(--s-1) 0 0; @apply tw:text-primary; font:500 var(--fs-title-sm)/var(--lh-label) var(--font-serif); }
.storyboard-frames { padding:var(--s-1) var(--s-1) var(--s-3); scroll-snap-type:x proximity; scrollbar-width:thin; }
.storyboard-frame { @apply tw:flex-col; flex:0 0 212px; border:1px solid var(--border-soft); background:var(--bg-base); font:inherit; scroll-snap-align:start; }
.storyboard-sprocket { display:var(--frame-ornament-display, block); width:100%; height:8px; flex:none; background-color:var(--bg-deep); background-image:repeating-linear-gradient(90deg, transparent 0 6px, color-mix(in srgb, var(--border-strong) 45%, transparent) 6px 12px, transparent 12px 18px); background-size:18px 4px; background-repeat:repeat-x; background-position:center; border-bottom:1px solid var(--border-soft); }
.storyboard-sprocket.is-bottom { margin-top:auto; border-bottom:0; border-top:1px solid var(--border-soft); }
.storyboard-cut { font:600 var(--fs-mono-xs)/1 var(--font-mono); color:var(--accent); font-style:normal; letter-spacing:.06em; }
@media (forced-colors:active) { .storyboard-sprocket { display:none; } }
.storyboard-media { aspect-ratio:16 / 10; background:var(--bg-deep); }
.storyboard-media img { @apply tw:block tw:w-full tw:h-full tw:object-contain; }
.storyboard-placeholder .archive-icon { @apply tw:w-[36px] tw:h-[36px] tw:text-accent; --icon-stroke:var(--icon-stroke-lg); }
.storyboard-caption { padding:var(--s-3) var(--s-3) var(--s-1); }
.storyboard-caption > span { @apply tw:text-secondary tw:text-label-xs; }
.storyboard-description { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; margin:0 var(--s-3) var(--s-3); }
.storyboard-frame:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
@media(hover:hover) and (pointer:fine) { .storyboard-frame:hover { @apply tw:border-strong; } }
@media(max-width:540px) { .shot-storyboard { @apply tw:p-s-3; } .storyboard-frame { flex-basis:176px; } }
</style>
