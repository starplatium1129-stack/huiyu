<template>
  <div v-if="extension && extension.state !== 'ready'" class="live2d-ext-notice" role="status">
    <p v-if="extension.state === 'restart-required'" class="live2d-ext-copy">角色包已通过校验。请重启绘遇加载，无需重新下载。</p>
    <template v-else>
      <p class="live2d-ext-copy">
        {{
          extension.state === 'invalid'
            ? '角色文件缺失或校验未通过。请将匹配的角色包放入以下目录，重启后自动修复：'
            : '下载角色包后重启绘遇即可自动安装。也可将压缩包放入以下目录：'
        }}
      </p>
      <code class="live2d-ext-dir">{{ extension.directory }}</code>
      <div class="live2d-ext-actions">
        <a
          class="btn btn-primary btn-sm"
          :href="extension.downloadUrl"
          target="_blank"
          rel="noopener noreferrer"
        >下载 Live2D 扩展 {{ extension.version }}</a>
        <StudioCopyButton
          class="btn btn-ghost btn-sm"
          label="复制扩展目录"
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

defineProps<{ extension: Live2DExtensionStatus | null }>()
</script>

<style scoped>
@reference "../assets/css/tailwind.css";
.live2d-ext-notice { @apply tw:grid tw:gap-s-2 tw:p-s-3 tw:rounded-lg; margin: var(--s-2) 0; background: var(--bg-deep); border: 1px solid var(--border-soft); }
.live2d-ext-copy { margin: 0; @apply tw:text-secondary tw:text-label-xs; line-height: 1.6; }
.live2d-ext-dir { display: block; padding: var(--s-1) var(--s-2); border-radius: var(--r-sm); background: var(--bg-elevated); border: 1px solid var(--border-soft); font-size: var(--fs-label-xs); color: var(--text-primary); word-break: break-all; }
.live2d-ext-actions { @apply tw:flex tw:flex-wrap tw:gap-s-2; }
</style>
