<template>
  <section class="character-particle-stage tw:min-w-0 tw:overflow-hidden tw:rounded-lg" :style="{ '--archive-blue': theme.accent, '--character-aura': theme.aura }" :aria-label="t('portraitStage', { name })">
    <header class="portrait-stage-heading tw:flex tw:items-center tw:justify-between tw:flex-wrap tw:gap-s-4">
      <div><span class="portrait-stage-kicker tw:text-secondary">{{ t('portraitPage') }}</span><h2>{{ name }}</h2></div>
      <div class="portrait-stage-modes studio-segments tw:flex tw:gap-s-1 tw:p-s-1 tw:rounded-pill" role="group" :aria-label="t('portraitModes')">
        <AnimatedSelection />
        <button type="button" :aria-pressed="!showOriginal" :disabled="!loading && !available" @click="mode = 'particles'"><ArchiveIcon name="spark" />{{ t('particles') }}</button>
        <button type="button" :aria-pressed="showOriginal" @click="mode = 'original'"><ArchiveIcon name="image" />{{ t('original') }}</button>
      </div>
    </header>
    <div class="portrait-stage-canvas tw:relative">
    <CornerFrame variant="editorial" />
    <div v-show="!showOriginal" v-content-motion:fade="!showOriginal" class="particle-theatre tw:relative" :aria-busy="loading">
      <AsyncPanel v-if="available" :key="owner" class="particle-module-panel" :loader="loadParticleField" :label="t('particleStage')" v-slot="{ component }">
        <component :is="component" ref="particleField" :key="`${owner}:${retryVersion}`" :shape="theme.shape" :portrait-id="characterId" :label="t('namedParticles', { name })" :caption="name" density="ambient" :portrait-reference-size="referenceSize" />
      </AsyncPanel>
      <div v-if="loading" class="particle-loading tw:absolute tw:flex tw:items-center tw:justify-center tw:gap-s-3 tw:text-secondary tw:text-body-sm" role="status"><ArchiveIcon name="spark" /><span>{{ t('gatheringParticles', { name }) }}</span></div>
    </div>
    <div v-show="showOriginal" v-content-motion:fade="showOriginal" class="stage-original"><slot /></div>
    </div>
    <footer ref="feedback" class="portrait-stage-footer tw:flex tw:items-center tw:justify-between tw:flex-wrap tw:gap-s-3" role="group" :aria-label="t('portraitScale')" tabindex="-1">
      <div class="stage-ruler-status tw:flex tw:items-center tw:flex-wrap tw:gap-s-2 tw:min-w-0">
        <p v-if="failed" role="status">{{ loading ? t('retryingParticles') : t('particleFailure') }}</p>
        <p v-else-if="loading && settled && !available" role="status">{{ t('particleHolding') }}</p>
        <p v-else-if="!loading && !available" role="status">{{ t('noParticles') }}</p>
        <p v-else-if="!showOriginal && !particleField" role="status">{{ t('particleNotReady') }}</p>
        <p v-else>{{ showOriginal ? t('portraitCaption') : t('particleCaption') }}</p>
        <button v-if="failed" ref="retryButton" class="btn btn-ghost btn-sm" type="button" :aria-disabled="loading || undefined" :aria-busy="loading" @click="!loading && retryVersion++"><ArchiveIcon name="refresh" />{{ loading ? t('reloading') : t('reloadParticles') }}</button>
      </div>
      <div v-if="$slots['plate-meta']" class="stage-ruler-meta tw:flex tw:items-center tw:flex-wrap tw:gap-s-2">
        <slot name="plate-meta" :show-original="showOriginal" />
      </div>
    </footer>
  </section>
</template>

<script lang="ts">
// Returning from a scene chapter keeps the reader's chosen presentation.
let preferredMode: 'particles' | 'original' = 'particles'
</script>

<script setup lang="ts">
import { characterLibraryText as t } from '@/i18n/characterLibrary'
import { computed, nextTick, ref, shallowRef, watch, type ComponentPublicInstance } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import CornerFrame from '@/components/visual/CornerFrame.vue'
import { characterParticleTheme } from '@/utils/characterTheme'
import { loadPortraitCloudResult, portraitCloudIdentity } from '@/utils/particlePortrait'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'

