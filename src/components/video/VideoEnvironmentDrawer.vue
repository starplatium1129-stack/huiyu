<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute } from 'vue-router'
import type { VideoModelStatus, VideoStatusResponse } from '@/api/videoApi'
import type { StudioMode } from '@/composables/video/useVideoRequest'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import FluidTransition from '@/components/visual/FluidTransition.vue'
import { videoPromptToolsText as t } from '@/i18n/videoPromptTools'

const props = defineProps<{
  open: boolean
  status: VideoStatusResponse | null
  activeModel: VideoModelStatus | null
  selectedModelId: string
  selectedMode: StudioMode
  nativeVideo: boolean
  statusError: string
}>()
const emit = defineEmits<{ close: [] }>()
const route = useRoute()
const panel = ref<HTMLElement | null>(null)
const returnQuery = computed(() => ({
  ...(typeof route.query.job === 'string' ? { videoJob: route.query.job } : {}),
  ...(props.selectedMode === 'shots' ? { videoMode: 'shots' } : {}),
}))
const videoControlTarget = computed(() => ({
  path: '/control', hash: '#control-inference',
  query: { ...returnQuery.value, videoSetup: '1', model: props.selectedModelId },
}))
const comfyControlTarget = computed(() => ({
  path: '/control', hash: '#control-services', query: { ...returnQuery.value, engine: 'video' },
}))

defineExpose({ focusPanel: () => panel.value?.focus() })
</script>

<template>
  <FluidTransition small panel=".video-env-drawer">
  <section v-if="open" id="video-environment" ref="panel" class="video-panel video-env-drawer" tabindex="-1"
    aria-labelledby="video-environment-title" @keydown.esc.stop="emit('close')">
    <header class="video-panel-heading video-panel-heading--compact">
      <h2 id="video-environment-title">{{ t('envDrawerTitle') }}</h2>
      <button type="button" class="btn btn-ghost btn-sm" @click="emit('close')"><ArchiveIcon name="close" />{{ t('envDrawerCollapse') }}</button>
    </header>
    <div class="video-env-drawer-grid">
      <div>
        <p v-if="statusError" class="video-diagnostic-error">{{ statusError }}</p>
        <template v-if="activeModel">
          <strong>{{ activeModel.label }}</strong>
          <p>{{ activeModel.summary }}</p>
          <p v-if="activeModel.reason" class="video-diagnostic-error">{{ activeModel.reason }}</p>
        </template>
        <div class="video-env-links">
          <RouterLink v-if="status && !nativeVideo" class="btn btn-ghost btn-sm" :to="comfyControlTarget">{{ t('envOpenServices') }}</RouterLink>
          <RouterLink class="btn btn-ghost btn-sm" :to="videoControlTarget">
            {{ nativeVideo && !activeModel?.available ? t('envPrepareNative') : t('envEngineSettings') }}
          </RouterLink>
        </div>
      </div>
      <div v-if="activeModel?.requirements.length">
        <h3 class="field-label">{{ t('envRequiredResources') }}</h3>
        <ul class="video-resource-list">
          <li v-for="item in activeModel.requirements" :key="item">
            <code>{{ item }}</code><span v-if="activeModel.missing.includes(item)" class="video-diagnostic-error">{{ t('envResourceMissing') }}</span>
          </li>
        </ul>
      </div>
    </div>
  </section>
  </FluidTransition>
</template>

<style scoped>
.video-env-drawer { margin-bottom:var(--s-4); padding:var(--s-4); transform-origin:top center; --surface-enter-y:-8px; --surface-enter-scale:.99; }
.video-env-drawer:focus-visible { outline:2px solid var(--focus-color); outline-offset:2px; }
.video-panel-heading,.video-env-links { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); }
.video-panel-heading { margin-block-end:var(--s-3); }
h2 { margin:0; font-size:var(--fs-title-sm); }
.video-env-drawer-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr)); gap:var(--s-4); }
.video-env-drawer-grid p { margin:var(--s-1) 0; color:var(--text-secondary); overflow-wrap:anywhere; }
.video-env-links { justify-content:flex-start; margin-top:var(--s-2); }
.video-resource-list { display:grid; gap:var(--s-1); margin:var(--s-1) 0 0; padding-inline-start:var(--s-4); }
.video-resource-list code { overflow-wrap:anywhere; }
.video-env-drawer-grid .video-diagnostic-error { color:var(--danger-text,var(--text-primary)); }
.video-resource-list .video-diagnostic-error { margin-inline-start:var(--s-2); }
</style>
