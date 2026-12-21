<template>
  <div class="story-player" :data-ui-hidden="hidden" @keydown="handleKey">
    <header v-if="!hidden" class="story-controls">
      <button type="button" class="btn btn-ghost btn-sm" @click="emit('back')">{{ t('backToAlbum') }}</button>
      <span class="story-position" aria-live="polite">{{ index + 1 }} / {{ chapter.lines.length }}</span>
      <button type="button" class="btn btn-ghost btn-sm" @click="hide">{{ t('hideUi') }}</button>
    </header>
    <div class="story-stage">
      <img v-if="background" class="story-backdrop" alt="" :src="background" />
      <img v-if="portrait" class="story-portrait" alt="" :src="portrait" />
      <div v-if="illustrations.length" class="story-illustrations" aria-hidden="true">
        <img v-for="url in illustrations" :key="url" :src="url" alt="" />
      </div>
      <button ref="advanceButton" type="button" class="story-advance" :aria-label="t('nextLine')" @click="advance">
        <span v-if="!hidden && line" class="story-bubble">
          <strong>{{ line.speaker }}</strong>
          <span class="story-line">{{ line.text || (illustrations.length ? t('scenePlaceholder') : '') }}</span>
          <small v-if="note">{{ note }}</small>
        </span>
      </button>
    </div>
    <template v-if="!hidden">
      <div class="story-controls" :aria-label="t('replayControlsAria')">
        <button type="button" class="btn btn-ghost btn-sm" :disabled="index === 0" @click="go(index - 1)">{{ t('prevLine') }}</button>
        <button type="button" class="btn btn-ghost btn-sm" :disabled="index === chapter.lines.length - 1" @click="advance">{{ t('nextLine') }}</button>
        <button type="button" class="btn btn-primary btn-sm" :aria-pressed="automatic" @click="toggleAuto">{{ automatic ? t('pauseAutoplay') : t('autoplay') }}</button>
        <button type="button" class="btn btn-ghost btn-sm" :disabled="!line?.audioIds.length" @click="say(true)">{{ t('playLineVoice') }}</button>
        <span class="story-hint">{{ t('keyboardHint') }}</span>
      </div>
      <details class="story-history">
        <summary>{{ t('dialogueHistory') }}</summary>
        <ol>
          <li v-for="(item, i) in chapter.lines" :key="item.id">
            <button type="button" class="btn btn-quiet btn-sm" :aria-current="i === index ? 'step' : undefined" @click="go(i)">
              <strong>{{ item.speaker }}</strong><span>{{ item.text.slice(0, 100) || t('scenePlaceholder') }}</span>
            </button>
          </li>
        </ol>
      </details>
    </template>
    <button v-else type="button" class="sr-only" @click="show">{{ t('restoreUi') }}</button>
  </div>
</template>

