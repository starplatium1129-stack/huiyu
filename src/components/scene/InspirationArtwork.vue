<template>
  <figure class="inspiration-artwork" :class="{ ready: loaded, 'inspiration-artwork-full': full }" :aria-busy="Boolean(src && !loaded && !failed)">
    <img v-if="src && !failed" v-bind="image" :alt="artwork?.alt || t('fullComposition', { title: scene?.title || t('untitled') })" decoding="async" draggable="false" />
    <SensitivePreviewVeil v-if="loaded && !artwork && scene?.rating === 'R18'" :src="src" :crossorigin="image.crossorigin" />
    <div class="inspiration-artwork-fallback" :aria-hidden="loaded" :role="!loaded && failed ? 'status' : undefined">
      <ArchiveIcon :name="icon" />
      <span>{{ failed ? t('previewFailed') : !scene && !artwork ? t('previewPending') : !src ? t('imagesOffline') : t('loadingArt') }}</span>
    </div>
  </figure>
</template>

<script setup lang="ts">
import { sceneExplorerText as t } from '@/i18n/sceneExplorer'
import ArchiveIcon, { type ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import SensitivePreviewVeil from '@/components/visual/SensitivePreviewVeil.vue'
import { useRuntimeImage } from '@/composables/useRuntimeImage'
import type { ExplorerScene } from '@/composables/scene/useSceneExplorerFilters'
const props = defineProps<{ scene?: ExplorerScene; artwork?: { src: string; alt: string }; icon: ArchiveIconName; full?: boolean }>()
const { image, src, loaded, failed } = useRuntimeImage(() => props.artwork?.src || (props.scene
  ? `/scene-showcase/${props.full ? 'images' : 'thumbs'}/${props.scene.id.toLowerCase().replace(/[^a-z0-9_-]/g, '')}.jpg` : ''))
</script>

<style scoped>
.inspiration-artwork { --sensitive-preview-fit:contain; --sensitive-preview-position:center; position:relative; display:flex; align-items:center; justify-content:center; height:var(--inspiration-art-height,96px); min-width:0; min-height:0; margin:0; padding:0; border:1px solid var(--art-frame-line); border-radius:var(--r-sm); background:var(--art-stage); overflow:hidden; }
.inspiration-artwork-full { width:100%; height:100%; border:0; background:transparent; }
.inspiration-artwork > img { display:block; width:auto; max-width:100%; height:auto; max-height:100%; min-height:0; object-fit:contain; opacity:0; transition:opacity var(--motion-hover) var(--ease-out),transform var(--motion-route) var(--ease-out); }
.inspiration-artwork::after { content:''; position:absolute; inset:0; pointer-events:none; background:radial-gradient(circle at 50% 50%,color-mix(in srgb,var(--on-art-primary) 18%,transparent),transparent 35%); opacity:0; transition:opacity var(--motion-route) var(--ease-out); }
.inspiration-artwork-full > img { border-radius:inherit; box-shadow:var(--art-frame-shadow); }
.inspiration-artwork.ready > img { opacity:1; }
.inspiration-artwork-fallback { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:var(--s-2); padding:var(--s-3); border-radius:inherit; background:var(--bg-elevated); color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-label); text-align:center; overflow-wrap:anywhere; pointer-events:none; }
.inspiration-artwork-fallback[aria-hidden='true'] { opacity:0; transition:opacity var(--motion-hover) var(--ease-out); }
.inspiration-artwork-fallback .archive-icon { width:24px; height:24px; flex:none; color:var(--accent); }
@media (prefers-reduced-motion:reduce) { :global(:root:not([data-motion='full']) .inspiration-artwork > img),:global(:root:not([data-motion='full']) .inspiration-artwork::after),:global(:root:not([data-motion='full']) .inspiration-artwork-fallback) { transition:none; } }
:global(:root:is([data-motion='reduce'],[data-motion='reduced']) .inspiration-artwork > img),
:global(:root:is([data-motion='reduce'],[data-motion='reduced']) .inspiration-artwork::after),
:global(:root:is([data-motion='reduce'],[data-motion='reduced']) .inspiration-artwork-fallback) { transition:none; }
</style>
