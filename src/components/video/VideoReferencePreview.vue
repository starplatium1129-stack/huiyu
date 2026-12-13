<script setup lang="ts">
import { watch } from 'vue'
import { useOriginalImage } from '@/composables/useOriginalImage'

const props = defineProps<{ imageId: string; initial?: Blob }>()
const { url, error, session, load, release } = useOriginalImage()

function read() {
  const id = props.imageId, initial = props.initial
  void load({ current: () => props.imageId === id, read: async (signal, repository) => initial ?? repository.getImage(id, signal) })
}
watch([() => props.imageId, session], read, { immediate: true })

function failPreview(event: Event) {
  if (!(event.currentTarget instanceof HTMLImageElement) || event.currentTarget.src !== url.value) return
  release()
  error.value = '图片无法显示，请移除后重选。'
}
</script>

<template>
  <img v-if="url" :key="url" class="video-reference-preview" :src="url" alt="" decoding="async" loading="lazy" @error="failPreview" />
  <span v-else class="field-hint" role="status">{{ error || '正在读取…' }}</span>
</template>
