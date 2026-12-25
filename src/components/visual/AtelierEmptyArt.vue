<template>
  <span
    class="atelier-empty-art"
    :class="{ 'is-chibi': isChibiMode, 'is-illustration': !isChibiMode }"
    aria-hidden="true"
  >
    <span class="atelier-empty-art-stage">
      <Transition name="atelier-art-fade">
        <img
          :key="artSrc"
          class="atelier-empty-art-img"
          :src="artSrc"
          :width="dimensions.width"
          :height="dimensions.height"
          alt=""
          decoding="async"
          draggable="false"
        />
      </Transition>
    </span>
  </span>
</template>

<script lang="ts">
import studioOriginal from '@/assets/illustrations/chapters/atelier-studio-1200.avif'
import neneHeader from '@/assets/illustrations/nene-moonlit-study-header-1024.webp'
import natsumeHeader from '@/assets/illustrations/natsume-rainy-cafe-header-1024.webp'

let illustrationsWarmed = false
function warmAtelierIllustrations() {
  if (illustrationsWarmed || typeof Image === 'undefined') return
  illustrationsWarmed = true
  for (const src of [studioOriginal, neneHeader, natsumeHeader]) {
    const img = new Image()
    img.decoding = 'async'
    img.setAttribute('fetchpriority', 'low')
    img.src = src
    if (typeof img.decode === 'function') void img.decode().catch(() => {})
  }
}
</script>

<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { scheduleIdlePrewarm } from '@/utils/asyncPanelCache'
import neneStudyChibi from '../../../assets/chibi/nene-study.webp'
import neneHappyChibi from '../../../assets/chibi/nene-happy.webp'
import neneNightChibi from '../../../assets/chibi/nene-night.webp'
import natsumeCafeChibi from '../../../assets/chibi/natsume-cafe.webp'
import natsumeCoffeeChibi from '../../../assets/chibi/natsume-coffee.webp'
import natsumeFeedChibi from '../../../assets/chibi/natsume-feed.webp'
import { useThemeIllustration } from '@/composables/useThemeIllustration'

export type AtelierChibiPose = 'study' | 'happy' | 'night' | 'cafe' | 'coffee' | 'feed'

const props = withDefaults(defineProps<{
  /** 角色语境（nene / natsume）；缺省展示默认画室书桌插画 */
  character?: string
  /** auto: 有角色时优先 Q 版轻贴纸，无角色时用书桌；illustration: 场景插画；chibi: Q 版轻贴纸 */
  variant?: 'auto' | 'illustration' | 'chibi'
  /** 指定 Q 版姿势，默认按角色自动匹配 */
  pose?: AtelierChibiPose
}>(), {
  character: '',
  variant: 'auto',
  pose: undefined,
})

const CHIBI_BY_POSE: Record<AtelierChibiPose, string> = {
  study: neneStudyChibi,
  happy: neneHappyChibi,
  night: neneNightChibi,
  cafe: natsumeCafeChibi,
  coffee: natsumeCoffeeChibi,
  feed: natsumeFeedChibi,
}

const DEFAULT_CHIBI: Record<string, string> = {
  nene: neneStudyChibi,
  natsume: natsumeCafeChibi,
}

const CHARACTER_ILLUSTRATIONS: Record<string, string> = {
  nene: neneHeader,
  natsume: natsumeHeader,
}

// Keep Terraria pixel illustration ownership through useThemeIllustration.
const terrariaOverride = useThemeIllustration('', 'draw')

const normalizedCharacter = computed(() => props.character.trim().toLowerCase())

const isChibiMode = computed(() => {
  if (terrariaOverride.value) return false
  if (props.variant === 'chibi') return Boolean(props.pose || DEFAULT_CHIBI[normalizedCharacter.value])
  if (props.variant === 'illustration') return false
  return Boolean(props.pose || DEFAULT_CHIBI[normalizedCharacter.value])
})

const atelierSrc = computed(() => {
  if (isChibiMode.value) {
    if (props.pose && CHIBI_BY_POSE[props.pose]) return CHIBI_BY_POSE[props.pose]
    if (DEFAULT_CHIBI[normalizedCharacter.value]) return DEFAULT_CHIBI[normalizedCharacter.value]
  }
  if (props.variant === 'illustration' && CHARACTER_ILLUSTRATIONS[normalizedCharacter.value]) {
    return CHARACTER_ILLUSTRATIONS[normalizedCharacter.value]
  }
  return studioOriginal
})

const artSrc = computed(() => terrariaOverride.value || atelierSrc.value)

const dimensions = computed(() => {
  if (isChibiMode.value) return { width: 480, height: 480 }
  if (!terrariaOverride.value && props.variant === 'illustration' && CHARACTER_ILLUSTRATIONS[normalizedCharacter.value]) {
    return { width: 1024, height: 576 }
  }
  return { width: 768, height: 512 }
})

onMounted(() => {
  if (!isChibiMode.value) scheduleIdlePrewarm([warmAtelierIllustrations], 120)
})
</script>

<style scoped>
/* Static artwork only — zero perpetual floating or wobble. */
.atelier-empty-art {
  display: block;
  width: min(336px, 100%);
  margin: 0 auto;
  pointer-events: none;
  object-fit: cover;
  object-position: 50% 36%;
}

.atelier-empty-art.is-illustration {
  aspect-ratio: 16 / 10;
}

.atelier-empty-art.is-chibi {
  width: min(192px, 100%);
  aspect-ratio: 1;
  border-radius: var(--r-lg);
  object-fit: contain;
  object-position: center;
}

.atelier-empty-art-stage {
  display: grid;
  width: 100%;
  height: 100%;
  overflow: hidden;
  border-radius: inherit;
  object-fit: inherit;
  object-position: inherit;
}

.atelier-empty-art-img {
  grid-area: 1 / 1;
  display: block;
  width: 100%;
  height: 100%;
  object-fit: inherit;
  object-position: inherit;
  pointer-events: none;
}

.atelier-art-fade-enter-active {
  transition: opacity var(--motion-hover) var(--ease-out), transform var(--motion-hover) var(--ease-out);
}

.atelier-art-fade-leave-active {
  transition: opacity var(--motion-hover) var(--ease-out), transform var(--motion-hover) var(--ease-out);
}

.atelier-art-fade-enter-from {
  opacity: 0;
  transform: scale(1.022);
}

.atelier-art-fade-leave-to {
  opacity: 0;
  transform: scale(.986);
}

@media (prefers-reduced-motion: reduce) {
  :root:not([data-motion='full']) .atelier-art-fade-enter-active,
  :root:not([data-motion='full']) .atelier-art-fade-leave-active {
    transition: none;
  }

  :root:not([data-motion='full']) .atelier-art-fade-enter-from,
  :root:not([data-motion='full']) .atelier-art-fade-leave-to {
    transform: none;
  }
}

:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .atelier-art-fade-enter-active,
:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .atelier-art-fade-leave-active {
  transition: none;
}

:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .atelier-art-fade-enter-from,
:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .atelier-art-fade-leave-to {
  transform: none;
}
</style>
