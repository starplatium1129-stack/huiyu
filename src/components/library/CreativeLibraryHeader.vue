<template>
  <header class="creative-library-header">
    <div class="creative-library-heading" data-route-arrive>
      <img class="creative-library-mark" :src="current.art.value" alt="" width="96" height="96" decoding="async" draggable="false" />
      <div>
        <h1 data-screentone-furniture>{{ shellText('models') }}</h1>
      </div>
    </div>
  </header>
</template>

<script setup lang="ts">
import { shellText } from '@/i18n/shell'
import { computed } from 'vue'
import { useThemeIllustration } from '@/composables/useThemeIllustration'
import model from '@/assets/illustrations/atelier-model-spot.webp'

const props = defineProps<{ chapter: 'lora' }>()
const chapters = {
  lora: { art: useThemeIllustration(model, 'model') },
} as const
const current = computed(() => chapters[props.chapter])
</script>

<style>
@reference "../../assets/css/tailwind.css";
/* Reading frame for the creative-library route; its body keeps its own task layout. */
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
@media (max-width:650px) {
  .page.creative-library-page { padding-inline:var(--s-4); }
  .creative-library-header { padding-bottom:var(--s-4); }
}
</style>
