<script setup lang="ts">
import { computed } from 'vue'
import atelierStudioArt from '@/assets/illustrations/chapters/atelier-studio-1200.avif'
import neneStudyArt from '@/assets/illustrations/nene-moonlit-study-header-1024.webp'
import natsumeCafeArt from '@/assets/illustrations/natsume-rainy-cafe-header-1024.webp'
import StudioOrbitSpinner from '@/components/ui/StudioOrbitSpinner.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import BorderBeam from '@/components/visual/BorderBeam.vue'
import { getGuestCharacterAmbience } from './guestPresets'
import type { GuestHistoryItem } from './useGuestHistory'
import { tGuestStudio } from '@/i18n/guestStudio'
import './guestCanvas.css'

const props = defineProps<{
  current: GuestHistoryItem | null
  history: readonly GuestHistoryItem[]
  busy: boolean
  cancelling: boolean
  checking: boolean
  ready: boolean
  hasAttempt: boolean
  progress?: number
  notice: string
  elapsedSeconds: number
  activeCharacterId?: string
  activeCharacterTitle?: string
  contextTitle: string
  hasPromptOrSelection: boolean
  canDraw: boolean
}>()

const emit = defineEmits<{
  openLightbox: []
  download: [item: GuestHistoryItem]
  redraw: []
  clearCanvas: []
  cancel: []
  selectHistory: [item: GuestHistoryItem]
  applyHistory: [item: GuestHistoryItem]
  removeHistory: [item: GuestHistoryItem]
  pickCharacter: []
  tryExample: []
  drawNow: []
}>()

const emptyArtwork = computed(() => {
  if (props.activeCharacterId === 'nene') {
    return { src: neneStudyArt, width: 1024, height: 576, framed: true }
  }
  if (props.activeCharacterId === 'natsume') {
    return { src: natsumeCafeArt, width: 1024, height: 576, framed: true }
  }
  return { src: atelierStudioArt, width: 768, height: 512, framed: false }
})

const ambience = computed(() =>
  getGuestCharacterAmbience(props.activeCharacterId, props.activeCharacterTitle),
)

const headingMeta = computed(() => {
  const item = props.current
  if (!item) return ''
  const parts: string[] = []
  if (item.width && item.height) parts.push(`${item.width} × ${item.height}`)
  if (typeof item.seed === 'number') parts.push(`#${item.seed}`)
  if (item.elapsedMs > 0) parts.push(`${Math.max(1, Math.round(item.elapsedMs / 1000))}s`)
  return parts.join(' · ')
})

const progressPercent = computed(() => {
  if (typeof props.progress !== 'number') return ''
  return `${Math.round(Math.max(0, Math.min(1, props.progress)) * 100)}%`
})
</script>

