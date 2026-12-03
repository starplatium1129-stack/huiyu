<script setup lang="ts">
import { onActivated, watch } from 'vue'
import { useOriginalImage } from '@/composables/useOriginalImage'

const props = defineProps<{ imageId: string }>()
const { url, error, session, load } = useOriginalImage()

function read() {
  const id = props.imageId
  void load({ current: () => props.imageId === id, read: (signal, repository) => repository.getImage(id, signal) })
}
watch([() => props.imageId, session], read, { immediate: true })
onActivated(() => { if (!url.value) read() })
</script>

<template>
  <img v-if="url" class="video-reference-preview" :src="url" alt="" decoding="async" loading="lazy" />
  <span v-else class="field-hint" role="status">{{ error ? '暂时无法读取' : '正在读取…' }}</span>
</template>
