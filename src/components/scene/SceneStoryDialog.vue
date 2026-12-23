<template>
  <SceneArtworkViewer ref="viewer" v-model="selectedId" :items="scene ? previews : []" :source-image="sourceImage" @after-close="releaseStory">
    <template v-if="displayedScene" #info>
      <div class="viewer-meta">{{ sceneCharacterName(displayedScene) }} · {{ sceneSeasonLabel(displayedScene.season) }} · {{ sceneTimeLabel(displayedScene.timeOfDay) }} · {{ localizeCoreSceneDetail(displayedScene.id)?.emotion || displayedScene.emotion }}</div>
      <section class="viewer-section"><h3>{{ t('sceneStory') }}</h3><p class="viewer-story scene-story">{{ localizeCoreSceneDetail(displayedScene.id)?.story || displayedScene.story || '' }}</p></section>
      <div class="viewer-actions">
        <RouterLink class="btn btn-primary" :to="'/prompt-builder?scene=' + encodeURIComponent(displayedScene.id)"><ArchiveIcon name="spark" />{{ t('drawThisScene') }}</RouterLink>
        <RouterLink class="btn btn-ghost" :to="quickCreateUrl(displayedScene.id)"><ArchiveIcon name="lightning" />{{ t('quickDraw') }}</RouterLink>
      </div>
    </template>
  </SceneArtworkViewer>
</template>

<script setup lang="ts">
import { sceneExplorerText as t } from '@/i18n/sceneExplorer'
import { computed, ref, watch } from 'vue'
import SceneArtworkViewer from './SceneArtworkViewer.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { sceneCharacterName, sceneSeasonLabel, sceneTimeLabel, type ExplorerScene } from '@/composables/scene/useSceneExplorerFilters'
import { quickCreateUrl } from '@/utils/artworkNavigation'
import { localizeCoreSceneDetail, localizeSceneTitle } from '@/i18n/dataDisplay'

const props = withDefaults(defineProps<{ scenes?: ExplorerScene[] }>(), { scenes: () => [] })
const emit = defineEmits<{ 'after-close': [] }>()
const scene = defineModel<ExplorerScene | null>({ required: true })
const viewer = ref<InstanceType<typeof SceneArtworkViewer> | null>(null)
const displayedScene = ref(scene.value)
const openingScene = ref(scene.value)
watch([scene, () => props.scenes], ([value, items], previous) => {
  if (openingScene.value) openingScene.value = items.find(item => item.id === openingScene.value?.id) ?? openingScene.value
  if (!value) return
  const current = items.find(item => item.id === value.id) ?? value
  if (!previous?.[0] || openingScene.value?.id === value.id) openingScene.value = current
  displayedScene.value = current
}, { immediate: true, flush: 'sync' })
const available = computed(() => {
  // An out-of-filter entry remains reachable after browsing the next scene.
  const extras = [openingScene.value, displayedScene.value].filter((item, index, items): item is ExplorerScene =>
    !!item && !props.scenes.some(scene => scene.id === item.id) && items.findIndex(scene => scene?.id === item.id) === index)
  return extras.length ? [...extras, ...props.scenes] : props.scenes
})
const selectedId = computed({
  get: () => scene.value?.id ?? null,
  set: id => { scene.value = id ? available.value.find(item => item.id === id) ?? null : null },
})
const previews = computed(() => available.value.map(item => {
  const id = item.id.toLowerCase().replace(/[^a-z0-9_-]/g, '')
  return { id: item.id, title: localizeSceneTitle(item.id, item.title || t('untitledScene')), src: `/scene-showcase/images/${id}.jpg`,
    previewSrc: `/scene-showcase/thumbs/${id}.jpg` }
}))
function releaseStory() {
  if (scene.value) return
  displayedScene.value = null; openingScene.value = null
  emit('after-close')
}
function sourceImage(id: string) {
  const key = CSS.escape(id)
  return document.querySelector<HTMLImageElement>(`.sc[data-scene-id="${key}"] img,.inspiration-deck-image[data-scene-id="${key}"] img`)
}
function capture(event: MouseEvent) {
  const card = (event.target as HTMLElement).closest<HTMLElement>('.sc, .inspiration-deck-image')
  const id = card?.dataset.sceneId
  if (id) viewer.value?.capture(card?.querySelector<HTMLImageElement>('img') ?? null, id)
}
defineExpose({ capture })
</script>

<style scoped>
.scene-story { white-space:pre-line; }
</style>
