<script setup lang="ts">
import { mediaPlayerText as t, type MediaPlayerMessageKey } from '@/i18n/mediaPlayer'
import { desktopRuntimeFetch, getDesktopRuntime, onDesktopRuntime } from '@/platform/desktop/runtime'
import { useMediaPreviewDemand } from '@/composables/useMediaPreviewDemand'
import { resolveRuntimeUrl } from '@/platform/runtimeUrl'
import { resolveRuntimeResult } from '@/api/runtimeTasks'
import { assertWorkspaceMediaAuthority } from '@/platform/desktop/workspaceMediaSource'
import { computed, nextTick, toValue, onActivated, onBeforeUnmount, onDeactivated, ref, watch, onUnmounted } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { isRuntimeResultPath } from '@/application/artwork/taskResultIdentity'
import StudioSlider from '@/components/ui/StudioSlider.vue'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'

/** Native media elements receive a short-lived, one-object capability, never the session token. */
class PlaybackNotice extends Error {
  readonly key: MediaPlayerMessageKey
  constructor(key: MediaPlayerMessageKey) { super(key); this.key = key }
}
function useTaskMediaSource(source: () => string, needed: () => boolean, failed: () => boolean) {
  const url = ref(''), error = ref<string | (() => string)>('')
  let controller: AbortController | undefined, timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0, disposed = false, active = true, renewAt = 0
  // A new workspace cannot take over the same logical task path. Reconnecting
  // the original workspace may renew its capability under the new session.
  let sourceOwner: string | null = null
  const owner = () => {
    const workspace = getDesktopRuntime().bootstrap?.runtime?.workspace
    return workspace?.workspaceId && workspace.principalId ? JSON.stringify([workspace.workspaceId, workspace.principalId]) : null
  }
  function stopRenewal() { revision++; controller?.abort(); clearTimeout(timer); timer = undefined }
  function checkOwner(): boolean {
    sourceOwner ??= owner()
    if (sourceOwner && sourceOwner === owner()) return true
    stopRenewal(); url.value = ''
    error.value = sourceOwner ? () => t('workspaceChanged') : () => t('disconnected')
    return false
  }
  function scheduleRenewal() {
    clearTimeout(timer)
    timer = setTimeout(() => { void refresh() }, Math.max(1000, renewAt - Date.now()))
  }
  async function refresh() {
    if (disposed || !active || !needed()) return
    const path = source()
    if (isRuntimeResultPath(path) && !checkOwner()) return
    const current = ++revision
    controller?.abort(); const request = new AbortController(); controller = request; clearTimeout(timer)
    if (!isRuntimeResultPath(path)) { url.value = resolveRuntimeUrl(path); error.value = ''; return }
    const deadline = AbortSignal.timeout(30_000)
    const signal = AbortSignal.any([request.signal, deadline])
    try {
      const result = await resolveRuntimeResult(path, signal), media = result.media
      if (disposed || current !== revision || request.signal.aborted) return
      if (!checkOwner()) return
      assertWorkspaceMediaAuthority(result.authority)
      const response = await desktopRuntimeFetch('/api/workspace/media-capabilities', { method: 'POST', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ alias: media.alias }) })
      if (!response.ok) throw new PlaybackNotice('renewFailed')
      const capability: unknown = await response.json()
      if (disposed || current !== revision || request.signal.aborted) return
      if (!checkOwner()) return
      assertWorkspaceMediaAuthority(result.authority)
      if (!capability || typeof capability !== 'object' || !('url' in capability)
        || typeof capability.url !== 'string' || !('expiresAt' in capability)
        || typeof capability.expiresAt !== 'number' || !Number.isSafeInteger(capability.expiresAt)
        || capability.expiresAt <= Date.now()) throw new PlaybackNotice('invalid')
      const resolved = resolveRuntimeUrl(capability.url)
      if (!resolved || new URL(resolved, window.location.href).pathname !== `/api/workspace/media-content/${encodeURIComponent(media.alias)}`)
        throw new PlaybackNotice('invalid')
      url.value = resolved; error.value = ''
      renewAt = capability.expiresAt - 15000
      scheduleRenewal()
    } catch (cause) { if (!disposed && current === revision && !request.signal.aborted) error.value = deadline.aborted ? () => t('timeout') : cause instanceof PlaybackNotice ? () => t(cause.key) : cause instanceof Error ? cause.message : () => t('unavailable') }
  }
  watch(source, path => {
    // Pin ownership when the result arrives, never when a later scroll reveals it.
    stopRenewal()
    sourceOwner = isRuntimeResultPath(path) ? owner() : null
    renewAt = 0; url.value = ''; error.value = ''
    void refresh()
  }, { immediate: true, flush: 'sync' })
  watch(needed, visible => {
    if (!visible) { stopRenewal(); return }
    if (disposed || !active || error.value || failed()) return
    // Reuse the current, unexpired capability and native playback position.
    if (!url.value || (isRuntimeResultPath(source()) && renewAt <= Date.now())) void refresh()
    else if (isRuntimeResultPath(source())) scheduleRenewal()
  }, { flush: 'sync' })
  // The source watcher owns the first lookup; the subscription renews on later identity changes.
  let runtimeIdentity: string | undefined
  const unsubscribe = onDesktopRuntime(state => {
    const runtime = state.bootstrap?.runtime, workspace = runtime?.workspace
    const identity = JSON.stringify([state.connection, runtime?.origin, runtime?.runtimeEpoch,
      workspace?.workspaceId, workspace?.principalId, workspace?.runtimeEpoch, workspace?.generation])
    const previous = runtimeIdentity
    runtimeIdentity = identity
    if (!isRuntimeResultPath(source())) return
    if (!checkOwner()) return
    if (state.connection !== 'ready') { stopRenewal(); return }
    if (previous !== undefined && identity !== previous) {
      renewAt = 0; error.value = ''
      void refresh()
    }
  })
  // KeepAlive preserves the clip and playback position, not background renewal.
  onDeactivated(() => { active = false; stopRenewal() })
  onActivated(() => { if (!active) { active = true; void refresh() } })
  onUnmounted(() => { disposed = true; stopRenewal(); unsubscribe() })
  return { url, error: computed(() => toValue(error.value)), refresh, stopRenewal }
}

