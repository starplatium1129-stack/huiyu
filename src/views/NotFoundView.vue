<template>
  <article class="page notfound-page tw:flex tw:min-h-[60vh] tw:flex-col tw:items-center tw:justify-center tw:gap-s-3 tw:text-center">
    <div class="notfound-art-frame" data-route-arrive>
      <RuntimeImage :src="lostNatsume" v-slot="{ image, loaded, failed }">
        <img v-if="image.src && !failed" v-bind="image" class="notfound-chibi" :alt="t('artAlt')" width="1408" height="704" fetchpriority="high" decoding="async" />
        <div v-if="!loaded" class="notfound-chibi-fallback" role="status">
          <ArchiveIcon name="image" />
          <span class="notfound-fallback-text tw:text-label-sm tw:tracking-[.1em]">{{ t(failed ? 'artUnavailable' : 'loadingMap') }}</span>
        </div>
      </RuntimeImage>
    </div>
    <h1 class="title">{{ t('heading') }}</h1>
    <p class="subtitle">{{ t('description') }}</p>
    <p class="notfound-address tw:text-label-sm tw:text-secondary">{{ t('address') }} <code class="notfound-path tw:break-all">{{ path }}</code></p>

    <div class="notfound-actions tw:mt-s-4 tw:flex tw:flex-wrap tw:justify-center tw:gap-s-3">
      <RouterLink class="btn btn-primary" to="/"><ArchiveIcon name="spark" />{{ t('goHome') }}</RouterLink>
      <RouterLink class="btn btn-ghost" to="/scene-explorer">{{ shellText('inspiration') }}</RouterLink>
      <RouterLink class="btn btn-ghost" to="/prompt-builder">{{ shellText('drawing') }}</RouterLink>
      <RouterLink class="btn btn-ghost" to="/chat">{{ shellText('room') }}</RouterLink>
      <RouterLink class="btn btn-ghost" to="/gallery">{{ shellText('navWorks') }}</RouterLink>
    </div>
  </article>
</template>

<script setup lang="ts">
import { shellText } from '@/i18n/shell'
import { notFoundText as t } from '@/i18n/notFound'
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import lostOriginal from '@/assets/illustrations/natsume-lost-1408.webp'
import { useThemeIllustration } from '@/composables/useThemeIllustration'
const lostNatsume = useThemeIllustration(lostOriginal, 'scene')

const route = useRoute()
const path = computed(() => route.fullPath)
</script>

<style scoped>
@reference "../assets/css/tailwind.css";

.notfound-art-frame { position:relative; width:min(700px,82vw); height:min(350px,44vh); flex:none; }
.notfound-chibi {
  display:block; width:100%; height:100%; object-fit:contain;
  border:0; background:transparent; box-shadow:none;
}
.notfound-page .title { margin:0; font:500 clamp(28px,2.5vw,42px)/var(--lh-tight) var(--font-serif); }
.notfound-page .subtitle,.notfound-address { margin:0; }

/* Missing illustration keeps the reserved space; recovery links remain available. */
.notfound-chibi-fallback {
  position:absolute; inset:0; pointer-events:none;
  @apply tw:grid tw:place-content-center tw:justify-items-center tw:gap-s-2 tw:border-dashed;
  border:1px dashed var(--border-soft);
  border-color: color-mix(in srgb, var(--border-strong) 46%, transparent);
  @apply tw:bg-elevated tw:text-muted;
  box-shadow: none;
}

.notfound-chibi-fallback .archive-icon {
  @apply tw:h-[40px] tw:w-[40px];
}
</style>
