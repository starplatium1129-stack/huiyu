<template>
  <aside class="character-card open-character-stage" :class="{ 'local-model-stage': getCompanionCharacter(activeId)?.tags?.includes('local-import') }" :data-character="activeId" :data-surface="surface" :style="framingStyle">

    <div
      ref="stageRef"
      class="portrait-stage"
      :class="[{ speaking, 'live2d-ready': paintedModel }, `emotion-${emotion}`]"
      :data-character="activeId"
      :data-emotion="emotion"
      :data-presence="presence || undefined"
      data-mouth-level="0.000"
      data-audio-peak="0.000"
      role="region" tabindex="-1"
      :aria-label="chatRoomStageText('stage', { name: character.name })"
    >
      <div class="room-signal">
        <span>{{ character.roomCode }}</span>
        <small>{{ character.roomMood }}</small>
      </div>
      <img v-if="portraitImage.src && !portraitFailed" v-bind="portraitImage" class="portrait-main" :class="{ 'portrait-decoded': portraitLoaded }" :alt="character.name" />
      <div v-if="!portraitLoaded && !portraitFailed && !paintedModel" class="stage-portrait-feedback stage-portrait-loading" role="status">
        <ArchiveIcon name="image" /><div><strong>{{ character.name }}</strong><span>{{ portraitImage.src ? chatRoomStageText('loadingPortrait') : chatRoomStageText('noPortrait') }}</span></div>
      </div>
      <div v-if="portraitFailed && !paintedModel" class="stage-portrait-feedback stage-portrait-missing" data-companion-interactive role="status">
        <ArchiveIcon name="image" /><strong>{{ character.name }}</strong>
        <span>{{ chatRoomStageText('unavailable') }}</span>
        <button type="button" class="btn btn-ghost btn-sm" @click="retryPortrait">{{ chatRoomStageText('reload') }}</button>
      </div>
      <div ref="animeHostRef" class="anime25d-host" :hidden="!anime.active.value || stageSuspended" aria-hidden="true"></div>
      <div ref="live2dHostRef" class="live2d-host" aria-hidden="true"></div>
      <div v-if="live2d.interactionHint.value" class="live2d-interaction-hint" aria-live="polite">
        {{ live2d.interactionHint.value }}
      </div>
      <StudioTooltip v-if="anime.error.value || anime.recovering.value" anchor :content="anime.error.value || chatRoomStageText('recovering')">
        <button
          class="avatar-status"
          type="button"
          data-companion-interactive
          :data-state="anime.recovering.value || anime.active.value ? 'degraded' : 'fallback'"
          :aria-label="anime.recovering.value ? chatRoomStageText('recoverLabel') : chatRoomStageText('retry', { error: anime.error.value })"
          :disabled="anime.busy.value || anime.recovering.value || anime.restoring.value"
          @click="retryAnime"
        >{{ animeBadgeText }}</button>
      </StudioTooltip>
      <StudioTooltip v-else-if="!anime.selected.value && avatarState !== 'idle'" anchor :content="avatarActionTitle">
        <button
          class="avatar-status"
          type="button"
          data-companion-interactive
          :data-state="avatarState"
          :disabled="!avatarActionable"
          @click="handleAvatarAction"
        >{{ avatarText }}</button>
      </StudioTooltip>
      <button
        v-else-if="!anime.selected.value && avatarState === 'idle'"
        class="live2d-enable-cta"
        type="button"
        @click.stop="handleAvatarAction"
      >
        <strong>{{ chatRoomStageText('load', { name: character.name }) }}</strong>
        <small>{{ chatRoomStageText('onDemand') }}</small>
      </button>
    </div>

    <div class="character-info">
      <div class="character-info-head">
        <strong class="character-name">{{ character.name }}</strong>
        <div class="character-status">
          <span class="status-dot" :class="statusKind"></span>
          <span>{{ chatStatusText }}</span>
        </div>
      </div>
      <CharacterStageSettings ref="controlsRef" :companion="surface === 'companion'" :character-id="activeId">
      <div class="stage-settings-stack">
      <div
        v-if="live2d.ready.value"
        class="live2d-wardrobe"
        :class="{ open: wardrobeOpen }"
        @click.stop
        @keydown.esc="onWardrobeEscape"
      >
        <div
          v-if="outfitOptions.length <= 1"
          class="wardrobe-trigger wardrobe-static"
          role="status"
          :aria-label="chatRoomStageText('singleOutfit', { name: character.name, activeOutfitLabel })"
        >
          <span class="wardrobe-symbol" aria-hidden="true"><ArchiveIcon name="wardrobe" /></span>
          <span class="wardrobe-copy">
            <strong>{{ activeOutfitLabel }}</strong>
          </span>
        </div>
        <button
          v-else
          ref="wardrobeTriggerRef"
          class="wardrobe-trigger"
          type="button"
          :aria-expanded="wardrobeOpen"
          :aria-controls="`${activeId}-wardrobe-menu`"
          @click="wardrobeOpen = !wardrobeOpen"
        >
          <span class="wardrobe-symbol" aria-hidden="true"><ArchiveIcon name="wardrobe" /></span>
          <span class="wardrobe-copy">
            <strong>{{ activeOutfitLabel }}</strong>
          </span>
          <ArchiveIcon class="wardrobe-chevron" name="chevron-down" aria-hidden="true" />
        </button>
        <div
          v-if="outfitOptions.length > 1 && wardrobeOpen"
          :id="`${activeId}-wardrobe-menu`"
          class="wardrobe-menu" data-fluid-glass v-glass-optics v-content-motion:down="wardrobeOpen"
          role="group"
          :aria-label="chatRoomStageText('outfits', { name: character.name })"
        >
          <span class="wardrobe-menu-title">{{ chatRoomStageText('chooseOutfit') }}</span>
          <button
            v-for="option in outfitOptions"
            :key="option.id"
            class="wardrobe-option"
            type="button"
            :aria-pressed="outfit === option.id"
            :class="{ active: outfit === option.id }"
            :disabled="outfitBusy"
            @click="handleOutfitChange(option.id)"
          >
            <span>{{ option.label }}</span>
            <i aria-hidden="true"></i>
          </button>
        </div>
      </div>
      <Live2DExtensionNotice v-if="live2d.extension.value && live2d.extension.value.state !== 'ready'" :extension="live2d.extension.value" />
      <section class="stage-settings-card">
        <Live2DQualityControl />
        <div v-if="live2d.ready.value || localStudio" class="stage-settings-row-actions">
          <button v-if="live2d.ready.value" type="button" class="btn btn-ghost btn-sm" @click="handleAvatarAction">{{ chatRoomStageText('switchStatic') }}</button>
          <button v-if="localStudio" type="button" class="btn btn-ghost btn-sm" @click="openModelStudio">{{ chatRoomStageText('studio') }}</button>
        </div>
      </section>
      <fieldset v-if="live2d.ready.value || anime.active.value" class="stage-framing stage-settings-card">
        <div class="stage-framing-head">
          <legend>{{ chatRoomStageText('framing') }}</legend>
          <button class="btn btn-quiet btn-sm" type="button" @click="resetFraming">{{ chatRoomStageText('reset') }}</button>
        </div>
        <div class="stage-framing-row"><span>{{ chatRoomStageText('size') }}</span><StudioSlider compact :show-value="false" :min="0.65" :max="2.2" :step="0.05" :model-value="framing.zoom" :aria-label="chatRoomStageText('characterSize')" @update:model-value="updateFraming('zoom', $event)" /><output class="stage-framing-val">{{ framing.zoom.toFixed(2) }}×</output></div>
        <div class="stage-framing-row"><span>{{ chatRoomStageText('horizontal') }}</span><StudioSlider compact :show-value="false" :min="-25" :max="25" :step="1" :model-value="framing.x" :aria-label="chatRoomStageText('horizontalPos')" @update:model-value="updateFraming('x', $event)" /><output class="stage-framing-val">{{ framing.x }}%</output></div>
        <div class="stage-framing-row"><span>{{ chatRoomStageText('vertical') }}</span><StudioSlider compact :show-value="false" :min="-25" :max="25" :step="1" :model-value="framing.y" :aria-label="chatRoomStageText('verticalPos')" @update:model-value="updateFraming('y', $event)" /><output class="stage-framing-val">{{ framing.y }}%</output></div>
      </fieldset>
      <Anime25DSettings :runtime="anime" />
      <Live2DCapabilityReport v-if="live2d.adapterReport.value" :report="live2d.adapterReport.value" />
      <details class="character-about">
        <StudioDisclosureSummary>{{ chatRoomStageText('about', { name: character.name }) }}</StudioDisclosureSummary>
        <p class="character-caption">{{ character.caption }}</p>
        <p class="character-description">{{ character.description }}</p>
      </details>
      </div>
      </CharacterStageSettings>
    </div>
  </aside>
  <Teleport to="body">
    <dialog ref="modelStudioDialog" class="model-studio stage-model-studio" :aria-label="chatRoomStageText('studio')"
      @cancel.prevent.stop="closeModelStudio" @close="!modelStudioDialog?.open && closeModelStudio()" @click="isBackdropClick($event, modelStudioDialog) && closeModelStudio()">
      <header class="model-studio-heading"><div><small>LIVE2D</small><h2>{{ chatRoomStageText('studio') }}</h2></div><button class="btn btn-ghost" type="button" :aria-label="chatRoomStageText('closeStudio')" autofocus @click="closeModelStudio"><ArchiveIcon name="close" /></button></header>
      <!-- Keep the conditional body separate from its Reka portals in this dialog. -->
      <div class="stage-model-studio-body">
        <AsyncPanel v-if="modelStudioOpen" class="stage-model-studio-panel" :loader="loadModelStudio" :label="chatRoomStageText('modelStudio')" v-slot="{ component }"><component :is="component" /></AsyncPanel>
      </div>
    </dialog>
  </Teleport>
