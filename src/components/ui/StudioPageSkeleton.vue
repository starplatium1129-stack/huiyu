<script setup lang="ts">
import StudioSkeleton from './StudioSkeleton.vue'

withDefaults(defineProps<{
  variant: 'director' | 'gallery' | 'home' | 'form' | 'cards' | 'list' | 'inspector'
  label?: string
}>(), {
  label: '',
})
</script>

<template>
  <div class="studio-page-skeleton" :data-skeleton-variant="variant" :role="label ? 'status' : undefined" :aria-busy="label ? 'true' : undefined" :aria-label="label || undefined">
    <span v-if="label" class="sr-only">{{ label }}</span>

    <template v-if="variant === 'director'">
      <div class="sk-director-top">
        <div class="sk-director-heading">
          <StudioSkeleton width="128px" height="28px" />
          <StudioSkeleton width="160px" height="24px" />
        </div>
        <div class="sk-director-actions">
          <StudioSkeleton width="156px" height="32px" />
          <StudioSkeleton width="88px" height="32px" />
          <StudioSkeleton width="72px" height="32px" />
        </div>
      </div>
      <div class="sk-director-grid">
        <div class="sk-director-panel">
          <StudioSkeleton width="42%" height="18px" />
          <div class="sk-row-pills">
            <StudioSkeleton width="30%" height="30px" />
            <StudioSkeleton width="30%" height="30px" />
            <StudioSkeleton width="30%" height="30px" />
          </div>
          <div class="sk-mini-cards">
            <StudioSkeleton variant="card" />
            <StudioSkeleton variant="card" />
          </div>
          <StudioSkeleton :lines="3" />
        </div>
        <div class="sk-director-stage">
          <div class="sk-stage-head">
            <StudioSkeleton width="110px" height="18px" />
            <StudioSkeleton width="88px" height="28px" />
          </div>
          <StudioSkeleton variant="media" class="sk-stage-viewport" />
        </div>
        <div class="sk-director-panel">
          <StudioSkeleton width="38%" height="18px" />
          <div class="sk-row-pills">
            <StudioSkeleton width="23%" height="28px" />
            <StudioSkeleton width="23%" height="28px" />
            <StudioSkeleton width="23%" height="28px" />
            <StudioSkeleton width="23%" height="28px" />
          </div>
          <StudioSkeleton height="40px" />
          <StudioSkeleton height="40px" />
          <StudioSkeleton :lines="3" />
          <StudioSkeleton height="44px" class="sk-director-cta" />
        </div>
      </div>
    </template>

    <template v-else-if="variant === 'gallery'">
      <div class="sk-gallery-grid">
        <StudioSkeleton variant="card" class="sk-gal-tall" />
        <StudioSkeleton variant="card" />
        <StudioSkeleton variant="card" class="sk-gal-tall" />
        <StudioSkeleton variant="card" />
        <StudioSkeleton variant="card" />
        <StudioSkeleton variant="card" class="sk-gal-tall" />
        <StudioSkeleton variant="card" />
        <StudioSkeleton variant="card" class="sk-gal-tall" />
      </div>
    </template>

    <template v-else-if="variant === 'home'">
      <div class="sk-home-hero">
        <div class="sk-home-copy">
          <StudioSkeleton width="84%" height="38px" />
          <StudioSkeleton width="62%" height="38px" />
          <StudioSkeleton width="176px" height="44px" />
          <StudioSkeleton width="220px" height="38px" />
        </div>
        <StudioSkeleton variant="media" aspect-ratio="16 / 10" />
      </div>
      <div class="sk-home-cards">
        <StudioSkeleton variant="card" />
        <StudioSkeleton variant="card" />
        <StudioSkeleton variant="card" />
      </div>
    </template>

    <template v-else-if="variant === 'cards'">
      <div class="sk-cards-grid">
        <StudioSkeleton variant="card" />
        <StudioSkeleton variant="card" />
        <StudioSkeleton variant="card" />
        <StudioSkeleton variant="card" />
      </div>
    </template>

    <template v-else-if="variant === 'inspector'">
      <div class="sk-stack">
        <StudioSkeleton width="44%" height="14px" />
        <StudioSkeleton height="38px" />
        <div class="sk-row-pills">
          <StudioSkeleton width="31%" height="32px" />
          <StudioSkeleton width="31%" height="32px" />
          <StudioSkeleton width="31%" height="32px" />
        </div>
        <StudioSkeleton width="36%" height="14px" />
        <StudioSkeleton height="36px" />
        <StudioSkeleton :lines="3" />
      </div>
    </template>

    <template v-else-if="variant === 'list'">
      <div class="sk-stack">
        <div v-for="n in 4" :key="n" class="sk-list-row">
          <StudioSkeleton variant="media" width="56px" height="56px" class="sk-list-thumb" />
          <StudioSkeleton :lines="2" />
        </div>
      </div>
    </template>

    <template v-else>
      <div class="sk-stack">
        <StudioSkeleton width="38%" height="18px" />
        <StudioSkeleton height="40px" />
        <StudioSkeleton width="30%" height="14px" />
        <StudioSkeleton height="84px" />
        <StudioSkeleton :lines="2" />
      </div>
    </template>
  </div>
</template>

<style scoped>
.studio-page-skeleton {
  display: grid;
  gap: var(--s-4);
  width: 100%;
  min-width: 0;
}
.sk-director-top {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--s-3);
  padding: var(--s-3) var(--workspace-gutter, var(--s-4)) 0;
}
.sk-director-heading,
.sk-director-actions {
  display: flex;
  align-items: center;
  gap: var(--s-2);
}
.sk-director-grid {
  display: grid;
  grid-template-columns: minmax(260px, 300px) minmax(0, 1fr) minmax(280px, 320px);
  gap: var(--s-4);
  padding: 0 var(--workspace-gutter, var(--s-4)) var(--s-4);
  min-block-size: calc(100dvh - var(--desktop-chrome-height, 0px) - var(--app-navigation-visible-height, var(--app-navigation-height, 80px)) - 76px);
}
.sk-director-panel,
.sk-director-stage {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  padding: var(--s-4);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-xl);
  background: var(--bg-surface);
  min-height: 420px;
}
.sk-stage-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--s-2);
}
.sk-stage-viewport {
  flex: 1 1 auto;
  min-height: 360px;
}
.sk-director-cta {
  margin-top: auto;
}
.sk-row-pills {
  display: flex;
  gap: var(--s-2);
}
.sk-mini-cards,
.sk-cards-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--s-3);
}
.sk-gallery-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--s-4);
  align-items: start;
}
.sk-gal-tall :deep(.studio-skeleton-card-media) {
  aspect-ratio: 3 / 4;
}
.sk-home-hero {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr);
  gap: var(--s-6);
  align-items: center;
  padding: var(--s-4) var(--workspace-gutter, var(--s-4));
}
.sk-home-copy {
  display: grid;
  gap: var(--s-3);
  align-content: center;
}
.sk-home-cards {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--s-4);
  padding: 0 var(--workspace-gutter, var(--s-4));
}
.sk-stack {
  display: grid;
  gap: var(--s-3);
  width: 100%;
}
.sk-list-row {
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr);
  gap: var(--s-3);
  align-items: center;
}
.sk-list-thumb {
  min-height: 56px;
}
@media (max-width: 1023px) {
  .sk-director-grid,
  .sk-home-hero {
    grid-template-columns: minmax(0, 1fr);
    min-block-size: auto;
  }
  .sk-director-panel {
    min-height: 220px;
  }
  .sk-gallery-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .sk-home-cards {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 639px) {
  .sk-home-cards,
  .sk-cards-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
