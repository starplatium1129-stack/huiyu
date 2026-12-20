<template>
  <div ref="host" class="route-atmosphere tw:fixed tw:inset-x-0 tw:top-0 tw:[z-index:var(--z-below)] tw:pointer-events-none tw:[contain:strict]" aria-hidden="true" />
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { mountAtmosphere } from './routeAtmosphereSurface'

const host = ref<HTMLDivElement>()
let release: (() => void) | undefined
onMounted(() => { if (host.value) release = mountAtmosphere(host.value) })
onUnmounted(() => release?.())
</script>

<style scoped>
.route-atmosphere {
  display: var(--glass-atmosphere-display);
  height: min(76vh, 56rem);
  overflow: clip;
  --mote-accent: var(--active-character-accent, var(--character-accent, var(--accent)));
  --ambient-primary: color-mix(in srgb, var(--character-aura, var(--accent-glow)) var(--glass-atmosphere-aura), transparent);
  --ambient-secondary: color-mix(in srgb, var(--character-aura-secondary, var(--archive-blue-soft)) var(--glass-atmosphere-aura-secondary), transparent);
  --ambient-mote-a: color-mix(in srgb, var(--mote-accent) 72%, var(--on-art-primary));
  --ambient-mote-b: color-mix(in srgb, var(--archive-blue) 62%, var(--on-art-primary));
  --ambient-mote-c: color-mix(in srgb, var(--editorial-gold) 68%, var(--on-art-primary));
}
.route-atmosphere :deep(canvas) { display: block; width: 100%; height: 100%; image-rendering: auto; }
/* Unsupported/lost 2D context: retain the mood without DOM buffers or a clock. */
.route-atmosphere[data-renderer='static'] {
  background:
    radial-gradient(ellipse min(66vw, 58rem) min(24vh, 18rem) at 50% -2%, var(--glass-atmosphere-highlight), transparent var(--glass-atmosphere-highlight-stop)),
    radial-gradient(ellipse min(42vw, 38rem) min(36vh, 28rem) at 92% 10%, var(--ambient-secondary), transparent 74%),
    radial-gradient(ellipse min(50vw, 48rem) min(40vh, 32rem) at 10% 4%, var(--ambient-primary), transparent 74%);
}
@media (prefers-reduced-transparency: reduce), (forced-colors: active) {
  .route-atmosphere { display: none; }
}
</style>