</template>

<script setup lang="ts">
import { chatRoomStageText } from '@/i18n/chatRoomStage'

import { useRuntimeImage } from '@/composables/useRuntimeImage'
import { computed, defineAsyncComponent, ref } from 'vue'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { characterArtEntry } from '@/platform/characterArtState'
import neneCutout from '@/assets/illustrations/nene-companion-512.webp'
import natsumeCutout from '@/assets/illustrations/natsume-companion-512.webp'
import Anime25DSettings from '@/components/Anime25DSettings.vue'
import { getCompanionCharacter } from '@/utils/companionRegistry'
import Live2DExtensionNotice from '@/components/Live2DExtensionNotice.vue'
import Live2DQualityControl from '@/components/Live2DQualityControl.vue'
import CharacterStageSettings from '@/components/CharacterStageSettings.vue'
import { useCharacterStageBridge, useStageFraming, type CharacterStageProps } from '../composables/chat/useCharacterStageBridge'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import { StudioSlider } from '@/components/chatSettingsControls'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { isBackdropClick, useFluidDialog } from '@/composables/useFluidDialog'
import '@/assets/css/character-stage.css'
import Live2DCapabilityReport from './Live2DCapabilityReport.vue'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'

const AsyncPanel = defineAsyncComponent(() => import('@/components/ui/AsyncPanel.vue'))
const loadModelStudio = () => import('./ModelStudio.vue')