/**
 * 原生 <audio controls> / <video controls> 的替代品。
 *
 * 浏览器的媒体控件是系统皮肤，深色主题下最突兀：灰色渐变条、蓝色进度、
 * 与画室主题完全无关，也不能跟随角色强调色。这里保留原生 <audio>/<video>
 * 作为解码与播放内核（不写 controls），用项目自己的按钮与轨道接管界面，
 * 键盘与读屏仍走原生语义（button + input[type=range]）。
 */
const props = withDefaults(defineProps<{
  src: string
  /** audio 时只渲染播放条；video 额外提供全屏与画面点击播放 */
  kind?: 'audio' | 'video'
  /** 可访问名称，例如「生成的视频成片」「AI 声线试听」 */
  label: string
  /** Batch previews reserve their frame but only read media on demand. */
  deferredPreviewRatio?: number
  poster?: string
  /** 可选字幕轨；生成结果存在字幕文件时传入。 */
  captionsSrc?: string
  /** 音频或视频的文字稿，供听障用户读取。 */
  transcript?: string
}>(), { kind: 'video', poster: '', captionsSrc: '', transcript: '' })

const emit = defineEmits<{ play: [] }>()
const container = ref<HTMLElement | null>(null)
const media = ref<HTMLMediaElement | null>(null)
const { visible: previewVisible, fullscreen } = useMediaPreviewDemand(container, !!props.deferredPreviewRatio)
const playing = ref(false), pendingPlay = ref(false), failed = ref(false)
const needed = computed(() => previewVisible.value || playing.value || pendingPlay.value || fullscreen.value)
const taskMedia = useTaskMediaSource(() => props.src, () => needed.value, () => failed.value)
const mediaSource = taskMedia.url
const mediaError = taskMedia.error
let resumeAt: number | null = null
let resumePlaying = false
let playRevision = 0
let reloadRevision = 0, automaticRecoveryAttempted = false
let viewActive = true
const reloading = ref(false)
// Capture a URL renewal before the logical-source watcher clears old playback.
// A deferred snapshot would restore the previous clip after switching sources.
watch(mediaSource, (_next, previous) => {
  playRevision++
  if (previous && media.value) {
    resumeAt = media.value.currentTime || 0
    resumePlaying = !media.value.paused
  }
}, { flush: 'sync' })
const muted = ref(false)
const duration = ref(0)
const currentTime = ref(0)
const playActive = computed(() => playing.value || pendingPlay.value)
// The native video measures its intrinsic ratio inside the 1px frame border.
const frameStyle = computed(() => !props.deferredPreviewRatio || duration.value || fullscreen.value ? undefined : {
  boxSizing: 'content-box' as const, width: 'calc(100% - 2px)', maxHeight: 'calc(var(--media-max-height, 60vh) - 2px)',
  aspectRatio: props.deferredPreviewRatio,
})
watch(previewVisible, visible => { if (!visible) pendingPlay.value = false })
watch(mediaError, message => { if (message) pendingPlay.value = false })

