<script setup lang="ts">
import { watch } from 'vue'
import { useOriginalImage } from '@/composables/useOriginalImage'
import { videoPromptToolsText as t } from '@/i18n/videoPromptTools'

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
  error.value = t('refPreviewLoadFailed')
}
</script>

<template>
  <img v-if="url" :key="url" class="video-reference-preview" :src="url" alt="" decoding="async" loading="lazy" @error="failPreview" />
  <span v-else class="field-hint" role="status">{{ error || t('refPreviewLoading') }}</span>
</template>
