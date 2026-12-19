<template>
  <div class="control-panel-stack">
    <section class="control-start" aria-labelledby="control-start-title">
      <div class="control-start-copy">
        <span class="panel-kicker">{{ t('studioIntro') }}</span>
        <h2 id="control-start-title">{{ t('prepareDrawing') }}</h2>
        <div class="control-start-actions">
          <RouterLink class="btn btn-primary" :to="{ path: '/control', hash: '#' + drawing.destination }"><ArchiveIcon name="download" />{{ drawing.action }}</RouterLink>
          <RouterLink class="btn btn-ghost" to="/control#control-voice"><ArchiveIcon name="sound" />{{ t('voiceStatus', { status: pending || activeVoiceEngine }) }}</RouterLink>
          <RouterLink class="btn btn-quiet" to="/scene-explorer">{{ t('browseScenes') }}<ArchiveIcon name="chevron-down" class="control-forward-icon" /></RouterLink>
        </div>
      </div>
      <img :src="modelArt" width="512" height="512" class="control-start-art" alt="" />
      <ol class="control-start-steps" :aria-label="t('setupSteps')">
        <li :data-done="drawing.ready">
          <span><ArchiveIcon v-if="drawing.ready" name="success" /><template v-else>1</template></span>
          <div><strong>{{ t('drawingEngine') }}</strong><small>{{ drawing.badge }}</small></div>
        </li>
        <li :data-done="voiceOrChatReady">
          <span><ArchiveIcon v-if="voiceOrChatReady" name="success" /><template v-else>2</template></span>
          <div><strong>{{ t('voiceAndChat') }}</strong><small>{{ pending || (ttsOnline ? activeVoiceEngine : t(chatReady ? 'chatConnected' : 'configureIfNeeded')) }}</small></div>
        </li>
        <li>
          <span>3</span>
          <div><strong>{{ t('startCreating') }}</strong><small>{{ t('studioAndChat') }}</small></div>
        </li>
      </ol>
    </section>
    <section class="control-health" aria-labelledby="control-health-title" :aria-busy="checking">
      <span class="control-health-mark"><ArchiveIcon :name="statusError ? 'warning' : 'info'" /></span>
      <div><h2 id="control-health-title">{{ overviewFeedback.title }}</h2><p>{{ overviewFeedback.note }}</p></div>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="!canRecheckStatus" @click="recheckStatus"><ArchiveIcon name="refresh" />{{ t(serviceChecking ? 'checkingEllipsis' : 'refreshStatus') }}</button>
    </section>
    <section aria-labelledby="control-next-title">
      <div class="control-section-heading">
        <h2 id="control-next-title">{{ t('shortcuts') }}</h2>
      </div>
      <div class="control-feature-grid">
        <RouterLink v-for="feature in features" :key="feature.id" class="control-feature" data-control-motion :to="{ query: route.query, hash: '#' + (feature.destination || feature.id) }">
          <div class="control-feature-head">
            <ArchiveIcon :name="feature.icon" />
            <h3>{{ feature.title }}</h3>
            <span class="control-feature-badge">{{ feature.badge }}</span>
          </div>
          <p>{{ feature.description }}</p>
          <span class="control-feature-action">{{ feature.action }}<ArchiveIcon name="chevron-down" class="control-forward-icon" /></span>
        </RouterLink>
      </div>
    </section>
    <div class="control-bottom-links">
      <RouterLink data-control-motion :to="{ query: route.query, hash: '#control-services' }"><ArchiveIcon name="gear" />{{ t('services') }}</RouterLink>
      <RouterLink data-control-motion :to="{ query: route.query, hash: '#control-personalization' }"><ArchiveIcon name="palette" />{{ appearanceText('settings') }}</RouterLink>
      <RouterLink data-control-motion to="/prompt-builder"><ArchiveIcon name="spark" />{{ t('enterStudio') }}</RouterLink>
      <RouterLink data-control-motion to="/chat"><ArchiveIcon name="chat" />{{ t('openChat') }}</RouterLink>
    </div>
  </div>
</template>
<script setup lang="ts">
import { controlText as t } from '@/i18n/control'
import { appearanceText } from '@/i18n/appearance'
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import ArchiveIcon, { type ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import { useControlContext } from '@/composables/control/useControlContext'
import modelOriginal from '@/assets/illustrations/atelier-model-spot.webp'
import { useThemeIllustration } from '@/composables/useThemeIllustration'

const route = useRoute()
const { status } = useControlContext()
const {
  overviewFeedback, serviceChecking, statusLoaded, statusError, canRecheckStatus, recheckStatus,
  nativeRuntimeFilesReady, comfyOnline, imageProvider, ttsOnline, activeVoiceEngine, llamaOnline, ollamaOnline,
} = status
const modelArt = useThemeIllustration(modelOriginal, 'model')

const checking = computed(() => serviceChecking.value || (!statusLoaded.value && !statusError.value))
const pending = computed(() => checking.value ? t('checking') : statusError.value ? t('unconfirmed') : '')
const chatReady = computed(() => !pending.value && (llamaOnline.value || ollamaOnline.value))
const voiceOrChatReady = computed(() => !pending.value && (ttsOnline.value || chatReady.value))

// ComfyUI can be online for video while the selected image provider is missing.
// Keep the step, badge and primary link tied to the same confirmed provider.
const drawing = computed(() => {
  if (pending.value || !imageProvider.value) return {
    ready: false, badge: pending.value || t('unconfirmed'), destination: 'control-setup', action: t('openDrawingSettings'),
    description: t('drawingRequirements'),
  }
  if (imageProvider.value === 'comfy') return {
    ready: comfyOnline.value, badge: comfyOnline.value ? t('connected') : t('disconnected'),
    destination: comfyOnline.value ? 'control-comfy' : 'control-service-comfy',
    action: comfyOnline.value ? t('manageDrawingModels') : t('checkComfy'),
    description: t('comfyLocal'),
  }
  const ready = nativeRuntimeFilesReady.value
  if (imageProvider.value === 'remote') return {
    ready, badge: ready ? t('connected') : t('disconnected'), destination: 'control-remote', action: t('remoteSettings'),
    description: t('remoteResources'),
  }
  return {
    ready, badge: ready ? t('runtimeReady') : t('setupNeeded'), destination: 'control-inference',
    action: ready ? t('manageDrawingModels') : t('prepareLocal'),
    description: t('nativeRuntime'),
  }
})

const features = computed<Array<{ id: string; destination?: string; icon: ArchiveIconName; title: string; badge: string; description: string; action: string }>>(() => [
  {
    id: 'control-inference',
    destination: drawing.value.destination,
    icon: 'download',
    title: t('drawingModels'),
    badge: drawing.value.badge,
    description: drawing.value.description,
    action: drawing.value.action,
  },
  {
    id: 'control-voice',
    icon: 'sound',
    title: t('voiceReading'),
    badge: pending.value || activeVoiceEngine.value,
    description: t('voiceFeatures'),
    action: t('configureVoice'),
  },
  {
    id: 'setup-chat-options',
    icon: 'chat',
    title: t('localChat'),
    badge: pending.value || (chatReady.value ? t('connected') : t('optional')),
    description: t('chatModels'),
    action: t('configureChat'),
  },
  {
    id: 'control-share',
    icon: 'upload',
    title: t('guestAndLookbook'),
    badge: t('shareBadge'),
    description: t('shareDesc'),
    action: t('shareSettings'),
  },
])
</script>