const progressPercent = computed(() =>
  duration.value > 0 ? Math.min(100, Math.max(0, (currentTime.value / duration.value) * 100)) : 0)

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00'
  const total = Math.floor(seconds)
  const minutes = Math.floor(total / 60)
  return `${minutes}:${String(total % 60).padStart(2, '0')}`
}

async function togglePlay() {
  if (!viewActive) return
  if (pendingPlay.value) { pause(); return }
  const element = media.value
  const source = props.src
  const waitsForSource = props.deferredPreviewRatio || (props.kind === 'video' && isRuntimeResultPath(source))
  if (waitsForSource && (!mediaSource.value || !element?.getAttribute('src') || element.error)) {
    // A missing or expired URL cannot play. Keep the click cancellable until
    // the original media is actually ready, retrying a known failure once.
    pendingPlay.value = true
    if (mediaError.value || element?.error) {
      await nextTick()
      if (pendingPlay.value && props.src === source) await reloadMedia()
    }
    return
  }
  if (!element) return
  // User input after a URL renewal supersedes the captured playback intent.
  resumePlaying = false
  const revision = ++playRevision
  if (element.paused) {
    try { await element.play() } catch {
      if (revision === playRevision && element === media.value) failed.value = true
    }
  } else {
    element.pause()
  }
}

function onSeek(next: number) {
  const element = media.value
  if (!element || !Number.isFinite(next)) return
  if (resumeAt !== null) resumeAt = next
  element.currentTime = next
  currentTime.value = next
}

function toggleMute() {
  const element = media.value
  if (!element) return
  element.muted = !element.muted
  muted.value = element.muted
}

async function toggleFullscreen() {
  const element = container.value
  if (!element?.requestFullscreen || !document.fullscreenEnabled) return
  try {
    if (document.fullscreenElement) await document.exitFullscreen()
    else await element.requestFullscreen()
  } catch { /* 浏览器拒绝全屏（权限或用户手势）时保持内嵌播放 */ }
}

function onLoadedMetadata() {
  const element = media.value
  if (!element) return
  failed.value = false
  duration.value = Number.isFinite(element.duration) ? element.duration : 0
  if (resumeAt !== null) { element.currentTime = resumeAt; resumeAt = null }
  if (pendingPlay.value) { pendingPlay.value = false; if (element.paused) void togglePlay() }
  else if (resumePlaying) { resumePlaying = false; void element.play().catch(() => {}) }
}

function onTimeUpdate() {
  const element = media.value
  if (!element) return
  currentTime.value = element.currentTime
}

function onEnded() { playing.value = false }

async function reloadMedia() {
  const element = media.value
  if (!viewActive || !element || reloading.value) return
  const source = props.src, previousUrl = mediaSource.value, revision = ++reloadRevision
  reloading.value = true
  playRevision++
  try {
    await taskMedia.refresh()
    await nextTick()
    if (!needed.value || revision !== reloadRevision || source !== props.src || element !== media.value) return
    // A repeated authorization failure can reuse the same error message.
    if (mediaError.value) { pendingPlay.value = false; return }
    // A renewed capability changes src itself; ordinary URLs need an explicit reload.
    if (mediaSource.value === previousUrl) {
      resumeAt = element.currentTime || 0
      resumePlaying = !element.paused
      element.load()
    }
  } finally { if (revision === reloadRevision) reloading.value = false }
}