const props = defineProps<CharacterStageProps>()

const emit = defineEmits<{
  select: [id: string]
  live2dEnabled: [enabled: boolean]
  outfitChanged: [outfit: string]
}>()

const stageRef = ref<HTMLElement>()
const animeHostRef = ref<HTMLElement>()
const live2dHostRef = ref<HTMLElement>()

const staticPortraitSource = computed(() => {
  if (props.surface === 'companion') {
    if (props.backend === 'native') {
      if (props.activeId === 'nene') return neneCutout
      if (props.activeId === 'natsume') return natsumeCutout
    }
    return props.character.image
  }
  if (props.activeId === 'nene' || props.activeId === 'natsume') {
    return characterArtEntry(props.activeId)?.portraitUrl || props.character.image
  }
  return props.character.image
})
const { image: portraitImage, loaded: portraitLoaded, failed: portraitFailed, retry: reloadPortrait } = useRuntimeImage(staticPortraitSource)
function retryPortrait() { stageRef.value?.focus({ preventScroll: true }); reloadPortrait() }

const controlsRef = ref<InstanceType<typeof CharacterStageSettings>>()
const localStudio = isLocalStudioHost()
const modelStudioOpen = ref(false)
const modelStudioDialog = ref<HTMLDialogElement | null>(null)
const modelStudioMotion = useFluidDialog(modelStudioDialog)
function openModelStudio() { modelStudioOpen.value = true; modelStudioMotion.open() }
function closeModelStudio() { modelStudioOpen.value = false; modelStudioMotion.close() }
function openSettings() { controlsRef.value?.open() }

