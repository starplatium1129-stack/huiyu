<template>
  <div v-if="extension && extension.state !== 'ready'" class="live2d-ext-notice" role="status">
    <p v-if="extension.state === 'restart-required'" class="live2d-ext-copy">{{ tStageAvatarControls('extRestartRequired') }}</p>
    <template v-else>
      <p class="live2d-ext-copy">
        {{
          extension.state === 'invalid'
            ? tStageAvatarControls('extInvalid')
            : tStageAvatarControls('extMissing')
        }}
      </p>
      <code class="live2d-ext-dir">{{ extension.directory }}</code>
      <div class="live2d-ext-actions">
        <a
          class="btn btn-primary btn-sm"
          :href="extension.downloadUrl"
          target="_blank"
          rel="noopener noreferrer"
        >{{ tStageAvatarControls('extDownload', { version: extension.version }) }}</a>
        <StudioCopyButton
          class="btn btn-ghost btn-sm"
          :label="tStageAvatarControls('extCopyDir')"
          :content-key="extension.directory"
          :action="() => showCopyResult(copyText(extension!.directory))"
        />
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import { copyText } from '@/utils/clipboard'
import { showCopyResult } from '@/composables/useToast'
import type { Live2DExtensionStatus } from '@/types/api'
import { tStageAvatarControls } from '@/i18n/stageAvatarControls'

defineProps<{ extension: Live2DExtensionStatus | null }>()
</script>

<style scoped>
@reference "../assets/css/tailwind.css";
.live2d-ext-notice { @apply tw:grid tw:gap-s-2 tw:p-s-3 tw:rounded-lg; margin: var(--s-2) 0; background: var(--bg-deep); border: 1px solid var(--border-soft); }
.live2d-ext-copy { margin: 0; @apply tw:text-secondary tw:text-label-xs; line-height: 1.6; }
.live2d-ext-dir { display: block; padding: var(--s-1) var(--s-2); border-radius: var(--r-sm); background: var(--bg-elevated); border: 1px solid var(--border-soft); font-size: var(--fs-label-xs); color: var(--text-primary); word-break: break-all; }
.live2d-ext-actions { @apply tw:flex tw:flex-wrap tw:gap-s-2; }
</style>
