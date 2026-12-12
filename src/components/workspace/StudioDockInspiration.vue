<template>
  <div class="dock-inspiration">
    <label for="studio-dock-character">角色与场景</label>
    <StudioSelect id="studio-dock-character" v-model="characterId" label="角色与场景" :options="options" />
    <p v-if="loading" role="status">正在读取灵感卡片…</p>
    <div v-else-if="error"><p role="alert">{{ error }}</p><button type="button" class="btn btn-ghost btn-sm" @click="revision++">重试</button></div>
    <p v-else-if="!cards.length">这位角色暂无可速选的场景。</p>
    <ul v-else role="list">
      <StudioDockRecipeCard v-for="item in cards" :key="item.id" :title="item.title" :detail="item.detail" :image="item.image" :recipe="item.recipe" />
    </ul>
    <RouterLink class="btn btn-ghost btn-sm" to="/popular-scenes">浏览完整场景库</RouterLink>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import { useSceneStore } from '@/stores/sceneStore'
import { defaultOutfit } from '@/utils/popularContent'
import { popularPortraitSrc } from '@/utils/popularPortraitSource'
import { resolveRuntimeUrl } from '@/platform/runtimeUrl'
import StudioDockRecipeCard from './StudioDockRecipeCard.vue'
import { readStudioDockScenes } from './studioDockScenes'
import type { StudioDockRecipe } from './studioDockContract'

type Card = { id: string; title: string; detail?: string; image?: string; recipe: StudioDockRecipe }
const store = useSceneStore()
const characterId = ref('studio'), revision = ref(0), loading = ref(false), error = ref('')
const cards = shallowRef<Card[]>([])
const options = computed(() => [{ value: 'studio', label: '工作室精选' }, ...store.popularCharacters.map(char => ({ value: char.id, label: char.displayName }))])
watch([characterId, revision, () => store.version], ([id], _, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  loading.value = true; error.value = ''; cards.value = []
  async function load(): Promise<Card[]> {
    if (id === 'studio') {
      void store.loadPopularCharacters('low').catch(() => {})
      const scenes = await readStudioDockScenes(store)
      return scenes.slice(0, 8)
        .map(scene => ({ id: scene.id, title: String(scene.title || scene.id), detail: String(scene.category || ''),
          recipe: { kind: 'scene', sceneId: scene.id } }))
    }
    await store.loadBlueprintCharacter(id)
    const character = store.popularCharacters.find(item => item.id === id)
    if (!character?.outfits.length) return []
    return store.blueprintsForCharacter(id).filter(scene => !scene.adult).slice(0, 8).map(scene => {
      const outfit = character.outfits.find(item => item.id === scene.outfitId) ?? defaultOutfit(character)
      return { id: scene.id, title: scene.title, detail: character.displayName + ' · ' + outfit.name,
        image: resolveRuntimeUrl(popularPortraitSrc(id)), recipe: { kind: 'blueprint', characterId: id, outfitId: outfit.id, blueprintId: scene.id } }
    })
  }
  void load().then(value => { if (current) cards.value = value }).catch(() => { if (current) error.value = '暂时无法读取场景目录。' })
    .finally(() => { if (current) loading.value = false })
}, { immediate: true })
</script>

<style scoped>
.dock-inspiration { display:grid; align-content:start; gap:var(--s-2); }
.dock-inspiration label { color:var(--text-secondary); font-size:var(--fs-label); }
.dock-inspiration ul { display:grid; gap:var(--s-2); margin:0; padding:0; list-style:none; }
.dock-inspiration p { margin:0; }
</style>