<script setup lang="ts">
import { storyAlbumText as t } from '@/i18n/storyAlbum'
import { computed, nextTick, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { storyReadingTime, type StoryChapter } from '@/application/story/storyChapter'

const props = defineProps<{ chapter: StoryChapter }>()
const emit = defineEmits<{ back: [] }>()
const index = ref(0), automatic = ref(false)
const hidden = defineModel<boolean>('hidden', { default: false })
const advanceButton = ref<HTMLButtonElement | null>(null)
const sources = shallowRef(new Map<string,string>())
const line = computed(() => props.chapter.lines[index.value])
const background = computed(() => props.chapter.backgroundId && sources.value.get(props.chapter.backgroundId))
const portrait = computed(() => line.value?.portraitId && sources.value.get(line.value.portraitId))
const illustrations = computed(() => [...new Set(line.value?.imageIds.slice(0,4).map(id=>sources.value.get(id)).filter((url): url is string => !!url))])
const note = computed(() => {
  const item = line.value
  if (!item) return ''
  return [item.location, item.outfit, item.mood,
    item.affectionScore === undefined ? '' : t('affectionThen', { score: item.affectionScore }),
    item.affectionDelta === undefined ? '' : t('affectionDelta', { delta: `${item.affectionDelta >= 0 ? '+' : ''}${item.affectionDelta}` }),
  ].filter(Boolean).join(' · ')
})
let generation = 0
let timer: ReturnType<typeof setTimeout> | undefined
let audio: HTMLAudioElement | undefined
function stopSound() {
  generation++
  clearTimeout(timer); timer = undefined
  if (audio) {
    audio.onended = audio.onerror = null
    audio.pause(); audio.removeAttribute('src'); audio.load(); audio = undefined
  }
}
function release() {
  stopSound()
  for (const url of sources.value.values()) URL.revokeObjectURL(url)
  sources.value = new Map()
}
watch(() => props.chapter, value => {
  release()
  index.value = 0; automatic.value = false; hidden.value = false
  sources.value = new Map(value.media.map(item => [item.id, URL.createObjectURL(item.blob)]))
}, { immediate: true })
onScopeDispose(release)

function say(force = false) {
  stopSound()
  const item = line.value
  if (!item || !automatic.value && !force) return
  const own = generation
  const clips = item.audioIds.map(id => sources.value.get(id)).filter((url): url is string => !!url)
  let clip = 0
  const finish = () => {
    if (generation !== own || !automatic.value) return
    if (index.value < props.chapter.lines.length - 1) go(index.value + 1)
    else { automatic.value = false; stopSound() }
  }
  const fallback = () => {
    if (generation !== own) return
    clearTimeout(timer)
    if (automatic.value) timer = setTimeout(finish, storyReadingTime(item.text))
  }
  const playNext = () => {
    if (generation !== own) return
    const next = clips[clip++]
    if (!next) { if (clip > 1) finish(); else fallback(); return }
    const current = new Audio(next)
    audio = current
    current.onended = () => {
      if (generation !== own || audio !== current) return
      clearTimeout(timer)
      current.onended = current.onerror = null
      playNext()
    }
    current.onerror = fallback
    timer = setTimeout(() => { current.pause(); fallback() }, 45000)
    void current.play().then(() => {
      if (generation === own && audio === current) clearTimeout(timer)
    }).catch(fallback)
  }
  playNext()
}
function go(next: number) {
  index.value = Math.min(props.chapter.lines.length - 1, Math.max(0, next))
  say()
}
function advance() { if (index.value < props.chapter.lines.length - 1) go(index.value + 1) }
function toggleAuto() { automatic.value = !automatic.value; say() }
function hide() { hidden.value = true; void nextTick(() => advanceButton.value?.focus({ preventScroll: true })) }
function show() { hidden.value = false }
function handleKey(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
  if (event.key === 'Escape' && hidden.value) { event.preventDefault(); event.stopPropagation(); show(); return }
  if (event.code !== 'Space' || event.repeat) return
  const target = event.target
  if (target instanceof HTMLElement && target !== advanceButton.value && target.closest('button,input,textarea,select,summary,a,[contenteditable]')) return
  event.preventDefault(); advance()
}
</script>

<style scoped>
.story-player { display: grid; gap: var(--s-3); }
.story-stage { position: relative; isolation: isolate; min-height: clamp(20rem, 57vh, 36rem); overflow: hidden; border-radius: var(--r-lg); border: var(--border-story-width, 1px) solid var(--border-strong); background: var(--bg-base); }
.story-stage > img { position: absolute; pointer-events: none; }
.story-backdrop { inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: -2; }
.story-portrait { inset: 0 0 auto auto; width: min(58%, 440px); height: 76%; object-fit: contain; object-position: bottom; z-index: -1; }
.story-illustrations { display: flex; position: absolute; inset: var(--s-4) auto auto var(--s-4); width: 44%; height: 46%; gap: var(--s-2); flex-wrap: wrap; pointer-events: none; z-index: -1; }
.story-illustrations img { max-width: 100%; flex: 1 1 42%; min-width: 0; height: 100%; object-fit: contain; }
.story-illustrations:has(img:nth-child(3)) img { height: calc(50% - var(--s-1)); }
.story-advance { display: flex; align-items: end; width: 100%; min-height: inherit; background: transparent; border: 0; padding: var(--s-4); color: var(--text-primary); font: inherit; text-align: start; cursor: pointer; }
.story-advance:focus-visible { outline: 2px solid var(--focus-color); outline-offset: -2px; }
.story-bubble { display: grid; gap: var(--s-1); width: 100%; padding: var(--s-3); border-radius: var(--r-lg); border: var(--border-story-width, 1px) solid var(--border-strong); background: var(--bg-surface); box-shadow: var(--shadow-card); }
.story-line { display: block; min-height: 2em; max-height: 24vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.story-bubble small, .story-position, .story-hint { color: var(--text-secondary); }
.story-controls { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
.story-position { margin-inline: auto; }
.story-history ol { max-height: 13rem; overflow: auto; padding-inline-start: var(--s-5); }
.story-history li button { text-align: start; gap: var(--s-2); }
.story-history li button[aria-current] { color: var(--accent); }
</style>