const { framing, framingStyle, update: updateFraming, reset: resetFraming } = useStageFraming(computed(() => props.activeId), () => props.surface || 'room')

const wardrobeOpen = ref(false)
const wardrobeTriggerRef = ref<HTMLButtonElement>()
function onWardrobeEscape(event: KeyboardEvent) {
  if (!wardrobeOpen.value) return
  event.preventDefault()
  event.stopPropagation()
  closeWardrobe()
}
function closeWardrobe() {
  wardrobeOpen.value = false
  wardrobeTriggerRef.value?.focus()
}

const {
  anime,
  live2d,
  emotion,
  avatarText,
  avatarState,
  avatarActionable,
  avatarActionTitle,
  outfitBusy,
  outfitOptions,
  activeOutfitLabel,
  stageSuspended,
  paintedModel,
  presentationReady,
  handleAvatarAction,
  handleOutfitChange,
  pet,
  petControls,
  playPetMotion,
  setPetExpression,
  setSpeaking,
  setMouth,
  setAudioLevel,
  setEmotion,
  setUserMessage,
  setDesktopVisible,
  setDesktopWindowBounds,
  setDesktopPerformanceMode,
  setGlobalPointer,
  releasePointerFocus,
} = useCharacterStageBridge({
  props,
  stageRef,
  animeHostRef,
  live2dHostRef,
  modelStudioOpen,
  wardrobeOpen,
  portraitLoaded,
  portraitFailed,
  framing,
  closeModelStudio,
  closeWardrobe,
  emitLive2dEnabled: enabled => emit('live2dEnabled', enabled),
  emitOutfitChanged: outfit => emit('outfitChanged', outfit),
})

const animeBadgeText = computed(() => {
  if (anime.recovering.value) return chatRoomStageText('recoveringBadge')
  return anime.active.value ? chatRoomStageText('reloadBadge') : chatRoomStageText('retryBadge')
})
function retryAnime() {
  stageRef.value?.focus({ preventScroll: true })
  void anime.retry()
}

defineExpose({
  ...pet,
  presentationReady,
  petControls,
  playPetMotion,
  setPetExpression,
  openSettings,
  setSpeaking,
  setMouth,
  setAudioLevel,
  setEmotion,
  setUserMessage,
  setDesktopVisible,
  setDesktopWindowBounds,
  setDesktopPerformanceMode,
  setGlobalPointer,
  releasePointerFocus,
})
</script>

<style scoped>
@reference "../assets/css/tailwind.css";
.anime25d-host { position: absolute; z-index: var(--z-raised); inset: 0; pointer-events: none; transform-origin: 50% 100%; transform: translate(var(--stage-x, 0%), var(--stage-y, 0%)) scale(var(--stage-zoom, 1)); }
.anime25d-host :deep(canvas) { display: block; width: 100%; height: 100%; object-fit: contain; }
</style>
