<template>
  <div class="control-panel-stack">
    <div class="setup-engine-switch studio-segments" role="group" :aria-label="controlSetupPanelText('entry')">
      <AnimatedSelection />
      <button class="setup-engine-option" type="button" :aria-pressed="mode === 'native'" :title="controlSetupPanelText('quick')" @click="choose('native')">
        <ArchiveIcon name="spark" /><span>{{ controlSetupPanelText('quick') }}</span>
      </button>
      <button class="setup-engine-option" type="button" :aria-pressed="mode === 'chat'" :title="controlSetupPanelText('chat')" @click="choose('chat')">
        <ArchiveIcon name="chat" /><span>{{ controlSetupPanelText('chat') }}</span>
      </button>
      <button class="setup-engine-option" type="button" :aria-pressed="mode === 'comfy'" :title="controlSetupPanelText('advanced')" @click="choose('comfy')">
        <ArchiveIcon name="model" /><span>{{ controlSetupPanelText('advanced') }}</span>
      </button>
    </div>
    <p v-if="!mode" class="tw:text-label-sm tw:text-secondary" role="status">{{ controlSetupPanelText('checking') }}</p>
    <div v-if="localVisited || recoverLocal" v-show="mode === 'comfy' || mode === 'chat'" class="panel-card">
      <AvailableDrawingModels v-if="mode === 'comfy' && status.imageProvider.value === 'comfy' && !localBusy" provider="comfy" :active="active" />
      <AsyncPanel :loader="loadLocalSetup" :label="mode === 'chat' ? controlSetupPanelText('chatLocal') : controlSetupPanelText('local')" v-slot="{ component }"><component :is="component" :blocked="nativeBusy" :settings-revision="nativeRevision" :focus-mode="mode === 'chat' ? 'chat' : 'comfy'" @busy="localBusy = $event" @configured="localRevision++" /></AsyncPanel>
    </div>
    <div v-if="nativeVisited" v-show="mode === 'native'" ref="nativePanel" class="panel-card control-native-options">
      <InferenceSettingsPanel :active="active && mode === 'native'" :blocked="localBusy" :settings-revision="localRevision" @busy="nativeBusy = $event" @configured="nativeRevision++" @ready="nativeReady = true" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { controlSetupPanelText } from '@/i18n/controlSetupPanel'

import { computed, nextTick, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import InferenceSettingsPanel from '@/components/InferenceSettingsPanel.vue'
import AvailableDrawingModels from './AvailableDrawingModels.vue'
import { isInferenceSetupOperation } from '@/api/inferenceSetupApi'
import { useControlContext } from '@/composables/control/useControlContext'
const props = defineProps<{ active: boolean; recoverLocal: boolean }>()
const route = useRoute()
const { status } = useControlContext()
const loadLocalSetup = () => import('@/components/LocalSetupPanel.vue')
const nativePanel = ref<HTMLElement | null>(null)
// A pending provider is not a first visit to either setup workflow.
const mode = ref<'native' | 'chat' | 'comfy' | null>(null)
const nativeVisited = ref(false), localVisited = ref(false), chosen = ref(false)
const nativeBusy = ref(false), localBusy = ref(false)
const nativeRevision = ref(0), localRevision = ref(0)
const nativeReady = ref(false)
const chatLink = computed(() => route.hash === '#setup-chat-options')
const comfyLink = computed(() => route.hash === '#control-comfy')
const nativeLink = computed(() => ['#control-inference', '#control-image-resources', '#control-remote'].includes(route.hash)
  || ['', '#control-setup'].includes(route.hash) && (route.query.resource || route.query.engine === 'native'
    || ['anima', 'krea2'].includes(String(route.query.engine)) && (status.imageProvider.value === 'native' || status.imageProvider.value === 'remote')
    || /^(anima-.*-sdcpp|moss-image-base-sdcpp|moss-miaomiao-.*|anima-miaomiao-.*|anima-yume-.*|anima-base-.*|anima-aesthetic-.*|krea2|qwen-image|wan2\.2-i2v-a14b-gguf|flux-kontext-dev|minimax-h3-image-q4)/.test(String(route.query.model ?? ''))))
function choose(value: 'native' | 'chat' | 'comfy') { chosen.value = true; mode.value = value }
watch(mode, value => {
  if (value === 'native') nativeVisited.value = true
  if (value === 'comfy' || value === 'chat') localVisited.value = true
})
watch([() => route.fullPath, () => props.active, status.imageProvider, status.statusLoaded, status.statusError], ([path, active], [previous]) => {
  // A saved ComfyUI/chat receipt mounts only its own observer in the background.
  // A slow first probe must not undo a manual selection made while waiting.
  if (!active || (chosen.value && path === previous)) return
  if (nativeLink.value) mode.value = 'native'
  else if (chatLink.value) mode.value = 'chat'
  else if (comfyLink.value) mode.value = 'comfy'
  else if (!chosen.value && (status.statusLoaded.value || status.statusError.value)) {
    mode.value = status.imageProvider.value === 'comfy' ? 'comfy' : 'native'
  }
}, { immediate: true })
watch([() => route.fullPath, nativeLink, nativeReady], async () => {
  if (route.path !== '/control' || !nativeLink.value || !nativeReady.value) return
  const location = route.fullPath
  await nextTick()
  // Explicit native links land on their owner; background recovery never scrolls.
  if (location !== route.fullPath || !nativePanel.value?.getClientRects().length) return
  const resource = route.query.resource || route.hash === '#control-image-resources'
    ? document.getElementById('control-image-resources') : null
  const remote = route.hash === '#control-remote' ? document.getElementById('control-remote') : null
  const target = remote?.getClientRects().length ? remote : resource?.getClientRects().length ? resource : nativePanel.value
  target.scrollIntoView({ block: 'start', behavior: 'instant' })
}, { immediate: true })
watch(status.operation, operation => {
  if (isInferenceSetupOperation(operation) && operation.status === 'running') mode.value = 'native'
}, { immediate: true })
</script>

<style scoped>
.setup-engine-switch { align-self:start; max-inline-size:100%; flex-wrap:wrap; padding:var(--s-1); }
.setup-engine-switch button { min-height:var(--control-height); }
.setup-engine-option { display:inline-flex; align-items:center; gap:var(--s-2); min-inline-size:0; }
.setup-engine-option .archive-icon { flex:0 0 auto; width:1rem; height:1rem; }
.setup-engine-option span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.control-native-options { scroll-margin-top:var(--s-6); }
.control-native-options :deep(.inference-settings) { padding:0; border:0; box-shadow:none; }
@media(max-width:1000px) { .control-native-options { scroll-margin-top:100px; } }
</style>
