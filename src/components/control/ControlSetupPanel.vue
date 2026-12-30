<template>
  <div class="control-panel-stack">
    <div ref="nativePanel" class="panel-card control-native-options">
      <InferenceSettingsPanel :active="active" :blocked="false" :settings-revision="0" @ready="nativeReady = true" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import InferenceSettingsPanel from '@/components/InferenceSettingsPanel.vue'

defineProps<{ active: boolean }>()
const route = useRoute()
const nativePanel = ref<HTMLElement | null>(null)
const nativeReady = ref(false)
const nativeLink = computed(() => ['#control-inference', '#control-image-resources', '#control-remote', '#control-setup'].includes(route.hash)
  || Boolean(route.query.resource || route.query.model || route.query.engine))

watch([() => route.fullPath, nativeLink, nativeReady], async () => {
  if (route.path !== '/control' || !nativeLink.value || !nativeReady.value) return
  const location = route.fullPath
  await nextTick()
  if (location !== route.fullPath || !nativePanel.value?.getClientRects().length) return
  const resource = route.query.resource || route.hash === '#control-image-resources'
    ? document.getElementById('control-image-resources') : null
  const remote = route.hash === '#control-remote' ? document.getElementById('control-remote') : null
  const target = remote?.getClientRects().length ? remote : resource?.getClientRects().length ? resource : nativePanel.value
  target.scrollIntoView({ block: 'start', behavior: 'instant' })
}, { immediate: true })
</script>

<style scoped>
.control-native-options { scroll-margin-top:var(--s-6); }
.control-native-options :deep(.inference-settings) { padding:0; border:0; box-shadow:none; }
@media(max-width:1000px) { .control-native-options { scroll-margin-top:100px; } }
</style>
