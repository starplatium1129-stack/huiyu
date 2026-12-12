<template>
  <li class="dock-recipe-card" :draggable="dock.canSend.value" @dragstart="dock.startDrag($event, recipe)" @dragend="dock.endDrag">
    <div class="dock-recipe-thumb">
      <img v-if="image && !failed" :src="image" alt="" loading="lazy" decoding="async" @error="failed = true" />
      <ArchiveIcon v-else :name="recipe.kind === 'artwork' ? 'image' : 'scene'" />
    </div>
    <div class="dock-recipe-info"><strong>{{ title }}</strong><small v-if="detail">{{ detail }}</small>
      <button type="button" class="btn btn-ghost btn-sm" :disabled="!dock.canSend.value"
        :aria-label="'填入当前画布：' + title" @click="dock.send(recipe)">填入当前画布</button>
    </div>
  </li>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import type { StudioDockRecipe } from './studioDockContract'
import { useStudioDock } from './useStudioDock'
const props = defineProps<{ title: string; detail?: string; image?: string; recipe: StudioDockRecipe }>()
const dock = useStudioDock()!
const failed = ref(false)
watch(() => props.image, () => { failed.value = false })
</script>

<style scoped>
.dock-recipe-card { display:grid; grid-template-columns:50px minmax(0,1fr); gap:var(--s-2); padding:var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-surface); min-width:0; }
.dock-recipe-card[draggable='true'] { cursor:grab; }
.dock-recipe-thumb { display:grid; place-items:center; align-self:start; width:50px; height:56px; overflow:hidden; border-radius:var(--r-sm); color:var(--text-secondary); background:var(--bg-elevated, var(--bg-base)); }
.dock-recipe-thumb img { width:100%; height:100%; object-fit:cover; }
.dock-recipe-info { display:grid; justify-items:start; gap:var(--s-1); min-width:0; }
.dock-recipe-info strong,.dock-recipe-info small { overflow-wrap:anywhere; }
.dock-recipe-info small { color:var(--text-secondary); }
</style>
