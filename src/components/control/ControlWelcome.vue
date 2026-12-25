<template>
  <div class="control-panel-stack control-overview-bento">
    <section
      class="control-hero-bento"
      aria-labelledby="control-hero-title"
      :aria-busy="checking"
      :data-tone="heroTone"
    >
      <div class="control-hero-main">
        <div class="control-hero-status-row">
          <span class="control-hero-pill" :data-tone="heroTone">
            <span class="control-status-dot" aria-hidden="true" />
            <span>{{ drawing.badge }}</span>
          </span>
          <button
            class="btn btn-quiet btn-sm"
            type="button"
            :disabled="!canRecheckStatus"
            @click="recheckStatus"
          >
            <ArchiveIcon name="refresh" />{{ t(serviceChecking ? 'checkingEllipsis' : 'refreshStatus') }}
          </button>
        </div>
        <h2 id="control-hero-title">{{ overviewFeedback.title }}</h2>
        <p class="control-hero-note">{{ overviewFeedback.note }}</p>
        <div class="control-hero-actions">
          <RouterLink
            class="btn btn-primary"
            :to="drawing.ready ? '/prompt-builder' : { path: '/control', hash: '#' + drawing.destination }"
          >
            <ArchiveIcon :name="drawing.ready ? 'spark' : 'download'" />
            {{ drawing.ready ? t('enterStudio') : drawing.action }}
          </RouterLink>
          <RouterLink
            class="btn btn-ghost"
            :to="drawing.ready ? { path: '/control', hash: '#' + drawing.destination } : '/chat'"
          >
            <ArchiveIcon :name="drawing.ready ? 'gear' : 'chat'" />
            {{ drawing.ready ? drawing.action : t('openChat') }}
          </RouterLink>
        </div>
      </div>

      <div class="control-hero-aside">
        <img :src="modelArt" width="256" height="256" class="control-hero-art" alt="" />
        <div class="control-hero-vitals" role="list" :aria-label="t('shortcuts')">
          <RouterLink
            v-for="vital in vitals"
            :key="vital.id"
            role="listitem"
            class="control-vital-row"
            :to="{ path: '/control', hash: '#' + vital.destination }"
          >
            <span class="control-vital-dot" :data-ready="vital.ready ? 'true' : undefined" aria-hidden="true" />
            <span class="control-vital-label">{{ vital.label }}</span>
            <span class="control-vital-value">{{ vital.value }}</span>
          </RouterLink>
        </div>
      </div>
    </section>

    <section aria-labelledby="control-bento-title">
      <div class="control-section-heading">
        <h2 id="control-bento-title">{{ t('shortcuts') }}</h2>
      </div>
      <div class="control-feature-grid">
        <RouterLink
          v-for="feature in features"
          :key="feature.id"
          class="control-feature"
          data-control-motion
          :to="{ query: route.query, hash: '#' + (feature.destination || feature.id) }"
        >
          <div class="control-feature-head">
            <span class="control-feature-icon" aria-hidden="true"><ArchiveIcon :name="feature.icon" /></span>
            <span class="control-feature-badge" :data-ready="feature.ready ? 'true' : undefined">{{ feature.badge }}</span>
          </div>
          <div class="control-feature-body">
            <h3>{{ feature.title }}</h3>
            <p>{{ feature.description }}</p>
          </div>
          <span class="control-feature-action">
            <span>{{ feature.action }}</span>
            <ArchiveIcon name="chevron-down" class="control-forward-icon" />
          </span>
        </RouterLink>
      </div>
    </section>

    <div class="control-quick-launch">
      <RouterLink class="btn btn-quiet btn-sm" to="/prompt-builder"><ArchiveIcon name="spark" />{{ t('enterStudio') }}</RouterLink>
      <RouterLink class="btn btn-quiet btn-sm" to="/chat"><ArchiveIcon name="chat" />{{ t('openChat') }}</RouterLink>
      <RouterLink class="btn btn-quiet btn-sm" to="/scene-explorer"><ArchiveIcon name="image" />{{ t('browseScenes') }}</RouterLink>
    </div>
  </div>
</template>
<script setup lang="ts">
import { controlText as t } from '@/i18n/control'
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
const voiceReady = computed(() => !pending.value && ttsOnline.value)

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

const heroTone = computed(() => statusError.value ? 'warn' : drawing.value.ready ? 'ready' : 'info')

const vitals = computed(() => [
  { id: 'draw', label: t('drawingEngine'), value: drawing.value.badge, ready: drawing.value.ready, destination: drawing.value.destination },
  { id: 'voice', label: t('voiceAndChat'), value: pending.value || activeVoiceEngine.value, ready: voiceReady.value, destination: 'control-voice' },
  { id: 'chat', label: t('localChat'), value: pending.value || (chatReady.value ? t('chatConnected') : t('configureIfNeeded')), ready: chatReady.value, destination: 'setup-chat-options' },
])

const features = computed<Array<{ id: string; destination?: string; icon: ArchiveIconName; title: string; badge: string; ready?: boolean; description: string; action: string }>>(() => [
  {
    id: 'control-inference',
    destination: drawing.value.destination,
    icon: 'download',
    title: t('drawingModels'),
    badge: drawing.value.badge,
    ready: drawing.value.ready,
    description: drawing.value.description,
    action: drawing.value.action,
  },
  {
    id: 'control-voice',
    icon: 'sound',
    title: t('voiceReading'),
    badge: pending.value || activeVoiceEngine.value,
    ready: voiceReady.value,
    description: t('voiceFeatures'),
    action: t('configureVoice'),
  },
  {
    id: 'setup-chat-options',
    icon: 'chat',
    title: t('localChat'),
    badge: pending.value || (chatReady.value ? t('connected') : t('optional')),
    ready: chatReady.value,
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