const loadParticleField = () => import('@/components/visual/SemanticParticleField.vue')
const particleField = shallowRef<ComponentPublicInstance | null>(null)
const props = defineProps<{ characterId: string; name: string; initialOriginal?: boolean }>()
const theme = computed(() => characterParticleTheme(props.characterId))
const owner = computed(() => `${runtimeResourceIdentity()}:${props.characterId}`)
// The removed desktop scene portrait used a 330px-high field and 6000 points.
const referenceSize = { width: 500, height: 330 }
const mode = ref<'particles' | 'original'>(props.initialOriginal ? 'original' : preferredMode)
watch(mode, value => { preferredMode = value }, { immediate: true })
const available = ref(false), settled = ref(false)
const loading = ref(true)
const failed = ref(false), retryVersion = ref(0)
const feedback = ref<HTMLElement | null>(null)
const retryButton = ref<HTMLButtonElement | null>(null)
const showOriginal = computed(() => mode.value === 'original' || (settled.value && !available.value))
watch([owner, () => portraitCloudIdentity(props.characterId), retryVersion], async ([currentOwner, identity], previous, onCleanup) => {
  let cancelled = false
  onCleanup(() => { cancelled = true })
  // A same-owner refresh keeps an established original fallback until particles are ready.
  if (currentOwner !== previous?.[0]) { available.value = false; settled.value = false }
  if (identity !== previous?.[1]) failed.value = false
  loading.value = true
  const result = await loadPortraitCloudResult(props.characterId)
  if (cancelled || identity !== portraitCloudIdentity(props.characterId)) return
  const source = retryButton.value, ownedFocus = !!source && document.activeElement === source
  available.value = result.status === 'ready'
  failed.value = result.status === 'failed'
  settled.value = true
  loading.value = false
  if (ownedFocus && !failed.value) {
    await nextTick()
    if (cancelled || identity !== portraitCloudIdentity(props.characterId) || source?.isConnected || document.activeElement !== document.body) return
    const bounds = feedback.value?.getBoundingClientRect()
    if (bounds && bounds.width > 0 && bounds.height > 0 && bounds.bottom > 0 && bounds.top < innerHeight) feedback.value?.focus({ preventScroll: true })
  }
}, { immediate: true })
</script>

<style scoped>
@reference "../../assets/css/tailwind.css";
.character-particle-stage { border:1px solid var(--border-soft); background:var(--bg-surface); }
.portrait-stage-heading { padding:var(--s-3) var(--s-5); border-bottom:1px solid var(--border-soft); }
.portrait-stage-kicker { font:500 var(--fs-mono-xs) var(--font-mono); letter-spacing:.1em; }
.portrait-stage-heading h2 { margin:var(--s-1) 0 0; color:var(--text-primary); font:500 var(--fs-body-lg)/var(--lh-tight) var(--font-serif); }
.portrait-stage-modes { border:1px solid transparent; background:var(--bg-base); }
.portrait-stage-modes button { @apply tw:flex tw:items-center tw:gap-s-2 tw:min-h-[40px]; padding:var(--s-2) var(--s-3); border:1px solid transparent; @apply tw:rounded-pill; background:transparent; @apply tw:text-secondary; font:500 var(--fs-label) var(--font-sans); @apply tw:cursor-pointer; }
.portrait-stage-modes button[aria-pressed='true'] { @apply tw:text-primary tw:border-strong; background:var(--bg-surface); box-shadow:var(--shadow-sm); }
.portrait-stage-modes button:disabled { @apply tw:text-disabled tw:cursor-default; }
.portrait-stage-modes button:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.portrait-stage-canvas { height:clamp(500px,75dvh,800px); }
.particle-theatre { height:100%; background:var(--bg-base); }
.particle-module-panel { height:100%; }
.particle-module-panel :deep(.async-panel-feedback) { min-height:100%; align-content:center; justify-items:center; border:0; border-radius:0; background:var(--bg-base); text-align:center; }
.particle-module-panel :deep(.async-panel-failure .archive-state-panel) { width:min(100%, 40rem); }
.particle-theatre :deep(.semantic-particle-field) { @apply tw:w-full tw:h-full tw:min-h-0; }
.particle-loading { inset:0; }
.stage-original { height:100%; }
.stage-original :deep(.portrait) { height:100%; border:0; border-radius:0; }
.stage-original :deep(.portrait-image) { @apply tw:w-full; height:0; flex:1 1 auto; min-height:0; max-height:none; @apply tw:object-contain; }
.stage-original :deep(.portrait-missing) { flex:1; min-height:0; }
.portrait-stage-footer { padding:var(--s-3) var(--s-4); border-top:1px solid var(--border-soft); background:var(--bg-base); }
.portrait-stage-footer p { @apply tw:m-0 tw:text-secondary tw:text-label-sm tw:leading-body; }
.portrait-stage-footer:focus-visible { outline:2px solid var(--focus-color); outline-offset:-4px; }
@media(max-width:600px) { .portrait-stage-heading { @apply tw:p-s-3; } .portrait-stage-footer { @apply tw:p-s-3; } }
@media(forced-colors:active) { .portrait-stage-footer:focus-visible { outline-color:Highlight; } }
</style>
