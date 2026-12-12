<template>
  <header class="creative-library-header">
    <div class="creative-library-heading" data-route-arrive>
      <img class="creative-library-mark" :src="current.art.value" alt="" width="96" height="96" decoding="async" draggable="false" />
      <div>
        <h1 data-screentone-furniture>{{ current.title }}</h1>
      </div>
    </div>
    <nav class="creative-library-nav studio-segments" role="navigation" data-fluid-glass aria-label="创作资料导航">
      <AnimatedSelection target="[aria-current='page']" />
      <RouterLink v-for="(item, id) in chapters" :key="id" :to="'/' + id">
        <ArchiveIcon :name="item.icon" /><span>{{ item.label }}</span>
      </RouterLink>
    </nav>
  </header>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import { useThemeIllustration } from '@/composables/useThemeIllustration'
import inspiration from '@/assets/illustrations/atelier-inspiration-spot.webp'
import palette from '@/assets/illustrations/atelier-palette-spot.webp'
import model from '@/assets/illustrations/atelier-model-spot.webp'
import collection from '@/assets/illustrations/atelier-collection-spot.webp'

const props = defineProps<{ chapter: 'style' | 'color-script' | 'lora' | 'scenario' }>()
const chapters = {
  style: { title:'画风', label:'画风与氛围', description:'色彩情绪与氛围调子', icon:'image', art:useThemeIllustration(inspiration, 'scene') },
  'color-script': { title:'色彩情绪', label:'色彩情绪', description:'光照与调色预设', icon:'palette', art:useThemeIllustration(palette, 'palette') },
  lora: { title:'模型资料', label:'模型资料', description:'角色 LoRA 与画风模型库', icon:'model', art:useThemeIllustration(model, 'model') },
  scenario: { title:'剧本模式', label:'剧本与分幕', description:'分幕故事与连贯场景', icon:'book', art:useThemeIllustration(collection, 'collection') },
} as const
const current = computed(() => chapters[props.chapter])
</script>

<style>
@reference "../../assets/css/tailwind.css";
/* One reading frame for the four creative-library routes; their bodies keep their own task layouts. */
.page.creative-library-page { --page-max:1600px; padding:clamp(var(--s-5),2.4vw,var(--s-6)) clamp(var(--s-5),2.4vw,var(--s-6)) var(--s-8); }
.creative-library-header {
  display:flex;
  align-items:center;
  justify-content:space-between;
  flex-wrap:wrap;
  gap:var(--s-4) var(--s-6);
  padding-bottom:var(--s-5);
  margin-bottom:var(--s-5);
  border-bottom:1px solid var(--border-soft);
}
.creative-library-heading { display:flex; align-items:center; gap:var(--s-4); }
.creative-library-heading h1 { margin:0; color:var(--text-primary); font:500 clamp(1.65rem,2.3vw,var(--fs-display))/var(--lh-tight) var(--font-serif); }
.library-reference-feedback { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-3); margin:0 0 var(--s-4); color:var(--text-secondary); font-size:var(--fs-body-sm); overflow-wrap:anywhere; }
.library-reference-feedback > span { min-width:0; flex:1 1 20rem; }
.creative-library-mark { width:clamp(68px,7vw,96px); height:auto; aspect-ratio:1; flex:none; object-fit:contain; --frame-image-interpolation:var(--frame-artwork-interpolation); image-rendering:var(--frame-image-interpolation); }
html body .creative-library-nav.studio-segments[role] {
  display:grid;
  width:min(100%,37rem);
  grid-template-columns:repeat(4,minmax(0,1fr));
}
.creative-library-nav a { min-width:0; }
.creative-library-nav .archive-icon { width:18px; height:18px; flex:none; }
@media (max-width:650px) {
  html body .creative-library-nav.studio-segments[role] { width:100%; grid-template-columns:repeat(2,minmax(0,1fr)); }
  .page.creative-library-page { padding-inline:var(--s-4); }
  .creative-library-header { padding-bottom:var(--s-4); }
}
</style>
