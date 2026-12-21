<template>
  <TabsRoot v-model="active" as-child :unmount-on-hide="false"><section class="material-drawer" :aria-label="t('creationMaterials')">
    <div class="material-heading">
      <span><i class="workbench-heading-icon" aria-hidden="true"><ArchiveIcon name="scene" /></i>{{ t('creationMaterials') }}</span>
      <button v-if="compact" class="btn btn-quiet btn-sm" type="button" aria-controls="drawing-canvas" @click="$emit('back', $event)"><ArchiveIcon name="image" />{{ t('backToCanvas') }}</button>
    </div>
    <TabsList class="workbench-tabs material-switch" :aria-label="t('materialTabs')">
      <AnimatedSelection variant="underline" />
      <TabsTrigger v-for="item in sections" :key="item.id" :value="item.id" as-child><button type="button" data-spring-button
        :id="`material-tab-${item.id}`" :aria-controls="`material-${item.id}`" :title="item.label"
        @pointerenter="warmSection(item.id)" @focus="warmSection(item.id)">
        <ArchiveIcon :name="item.icon" /><span class="studio-control-label">{{ item.label }}</span>
      </button></TabsTrigger>
    </TabsList>
    <!-- 预热或选中后保留面板和输入。用 v-show 控制显隐，避免在挂载时同步测量退出动画。 -->
    <template v-for="item in sections" :key="item.id">
      <div v-if="visited.has(item.id) || warmed.has(item.id)" v-show="active === item.id" :id="`material-${item.id}`"
        role="tabpanel" tabindex="0" data-orientation="horizontal" :data-state="active === item.id ? 'active' : 'inactive'"
        v-content-motion:up="active === item.id" class="material-content" :aria-labelledby="`material-tab-${item.id}`">
        <DeferredPanel :active="visible && active === item.id" :warm="visible && warmed.has(item.id)"><slot :name="item.id" :active="visible && active === item.id" /></DeferredPanel>
      </div>
    </template>
    <div class="material-footer"><slot name="footer" /></div>
  </section></TabsRoot>
</template>

<script setup lang="ts">
import { drawingText as t } from '@/i18n/drawing'
import { computed, reactive, ref, watch, nextTick } from 'vue'
import DeferredPanel from './DeferredPanel.vue'
import { TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import ArchiveIcon, { type ArchiveIconName } from '../visual/ArchiveIcon.vue'
import AnimatedSelection from '../visual/AnimatedSelection.vue'
import { scrollBehavior } from '@/utils/motionPreference'

const props = defineProps<{ expert: boolean; visible: boolean; compact?: boolean; sceneContext?: string }>()
const emit = defineEmits<{ back: [event: MouseEvent]; prefetch: [section: string] }>()
const active = ref(props.sceneContext ? 'scenes' : 'character')
const visited = reactive(new Set<string>([active.value]))
const warmed = reactive(new Set<string>())
watch(active, value => { visited.add(value) }, { flush: 'sync' })
function warmSection(section: string) {
  emit('prefetch', section)
  if (props.visible && section !== active.value) warmed.add(section)
}
async function selectSection(section: string) {
  if (!sections.value.some(item => item.id === section)) return
  active.value = section
  await nextTick()
  const button = document.getElementById(`material-tab-${section}`)
  button?.focus({ preventScroll: true })
  const drawer = button?.closest<HTMLElement>('.material-drawer')
  if (!drawer) return
  const rect = drawer.getBoundingClientRect()
  const top = parseFloat(getComputedStyle(drawer).scrollMarginTop) || 0
  if (rect.top < top || rect.top > innerHeight - 100) drawer.scrollIntoView({ block: 'start', behavior: scrollBehavior() })
}
watch(() => props.sceneContext, value => { if (value) active.value = 'scenes' })
defineExpose({ selectSection, activeSection: computed(() => active.value) })
const sections = computed(() => {
  const items: Array<{ id: string; label: string; icon: ArchiveIconName }> = [
    { id: 'character', label: t('charactersTab'), icon: 'character' },
    { id: 'scenes', label: t('scenesTab'), icon: 'scene' },
    { id: 'story', label: t('descriptionTab'), icon: 'spark' },
  ]
  if (props.expert) items.push({ id: 'history', label: t('historyTab'), icon: 'gallery' })
  return items
})
watch(() => props.expert, value => {
  if (!value && active.value === 'history') active.value = 'character'
})
</script>

<style scoped>
.material-drawer { min-width:0; container:materials / inline-size; overflow:clip; scroll-margin-top:inherit; }
.material-heading { display:flex; justify-content:space-between; align-items:center; gap:var(--s-2); }
.material-content { padding:var(--s-4); }
.material-footer { flex:none; padding:var(--s-2) var(--s-4); border-top:1px solid var(--border-soft); }
.material-footer :deep(button) { font-size:var(--fs-label-xs); }
</style>
