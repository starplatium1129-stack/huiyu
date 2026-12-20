<template>
  <form class="inference-form" :aria-label="inferenceEngineFieldsText('title')" data-disclosure-content @submit.prevent="emit('save')">
    <fieldset class="inference-group inference-paths" :disabled="controlsLocked || engineOverridden">
      <legend class="inference-legend">{{ inferenceEngineFieldsText('drawingEngine') }}</legend>
      <div class="studio-segments studio-segments--compact" role="radiogroup" :aria-label="inferenceEngineFieldsText('drawingEngine')">
        <AnimatedSelection target="[aria-checked='true']" />
        <button
          v-for="opt in engineOptions"
          :key="opt.value"
          type="button"
          role="radio"
          :tabindex="draft.engine === opt.value ? 0 : -1"
          :aria-checked="draft.engine === opt.value"
          :disabled="controlsLocked || engineOverridden"
          @click="emit('edit', { engine: opt.value })"
        >{{ opt.label }}</button>
      </div>
    </fieldset>

    <fieldset class="inference-group inference-paths" :disabled="controlsLocked">
      <legend class="inference-legend">{{ inferenceEngineFieldsText('filmEngine') }}</legend>
      <div class="studio-segments studio-segments--compact" role="radiogroup" :aria-label="inferenceEngineFieldsText('videoEngine')">
        <AnimatedSelection target="[aria-checked='true']" />
        <button
          v-for="opt in videoEngineOptions"
          :key="opt.value"
          type="button"
          role="radio"
          :tabindex="draft.videoEngine === opt.value ? 0 : -1"
          :aria-checked="draft.videoEngine === opt.value"
          :disabled="controlsLocked"
          @click="emit('edit', { videoEngine: opt.value })"
        >{{ opt.label }}</button>
      </div>
    </fieldset>

    <div v-if="draft.engine === 'remote'" class="inference-field inference-paths">
      <label for="inference-remote-url">{{ inferenceEngineFieldsText('remoteAddress') }}</label>
      <input id="inference-remote-url" v-model.trim="remoteUrl" class="input input-mono" type="url" name="remoteUrl" required
        placeholder="http://100.x.x.x:3211" autocomplete="off" autocapitalize="off" spellcheck="false"
        :disabled="controlsLocked" />
    </div>

    <label v-if="draft.engine === 'native'" class="inference-remote-toggle inference-paths">
      <input v-model="remoteServe" type="checkbox" :disabled="controlsLocked" />
      <span>{{ inferenceEngineFieldsText('acceptRemote') }}</span>
    </label>

    <div v-if="draft.engine === 'native' && draft.remoteServe" class="inference-field">
      <label for="inference-remote-port">{{ inferenceEngineFieldsText('port') }}</label>
      <input id="inference-remote-port" v-model.number="remotePort" class="input input-mono" type="number" min="1" max="65535" :disabled="controlsLocked" />
    </div>

    <div v-if="draft.engine === 'remote' || draft.remoteServe" class="inference-field inference-paths">
      <label for="inference-remote-key">{{ inferenceEngineFieldsText('key') }}</label>
      <div class="inference-key-row">
        <input id="inference-remote-key" v-model.trim="remoteKey" class="input input-mono" :type="showRemoteKey ? 'text' : 'password'"
          name="remoteKey" required minlength="64" maxlength="64" pattern="[0-9A-Fa-f]{64}"
          autocomplete="off" autocapitalize="off" spellcheck="false" :disabled="controlsLocked" />
        <button class="btn btn-quiet btn-sm" type="button" @click="showRemoteKey = !showRemoteKey">{{ showRemoteKey ? inferenceEngineFieldsText('hide') : inferenceEngineFieldsText('show') }}</button>
        <button v-if="draft.remoteServe" class="btn btn-quiet btn-sm" type="button" :disabled="controlsLocked" @click="generateRemoteKey">{{ inferenceEngineFieldsText('generate') }}</button>
      </div>
    </div>

    <div v-if="videoSetupRequested || draft.engine === 'remote'" class="inference-actions">
      <button v-if="videoSetupRequested" class="btn btn-quiet btn-sm" type="button" :disabled="videoPathsLocked" @click="emit('videoPaths')">{{ inferenceEngineFieldsText('modelPaths') }}</button>
      <RouterLink v-if="videoSetupRequested" class="btn btn-quiet btn-sm" :to="videoReturnTarget">{{ inferenceEngineFieldsText('backToVideo') }}</RouterLink>
      <button v-if="draft.engine === 'remote' && !showLocalPreparation" class="btn btn-quiet btn-sm" type="button" :disabled="localPreparationLocked" @click="emit('localPreparation')">{{ inferenceEngineFieldsText('prepareLocal') }}</button>
    </div>
  </form>
</template>

<script setup lang="ts">
import { inferenceEngineFieldsText } from '@/i18n/inferenceEngineFields'

import { computed, ref } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import type { InferenceSettings } from '@/types/generation'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'

const props = defineProps<{
  draft: InferenceSettings
  controlsLocked: boolean
  engineOverridden: boolean
  videoSetupRequested: boolean
  videoReturnTarget: RouteLocationRaw
  videoPathsLocked: boolean
  showLocalPreparation: boolean
  localPreparationLocked: boolean
}>()
const emit = defineEmits<{
  edit: [patch: Partial<InferenceSettings>]; save: []; videoPaths: []; localPreparation: []
}>()
// Writable lenses preserve native v-model composition, trim and number handling;
// the owner applies each edit to the same draft used by save/revert and route recovery.
function field<K extends 'remoteUrl' | 'remoteKey' | 'remotePort' | 'remoteServe'>(key: K) {
  return computed({ get: () => props.draft[key], set: (value: InferenceSettings[K]) => emit('edit', { [key]: value }) })
}
const remoteUrl = field('remoteUrl'), remoteKey = field('remoteKey')
const remotePort = field('remotePort'), remoteServe = field('remoteServe')
const showRemoteKey = ref(false)
function generateRemoteKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  remoteKey.value = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  showRemoteKey.value = true
}

const engineOptions = computed(() => [
  { value: 'native', label: inferenceEngineFieldsText('native') },
  { value: 'remote', label: inferenceEngineFieldsText('remote') },
  { value: 'comfy', label: 'ComfyUI' },
] as const)
const videoEngineOptions = computed(() => [
  { value: 'native', label: inferenceEngineFieldsText('native') },
  { value: 'comfy', label: 'ComfyUI' },
] as const)
</script>

<style scoped>
.inference-form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-4); padding-block: var(--s-2) var(--s-3); }
.inference-paths { grid-column: 1 / -1; }
.inference-remote-toggle { display: flex; align-items: center; gap: var(--s-2); color: var(--text-primary); font-size: var(--fs-label-sm); }
.inference-key-row { display: flex; align-items: center; gap: var(--s-2); min-inline-size: 0; }
.inference-key-row input { flex: 1 1 auto; }
.inference-settings .btn { flex-shrink: 0; white-space: nowrap; }

@container (max-width: 640px) {
  .inference-form { grid-template-columns: minmax(0, 1fr); }
}
</style>