function onMediaError() {
  if (!viewActive) return
  pendingPlay.value = false
  failed.value = true
  if (!needed.value) return
  // Broken media can emit metadata before failing again; only changing clips
  // resets automatic recovery, not a new capability URL or playback event.
  if (isRuntimeResultPath(props.src) && !automaticRecoveryAttempted) {
    automaticRecoveryAttempted = true
    void reloadMedia()
  } else taskMedia.stopRenewal()
}

// 换片（重新生成 / 换镜头）时把整条状态复位，避免沿用上一条的进度与错误。
watch(() => props.src, () => {
  reloadRevision++; reloading.value = false; automaticRecoveryAttempted = false
  resumeAt = null; resumePlaying = false; pendingPlay.value = false
  playing.value = false
  currentTime.value = 0
  duration.value = 0
  failed.value = false
})

function pause() {
  pendingPlay.value = false
  playRevision++
  resumePlaying = false
  playing.value = false
  media.value?.pause()
}
onActivated(() => { viewActive = true })
onDeactivated(() => { viewActive = false; reloadRevision++; reloading.value = false; pause() })
defineExpose({ pause })
onBeforeUnmount(() => {
  playRevision++
  reloadRevision++
  // Removing the DOM node alone can leave an in-flight media response or decoder alive.
  const element = media.value
  if (element) { element.pause(); element.removeAttribute('src'); element.load() }
})
</script>

<template>
  <figure ref="container" class="studio-media" :data-kind="kind">
    <div v-if="kind === 'video' && !needed && !mediaSource" class="studio-media-frame"
      :style="frameStyle" aria-hidden="true" @click="togglePlay" />
    <video
      v-else-if="kind === 'video'"
      :style="frameStyle"
      ref="media"
      class="studio-media-frame"
      :src="mediaSource || undefined"
      :poster="poster || undefined"
      :aria-label="label"
      playsinline
      preload="metadata"
      @click="togglePlay"
      @loadedmetadata="onLoadedMetadata"
      @timeupdate="onTimeUpdate"
      @play="playing = true; emit('play')"
      @pause="playing = false"
      @ended="onEnded"
      @volumechange="muted = ($event.target as HTMLMediaElement).muted"
      @error="onMediaError"
    >
      <track v-if="captionsSrc" kind="captions" :src="captionsSrc" srclang="zh-CN" :label="t('captions')" default />
    </video>
    <audio
      v-else
      ref="media"
      class="studio-media-audio"
      :src="mediaSource || undefined"
      :aria-label="label"
      preload="metadata"
      @loadedmetadata="onLoadedMetadata"
      @timeupdate="onTimeUpdate"
      @play="playing = true; emit('play')"
      @pause="playing = false"
      @ended="onEnded"
      @volumechange="muted = ($event.target as HTMLMediaElement).muted"
      @error="onMediaError"
    ></audio>

    <div class="studio-media-bar" data-fluid-glass="regular" data-liquid-only v-glass-optics>
      <button type="button" class="studio-media-btn" :data-active="playActive" :aria-busy="pendingPlay || undefined" :aria-label="pendingPlay ? t('cancelPlay', { name: label }) : playing ? t('pause', { name: label }) : t('play', { name: label })" @click="togglePlay">
        <ArchiveIcon name="play" />
        <ArchiveIcon name="pause" />
      </button>
      <StudioSlider
        class="studio-media-seek"
        compact
        :show-value="false"
        :min="0"
        :max="duration || 0"
        :step="0.01"
        :model-value="currentTime"
        :disabled="!duration"
        :aria-label="t('position', { name: label })"
        :value-text="`${formatTime(currentTime)} / ${formatTime(duration)}`"
        @update:model-value="onSeek"
      />
      <span class="studio-media-time">{{ formatTime(currentTime) }} / {{ formatTime(duration) }}</span>
      <button type="button" class="studio-media-btn" :data-active="muted" :aria-label="muted ? t('unmute', { name: label }) : t('mute', { name: label })" @click="toggleMute">
        <ArchiveIcon name="sound" />
        <ArchiveIcon name="mute" />
      </button>
      <button
        v-if="kind === 'video'"
        type="button"
        class="studio-media-btn"
        :data-active="fullscreen"
        :aria-label="fullscreen ? t('exitFullscreen', { name: label }) : t('fullscreen', { name: label })"
        @click="toggleFullscreen"
      >
        <ArchiveIcon name="expand" />
        <ArchiveIcon name="compress" />
      </button>
    </div>

    <details v-if="transcript" class="studio-media-transcript">
      <StudioDisclosureSummary class="tw:min-h-[32px] tw:text-primary tw:cursor-pointer">{{ t('transcript') }}</StudioDisclosureSummary>
      <p class="tw:mt-s-2 tw:mx-0 tw:mb-0 tw:leading-body tw:whitespace-pre-wrap">{{ transcript }}</p>
    </details>

    <p v-if="failed || mediaError" class="studio-media-error" role="status">{{ mediaError || t('playbackFailed') }}<button class="btn btn-ghost btn-sm" type="button" :disabled="reloading" :aria-busy="reloading" @click="reloadMedia">{{ reloading ? t('loading') : t('reload') }}</button></p>
  </figure>
