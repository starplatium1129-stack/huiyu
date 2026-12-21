<template>
  <div class="panel step-panel" id="stepStory">
    <label class="panel-title" for="directorStoryInput">{{ panelText('story') }}</label>
    <textarea id="directorStoryInput" class="story-input" v-model="pb.story"
      :aria-label="panelText('story')"
      :placeholder="panelText('storyHint')"
      spellcheck="false"
      autocorrect="off"
      autocapitalize="off"
      @input="onStoryInput"></textarea>
    <label class="visual-description-label" for="visualDescription">{{ panelText('description') }}</label>
    <textarea id="visualDescription" class="visual-description-input" v-model="pb.visualDescription"
      :placeholder="panelText('visualHint')"
      spellcheck="false"
      autocorrect="off"
      autocapitalize="off"></textarea>
    <div v-if="pb.activeScene" class="scene-context">
      <span class="scene-context-title">{{ pb.activeScene.title }}</span>
      <button class="btn btn-quiet btn-sm" type="button" @click="detachScene()"><ArchiveIcon name="close" />{{ panelText('detach') }}</button>
    </div>
    <div class="story-chips">
      <button v-for="s in storyChips" :key="s" type="button" class="btn btn-ghost btn-sm story-chip"
        @click="pb.setStory(s)">{{ s }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { drawingScenePanelsText as panelText } from '@/i18n/drawingScenePanels'
import { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import { computed, onMounted } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
const storyChipKeys = ['storyChip1', 'storyChip2', 'storyChip3', 'storyChip4'] as const
const storyChips = computed(() => storyChipKeys.map(key => panelText(key)))

const pb = usePromptBuilderStore()
const emit = defineEmits<{ ready: [] }>()
onMounted(() => emit('ready'))

function detachScene() {
  if (!pb.sceneId) return
  pb.clearScene({ keepStory: true })
  pb.flash(panelText('detached'))
}

function onStoryInput() {
  if (pb.sceneId && pb.story !== pb.sceneBaseStory) {
    detachScene()
  }
}
</script>

<style>
/* Native editing fields and shared buttons keep the Studio control family. */
.pb :is(.story-input,.visual-description-input) { width:100%; min-height:96px; padding:var(--s-3); }
.pb .visual-description-label { display:block; margin:var(--s-4) 0 var(--s-2); color:var(--text-secondary); font-size:var(--fs-label); }
.pb .scene-context { display:grid; gap:var(--s-2); min-width:0; margin-top:var(--s-2); padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); color:var(--text-secondary); font-size:var(--fs-label); line-height:var(--lh-label); }
.pb .scene-context-title { min-width:0; overflow-wrap:anywhere; color:var(--text-primary); }
.pb .scene-context > .btn { justify-self:start; max-width:100%; white-space:normal; text-align:left; }
.pb .story-chips { display:flex; flex-wrap:wrap; gap:var(--s-2); margin-top:var(--s-3); }
.pb .story-chip { justify-content:flex-start; max-width:100%; white-space:normal; text-align:left; line-height:var(--lh-label); }
/* Touch editing retains the iOS zoom safeguard without changing desktop text. */
@media (max-width:768px) and (pointer:coarse) {
  .pb :is(.story-input,.visual-description-input) { font-size:var(--fs-ios-control); }
  .pb .story-chip { min-height:44px; }
}
</style>