<template>
  <section class="guest-canvasArea" aria-labelledby="guest-canvas-title">
    <div class="guest-canvasPanel">
      <BorderBeam
        v-if="busy"
        class="guest-canvasBeam"
        :duration="8.4"
        :border-width="1.2"
        color-variant="dual"
        :glow="true"
        border-radius="var(--r-xl)"
      />

      <header class="canvas-heading guest-canvasHeader">
        <div class="guest-canvasIdentity">
          <span class="workbench-heading-icon" aria-hidden="true">
            <ArchiveIcon name="image" />
          </span>
          <div class="guest-canvasHeadingText">
            <h2 id="guest-canvas-title">{{ current ? current.title : contextTitle }}</h2>
            <span v-if="headingMeta" class="guest-canvasMeta">{{ headingMeta }}</span>
          </div>
        </div>

        <div v-if="current" class="guest-canvasActions">
          <button
            class="btn btn-ghost btn-sm"
            type="button"
            @click="emit('download', current)"
          >
            <ArchiveIcon name="download" />{{ tGuestStudio('downloadOriginal') }}
          </button>
          <button
            class="btn btn-ghost btn-sm"
            type="button"
            @click="emit('openLightbox')"
          >
            <ArchiveIcon name="expand" />{{ tGuestStudio('zoomView') }}
          </button>
          <StudioTooltip anchor :content="busy ? tGuestStudio('redrawTipBusy') : !ready ? tGuestStudio('redrawTipWait') : tGuestStudio('redrawTipReady')">
            <button
              class="btn btn-ghost btn-sm"
              type="button"
              :disabled="!canDraw || busy"
              @click="emit('redraw')"
            >
              <ArchiveIcon name="refresh" />{{ tGuestStudio('redraw') }}
            </button>
          </StudioTooltip>
          <button
            class="btn btn-quiet btn-sm"
            type="button"
            :disabled="busy"
            @click="emit('clearCanvas')"
          >
            <ArchiveIcon name="close" />{{ tGuestStudio('clearPrompt') }}
          </button>
        </div>
      </header>

      <div class="guest-stage" :data-result="!!current" :data-busy="busy" :aria-busy="busy">
        <button
          v-if="current"
          type="button"
          class="guest-artButton"
          :aria-label="tGuestStudio('zoomArtAria')"
          @click="emit('openLightbox')"
        >
          <img
            :src="current.url"
            :alt="current.title || tGuestStudio('generatedArtworkAlt')"
            class="guest-result"
          />
          <span class="guest-artZoomHint" aria-hidden="true">
            <ArchiveIcon name="expand" />{{ tGuestStudio('clickToZoom') }}
          </span>
        </button>

        <div v-else-if="!busy" class="guest-emptyCanvas">
          <Transition name="guest-art-fade" mode="out-in">
            <img
              :key="emptyArtwork.src"
              :src="emptyArtwork.src"
              :width="emptyArtwork.width"
              :height="emptyArtwork.height"
              :class="['guest-emptyArt', { 'is-framed': emptyArtwork.framed }]"
              alt=""
              aria-hidden="true"
              draggable="false"
            />
          </Transition>
          <h3 class="guest-emptyTitle">{{ ambience.title }}</h3>
          <p class="guest-emptyQuote">{{ ambience.quote }}</p>
          <div class="guest-emptyActions">
            <template v-if="!hasPromptOrSelection">
              <button class="btn btn-primary" type="button" @click="emit('pickCharacter')">
                <ArchiveIcon name="character" />{{ tGuestStudio('pickCharacter') }}
              </button>
              <button class="btn btn-ghost" type="button" @click="emit('tryExample')">
                <ArchiveIcon name="book" />{{ tGuestStudio('tryRainyBookshop') }}
              </button>
              <button
                class="btn btn-quiet"
                type="button"
                :disabled="!canDraw"
                @click="emit('drawNow')"
              >
                <ArchiveIcon name="spark" />{{ tGuestStudio('drawOneNow') }}
              </button>
            </template>
            <template v-else>
              <button
                class="btn btn-primary"
                type="button"
                :disabled="!canDraw"
                @click="emit('drawNow')"
              >
                <ArchiveIcon name="spark" />{{ checking ? tGuestStudio('actionConnecting') : hasAttempt ? tGuestStudio('actionResume') : tGuestStudio('actionDraw') }}
              </button>
              <button class="btn btn-ghost" type="button" @click="emit('pickCharacter')">
                <ArchiveIcon name="character" />{{ activeCharacterId ? tGuestStudio('changeCharacter') : tGuestStudio('pickCharacter') }}
              </button>
            </template>
          </div>
        </div>

        <div
          v-if="busy"
          class="guest-busyOverlay"
          :class="{ 'is-over-art': !!current }"
          role="status"
          aria-live="polite"
        >
          <div class="guest-busyCard">
            <StudioOrbitSpinner />
            <div class="guest-busyCopy">
              <strong>{{ notice || tGuestStudio('sendingRequest') }}</strong>
              <div class="guest-busyNumbers">
                <span v-if="progressPercent">{{ progressPercent }}</span>
                <span>{{ tGuestStudio('elapsedSeconds', { seconds: elapsedSeconds }) }}</span>
              </div>
            </div>
            <progress :value="progress" max="1" :aria-label="tGuestStudio('progressAria')" />
            <button
              class="btn btn-danger btn-sm"
              type="button"
              :disabled="cancelling"
              @click="emit('cancel')"
            >
              <ArchiveIcon name="stop" />{{ cancelling ? tGuestStudio('actionStopping') : tGuestStudio('actionStop') }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <section v-if="history.length" class="guest-filmstrip" :aria-label="tGuestStudio('filmstripAria')">
      <div class="guest-filmstripHead">
        <div class="guest-filmstripTitle">
          <ArchiveIcon name="gallery" />
          <strong>{{ tGuestStudio('filmstripTitle') }}</strong>
          <span class="guest-filmstripCount">{{ history.length }}</span>
          <small>{{ tGuestStudio('filmstripNote') }}</small>
        </div>
        <button
          v-if="current"
          class="btn btn-quiet btn-sm"
          type="button"
          @click="emit('applyHistory', current)"
        >
          <ArchiveIcon name="refresh" />{{ tGuestStudio('applySettings') }}
        </button>
      </div>

      <div class="guest-filmList" role="list">
        <div
          v-for="item in history"
          :key="item.id"
          role="listitem"
          class="guest-filmItem"
          :data-active="current?.id === item.id"
        >
          <StudioTooltip :content="item.title">
            <button
              type="button"
              class="guest-filmThumb"
              :aria-pressed="current?.id === item.id"
              :aria-label="tGuestStudio('viewWorkAria', { title: item.title })"
              @click="emit('selectHistory', item)"
            >
              <img :src="item.url" :alt="item.title" loading="lazy" />
              <span v-if="current?.id === item.id" class="guest-filmSelectedMark" aria-hidden="true">
                <ArchiveIcon name="success" />
              </span>
            </button>
          </StudioTooltip>
          <StudioTooltip :content="tGuestStudio('removeRecordTip')">
            <button
              type="button"
              class="guest-filmRemove"
              :aria-label="tGuestStudio('removeWorkAria', { title: item.title })"
              @click.stop="emit('removeHistory', item)"
            >
              <ArchiveIcon name="close" />
            </button>
          </StudioTooltip>
        </div>
      </div>
    </section>
  </section>
</template>