</template>

<style>
@reference "../../assets/css/tailwind.css";
/* Shared control bases retain selector precedence and avoid repeated template payload. */
.studio-media { @apply tw:grid tw:gap-s-2 tw:m-0 tw:min-w-0; grid-template-columns:minmax(0,1fr); }
.studio-media-frame { @apply tw:block tw:w-full tw:[max-height:var(--media-max-height,_60vh)] tw:border tw:border-solid tw:border-soft tw:rounded-xl tw:bg-deep tw:cursor-pointer; }
.studio-media-bar { @apply tw:flex tw:items-center tw:gap-s-2 tw:min-h-[44px] tw:py-s-1 tw:px-s-2 tw:border tw:border-solid tw:border-soft tw:rounded-lg tw:bg-surface; min-width:0; }
.studio-media-btn { @apply tw:grid tw:place-items-center tw:[flex:0_0_34px] tw:w-[34px] tw:h-[34px] tw:p-0 tw:border tw:border-solid tw:border-transparent tw:rounded-md tw:bg-transparent tw:text-primary tw:cursor-pointer; }
/* Seek track/thumb geometry and states are owned by studio-slider.css (.studio-slider-input). */
.studio-media-seek { @apply tw:flex-auto tw:min-w-0; }
.studio-media-time { @apply tw:flex-none tw:text-secondary tw:[font:500_var(--fs-label-sm)_var(--font-mono)] tw:tabular-nums tw:whitespace-nowrap; }
.studio-media-transcript { @apply tw:p-s-3 tw:border tw:border-solid tw:border-soft tw:rounded-md tw:bg-surface tw:text-secondary tw:text-body-sm; min-width:0; overflow-wrap:anywhere; }
.studio-media-error { @apply tw:m-0 tw:[color:var(--danger-text)] tw:text-label-sm; }

.studio-media[data-kind='audio'] .studio-media-audio { display: none; }
.studio-media-btn {
  transition:none;
}
@media (hover:hover) and (pointer:fine) {
  .studio-media-btn:hover { border-color:var(--border-soft); background:var(--bg-hover); }
}
.studio-media-btn:disabled { color: var(--text-disabled); cursor: not-allowed; }
.studio-media-btn .archive-icon {
  grid-area:1 / 1;
  width:16px;
  height:16px;
  transition:opacity var(--control-feedback-duration,var(--motion-press)) var(--ease-out),
    transform var(--control-feedback-duration,var(--motion-control)) var(--spring-soft);
}
.studio-media-btn[data-active='false'] > .archive-icon:last-of-type,
.studio-media-btn[data-active='true'] > .archive-icon:first-of-type {
  opacity:0;
  transform:scale(.75);
}

@media (max-width: 600px) {
  .studio-media-btn { flex-basis: 40px; width: 40px; height: 40px; }
}
@media (pointer: coarse) {
  .studio-media-btn { flex-basis: 44px; width: 44px; height: 44px; }
}
@media (forced-colors: active) {
  .studio-media-bar { border-color: CanvasText; }
}

/* Keep the shared controls in the fullscreen subtree, with the video fitting its remaining space. */
.studio-media:fullscreen { grid-template-rows:minmax(0,1fr) auto; padding:var(--s-3); background:var(--bg-deep); }
.studio-media:fullscreen .studio-media-frame { min-height:0; height:100%; max-height:100%; object-fit:contain; }
</style>
