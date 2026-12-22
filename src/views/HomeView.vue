<template>
  <article class="home-page" :style="museThemeStyle">
    <section class="container home-opening tw:pt-s-4" :aria-label="t('opening')">
      <div
        ref="heroStage"
        class="home-hero"
        :data-muse="homeMuse"
        :data-immediate="heroImmediate"
        :data-stage-paused="!foreground ? 'true' : undefined"
        @keydown.capture="heroImmediate = true"
        @pointerdown.capture="heroImmediate = false"
        @pointerenter="heroParallax.enter"
        @pointermove="heroParallax.move"
        @pointerleave="heroParallax.leave"
        @pointercancel="heroParallax.leave"
      >
        <span class="hero-stage-glow" aria-hidden="true" />
        <div class="hero-copy" data-route-arrive>
          <div v-if="manga" class="manga-imprint" aria-hidden="true">
            <span>{{ t('brandMark') }}</span> STORY BOOK <b>／ 0{{ homeMuse === 'nene' ? 1 : 2 }}</b>
          </div>
          <p v-if="themeStyle === 'atelier'" class="atelier-signature" aria-hidden="true">
            <ArchiveIcon name="spark" /> {{ t('brandMark') }} <span></span> {{ t('atelierNotes') }}
          </p>
          <h1 class="hero-title">{{ t('heroLead') }}<span class="hero-title-accent">{{ t('heroAccent') }}<svg v-if="manga" aria-hidden="true" viewBox="0 0 360 20" preserveAspectRatio="none"><path d="M4 15 Q142 -2 353 7 Q204 6 87 16" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round"/></svg></span></h1>
          <div class="ctas tw:flex tw:flex-wrap tw:gap-s-3">
            <StudioActionLink id="continueCta" :to="continueLink.to" class="btn-primary"
              :inert="!draftHint && recentWorksLoading && !!recentWorks.length" :icon="draftHint ? 'refresh' : 'spark'" :label="continueLink.label" />
          </div>
          <p class="continue-hint" v-if="continueHint">{{ continueHint }}</p>
          <div class="hero-muses studio-segments" data-fluid-glass role="group" :aria-label="t('muses')">
            <AnimatedSelection />
            <button type="button" :aria-pressed="homeMuse === 'nene'" @click="selectMuse('nene', $event)"><img v-if="themeStyle !== 'terraria'" src="@/assets/illustrations/nene-avatar-256.webp" alt="" width="34" height="34" /><span v-else class="muse-marker muse-marker-nene" aria-hidden="true"></span> {{ t('nene') }}</button>
            <button type="button" :aria-pressed="homeMuse === 'natsume'" @click="selectMuse('natsume', $event)"><img v-if="themeStyle !== 'terraria'" src="@/assets/illustrations/natsume-avatar-256.webp" alt="" width="34" height="34" /><span v-else class="muse-marker muse-marker-natsume" aria-hidden="true"></span> {{ t('natsume') }}</button>
          </div>
        </div>
        <aside class="hero-orbit" data-route-arrive :class="{ 'has-fallback': heroFailed && !displayedMuse }" :aria-label="t('portrait', { name: portraitName })" :aria-busy="!heroFailed && !heroLoaded">
          <img v-if="visibleHero !== heroImage && heroImage.src && !heroFailed" v-bind="heroImage" class="hero-preload"
            alt="" aria-hidden="true" loading="eager" fetchpriority="high" decoding="async" />
          <div class="hero-portrait-stage">
            <div class="hero-portrait-breath">
              <Transition name="hero-fade" :css="!!displayedMuse && !heroImmediate">
                <img
                  v-if="visibleHero.src && (displayedMuse || !heroFailed)"
                  v-bind="visibleHero"
                  :key="runtimeResourceIdentity() + (displayedMuse || homeMuse)"
                  class="hero-character"
                  :class="displayedMuse || homeMuse"
                  :alt="portraitName"
                  width="1920"
                  height="1080"
                  fetchpriority="high"
                  decoding="async"
                />
              </Transition>
            </div>
            <span
              v-if="heroSheenSeq > 0"
              :key="heroSheenSeq"
              class="anime-cel-sheen anime-cel-sheen--overlay hero-sheen"
              aria-hidden="true"
              @animationend="heroSheenSeq = 0"
              @animationcancel="heroSheenSeq = 0"
            />
          </div>
          <div v-if="heroFailed" class="hero-fallback is-current" :class="[homeMuse, { 'over-art': displayedMuse }]">
            <ArchiveIcon name="image" />
            <div role="status" class="hero-fallback-copy"><strong class="hero-fallback-text">{{ t('portraitFailed') }}</strong><p>{{ t('portraitFailedDetails', { name: heroName }) }}</p></div>
            <button type="button" class="btn btn-ghost btn-sm" @click="retryHero"><ArchiveIcon name="refresh" />{{ t('reload') }}</button>
          </div>
          <p v-else-if="showHeroLoading" class="hero-loading" :class="{ 'over-art': displayedMuse }" role="status">{{ t('portraitLoading', { name: heroName }) }}</p>
        </aside>
        <div class="hero-stage-motes" aria-hidden="true">
          <span v-for="mote in HERO_MOTES" :key="mote.id" class="hero-mote" :style="mote.style" />
        </div>
      </div>
    </section>

    <nav v-if="manga" class="container manga-chapters" :aria-label="t('chapters')">
      <RouterLink v-for="(entry,index) in creationEntries" :key="entry.id" :to="entry.to"
        :style="{ '--panel': index }" :title="entry.action">
        <HomeChapterArt :art="entry.art" :lead="entry.id === 'make'" panel />
        <span aria-hidden="true">0{{ index + 1 }}</span>
        <strong>{{ entry.title }} <ArchiveIcon name="chevron-down" /></strong>
      </RouterLink>
    </nav>

    <HomePixelCamp
      v-if="showPixelCamp"
      :recent-works="recentWorks"
      :cover-url="coverUrl"
      @featured="campFeatured = $event"
      @open-artwork="openRecentPreview"
      @need-covers="loadCovers"
    />

    <!-- 最近创作 -->
    <section class="container home-section home-resume" data-route-arrive v-if="recentWorks.length || recentWorksLoading || recentWorksError">
      <div class="home-section-head">
        <h2 data-screentone-furniture>{{ t('recentWorks') }}</h2>
        <RouterLink to="/gallery" class="link">{{ t('viewAll') }}</RouterLink>
      </div>
      <div ref="recentGrid" class="recent-grid stagger-container" :aria-busy="recentWorksLoading" @focusin="loadCovers">
        <template v-if="recentWorksLoading && !recentWorks.length">
          <StudioSkeleton v-for="n in 3" :key="n" variant="card" :label="n === 1 ? t('updatingWorks') : undefined" />
        </template>
        <ArchiveStatePanel v-else-if="recentWorksError" class="recent-empty-state" compact kind="error" :title="t('worksFailure')" :message="recentWorksError">
          <button type="button" class="btn btn-ghost" @click="retryRecentWorks"><ArchiveIcon name="refresh" />{{ t('reload') }}</button>
        </ArchiveStatePanel>
        <button
          v-for="h in recentWorks"
          :key="h.id"
          class="recent-card"
          :disabled="recentWorksLoading"
          type="button" :aria-label="t('viewWork', { title: h.sceneTitle || h.scene || t('untitled') })"
          @pointerenter="recentTilt.enter" @pointermove="recentTilt.move" @pointerleave="recentTilt.reset" @pointercancel="recentTilt.reset" @focus="recentTilt.reset"
          @click="openRecentPreview(h, $event)"
        >
          <div ref="recentCovers" class="recent-cover" :data-artwork-id="h.id" :data-image-id="h.image_id">
            <div class="recent-cover-plane">
              <HomeArtworkCover :key="h.image_id" :src="coverUrl(h)" @painted="markPainted(h, $event)" @retired="releaseUnusedCovers" />
            </div>
          </div>
          <div class="recent-body">
            <div class="recent-title">{{ h.sceneTitle || h.scene || t('untitled') }}</div>
            <div class="recent-meta">{{ charName(h.character) }} · {{ fmtDate(h.timestamp) }}</div>
          </div>
          <CardEdgeLight />
        </button>
      </div>
      <SavedArtworkPreview v-if="recentPreview" :item="recentPreview" :items="recentWorks" :source="recentPreviewSource" :source-for="recentImageSource" :thumbnail="previewUrl" :request="recentPreviewRequest"
        @close="recentPreview = null" @resume="resumeRecent" />
    </section>
    <!-- 最近用过的场景 -->
    <section class="container home-section home-recent-scenes" v-if="recentScenes.length" data-reveal>
      <div class="home-section-head">
        <h2 data-screentone-furniture>{{ t('recentScenes') }}</h2>
        <RouterLink to="/scene-explorer" class="link">{{ t('viewAll') }}</RouterLink>
      </div>
      <div class="recent-scenes-row">
        <!-- 同上：进场景，不自动开跑 -->
        <RouterLink
          v-for="s in recentScenes"
          :key="s.id"
          class="sc-link"
          :to="`/prompt-builder?scene=${encodeURIComponent(s.id)}&step=4`"
        >
          <SceneCard :scene="s" mode="strip" :clickable="false" :sample-rating="sampleEntryFor(s.id)?.rating" :thumb-url="sampleThumbUrl(s.id)" />
        </RouterLink>
      </div>
    </section>

    <HomeArtJournal class="home-journal" :scenes="featuredScenes" :loading="!journalReady || journalLoading" :error="journalError" :can-refresh="canRefreshJournal" @approach="journalReady = true" @refresh="refreshJournal" />

    <section ref="inspirationSection" class="container home-inspiration" :class="{ 'is-directory-pending': directoryPending && !popularCharacters.length }" :aria-label="t('inspirationSection')" data-reveal>
        <!-- 热门角色：样张立绘横条，点击进入该角色的场景库 -->
        <ArchiveStatePanel v-if="artworkReady.characters && sceneStore.metaFailedFiles.has('popular-directory.json')" compact kind="error" :title="t('characterListFailed')">
          <button type="button" class="btn btn-ghost btn-sm" @click="loadPopularCharacters"><ArchiveIcon name="refresh" />{{ t('tryAgain') }}</button>
        </ArchiveStatePanel>
        <div v-if="popularCharacters.length" class="pop-strip" aria-labelledby="popStripLabel">
          <div class="home-section-head pop-strip-head">
            <div class="pop-strip-title-row">
              <h2 id="popStripLabel" data-screentone-furniture>{{ t('discover') }}</h2>
              <span class="pop-strip-count">{{ t('characterCount', { count: popularCharacters.length }) }}</span>
            </div>
            <div class="pop-strip-actions">
              <button
                v-if="canPopMarquee && !motionReduced"
                type="button"
                class="pop-cruise-toggle"
                :aria-label="t(popCruisePaused ? 'resumeScroll' : 'pauseScroll')"
                @click="popCruisePaused = !popCruisePaused"
              >
                <ArchiveIcon :name="popCruisePaused ? 'play' : 'pause'" />
                <span>{{ t(popCruisePaused ? 'resumeCruise' : 'pauseCruise') }}</span>
              </button>
              <RouterLink to="/popular-scenes" class="link">{{ t('viewAll') }}</RouterLink>
            </div>
          </div>
          <div
            class="pop-viewport"
            :class="{ 'is-marquee': canPopMarquee && !motionReduced }"
            :data-paused="(popCruisePaused || !foreground) ? 'true' : undefined"
          >
            <div class="pop-track">
              <div class="pop-track-group">
                <RouterLink
                  v-for="c in popularStripCharacters"
                  :key="c.id"
                  class="pop-card-mini"
                  :to="`/popular-scenes?character=${encodeURIComponent(c.id)}`"
                  @pointerenter="popTilt.enter" @pointermove="popTilt.move" @pointerleave="popTilt.reset" @pointercancel="popTilt.reset" @focus="popTilt.reset"
                >
                  <span class="pop-portrait-frame">
                    <span class="pop-portrait-plane">
                      <RuntimeImage
                        :src="artworkReady.characters ? portraitSrc(c.id) : undefined"
                        :alt="c.displayName"
                        loading="lazy"
                        decoding="async"
                      ><template #fallback><span class="pop-portrait-fallback" aria-hidden="true"><ArchiveIcon name="image" /></span></template></RuntimeImage>
                    </span>
                  </span>
                  <span class="pop-cap">
                    <span class="pop-cap-name">{{ c.displayName }}</span>
                    <span class="pop-cap-franchise">{{ franchiseLabel(c.franchise) }}</span>
                  </span>
                </RouterLink>
              </div>
              <div v-if="canPopMarquee && !motionReduced" class="pop-track-group pop-track-clone" aria-hidden="true">
                <RouterLink
                  v-for="c in popularStripCharacters"
                  :key="`clone-${c.id}`"
                  class="pop-card-mini"
                  tabindex="-1"
                  :to="`/popular-scenes?character=${encodeURIComponent(c.id)}`"
                  @pointerenter="popTilt.enter" @pointermove="popTilt.move" @pointerleave="popTilt.reset" @pointercancel="popTilt.reset"
                >
                  <span class="pop-portrait-frame">
                    <span class="pop-portrait-plane">
                      <RuntimeImage
                        :src="artworkReady.characters ? portraitSrc(c.id) : undefined"
                        alt=""
                        loading="lazy"
                        decoding="async"
                      ><template #fallback><span class="pop-portrait-fallback" aria-hidden="true"><ArchiveIcon name="image" /></span></template></RuntimeImage>
                    </span>
                  </span>
                  <span class="pop-cap">
                    <span class="pop-cap-name">{{ c.displayName }}</span>
                    <span class="pop-cap-franchise">{{ franchiseLabel(c.franchise) }}</span>
                  </span>
                </RouterLink>
              </div>
            </div>
          </div>
        </div>
    </section>

    <!-- 画室章节入口（主创作章节 + 资料与收藏附页） -->
    <section ref="atelierSection" class="container home-section home-atelier" aria-labelledby="home-atelier-title" data-reveal>
      <div class="home-section-head">
        <h2 id="home-atelier-title" data-screentone-furniture>{{ t(manga ? 'resourcesAndWorks' : 'chapters') }}</h2>
        <RouterLink to="/guide" class="link">{{ t('guideLink') }}</RouterLink>
      </div>
      <div v-if="!manga" class="atelier-entries">
        <StudioIllustratedCard v-for="entry in creationEntries" :key="entry.id" :to="entry.to" :title="entry.title" :action="entry.action" :lead="entry.id === 'make'">
          <template #art><HomeChapterArt :art="entry.art" :active="artworkReady.entries" :lead="entry.id === 'make'" /></template>
        </StudioIllustratedCard>
      </div>
      <div ref="toolsSection" class="atelier-archive-band" :aria-label="t('resourcesAndWorks')">
        <div class="tools-grid">
          <StudioIllustratedCard to="/character" :title="shellText('characters')" icon="character" compact><template #art><img :src="artworkReady.tools ? characterSpot : undefined" width="512" height="512" alt="" loading="lazy" decoding="async" draggable="false" /></template></StudioIllustratedCard>
          <StudioIllustratedCard to="/lora" :title="t('models')" icon="model" compact><template #art><img :src="artworkReady.tools ? modelSpot : undefined" width="512" height="512" alt="" loading="lazy" decoding="async" draggable="false" /></template></StudioIllustratedCard>
          <StudioIllustratedCard to="/gallery" :title="shellText('navWorks')" icon="gallery" compact><template #art><img :src="artworkReady.tools ? collectionSpot : undefined" width="512" height="512" alt="" loading="lazy" decoding="async" draggable="false" /></template></StudioIllustratedCard>
        </div>
      </div>
    </section>
    <HomeChibiStrip :camp-featured="showPixelCamp ? campFeatured : null" />
  </article>
</template>

<script setup lang="ts">
import { homeText as t } from '@/i18n/home'
import { shellText } from '@/i18n/shell'
import { uiLocale } from '@/i18n/runtime'
import { resolveRuntimeUrl, runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { startupHomePreview, startupProfilePending } from '@/platform/startupProfile'
import { onDesktopRuntime } from '@/platform/desktop/connection'
import { profileSnapshotIsCurrent } from '@/platform/initializePlatform'
import { observeWindowVisibility } from '@/platform/windowVisibility'
import { useRuntimeImage } from '@/composables/useRuntimeImage'
import { useHomeHeroes } from '@/composables/useHomeHeroes'
import { useTheme } from '@/composables/useTheme'
import { useHomeRecentWorks, useHomeSceneHighlights } from '@/composables/useHomeArtwork'
import { useShowcaseAssets } from '@/composables/scene/useShowcaseAssets'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import StudioIllustratedCard from '@/components/ui/StudioIllustratedCard.vue'

import { readPromptDraft, subscribePromptDraft } from '@/platform/web/promptDraft'
import { popularPortraitSrc } from '@/utils/popularPortraitSource'
import { ref, reactive, computed, defineAsyncComponent, nextTick, onMounted, onActivated, onUnmounted, onDeactivated, shallowRef, watch, type CSSProperties } from 'vue'
import { useRouter } from 'vue-router'
import type { ArtworkRecord } from '@/types/artwork'
import { artworkContinueTarget } from '@/utils/artworkNavigation'
const SavedArtworkPreview = defineAsyncComponent(() => import('@/components/gallery/SavedArtworkPreview.vue'))
const recentPreview = shallowRef<ArtworkRecord | null>(null), recentPreviewSource = shallowRef<HTMLImageElement | null>(null)
const recentPreviewRequest = ref(0)
const recentGrid = ref<HTMLElement | null>(null)
const router = useRouter()
function recentImageSource(id: string | number) {
  return recentGrid.value?.querySelector<HTMLImageElement>(`.recent-cover[data-artwork-id="${CSS.escape(String(id))}"] img[data-painted]`) ?? null
}
function openRecentPreview(item: ArtworkRecord, event: MouseEvent) {
  recentTilt.flatten()
  recentPreviewSource.value = (event.currentTarget as HTMLElement).querySelector('img[data-painted]')
  recentPreview.value = item
  recentPreviewRequest.value++
}
function resumeRecent(item: ArtworkRecord) { void router.push(artworkContinueTarget(item).to) }

// KeepAlive and native window hiding are independent. Delay first-use art
// while hidden, but never blank or re-deal an already opened page on return.
const active = ref(true), windowVisible = ref(false), opened = ref(false)
const stopVisibility = observeWindowVisibility(visible => { windowVisible.value = visible })
// Text, navigation and muse controls are safe to mount before profile authority.
// Never start artwork/draft/media reads against a provisional repository.
const previewHome = startupHomePreview.value
const confirmed = ref(!previewHome)
if (previewHome) {
  const refresh = () => { confirmed.value = profileSnapshotIsCurrent() }
  const stop = onDesktopRuntime(refresh)
  window.addEventListener('huiyu:profile-sync-complete', refresh)
  onUnmounted(() => { stop(); window.removeEventListener('huiyu:profile-sync-complete', refresh) })
}
const profileReadable = computed(() => !startupProfilePending.value && confirmed.value)
const foreground = computed(() => active.value && windowVisible.value && profileReadable.value)
watch(foreground, shown => { if (shown) opened.value = true }, { immediate: true })
onActivated(() => { active.value = true })
onDeactivated(() => { active.value = false; recentPreview.value = null })
onUnmounted(stopVisibility)

const SceneCard = defineAsyncComponent(() => import('@/components/SceneCard.vue'))
import { franchiseLabel } from '@/utils/franchiseLabel'
import { useCharacterAtmosphere } from '@/composables/useCharacterAtmosphere'
import HomeArtJournal from '@/components/home/HomeArtJournal.vue'
import HomeArtworkCover from '@/components/home/HomeArtworkCover.vue'
import HomeChibiStrip from '@/components/home/HomeChibiStrip.vue'
import { useDesktopPreferences } from '@/composables/useDesktopInteraction'
import type { CampCharacter } from '@/utils/terrariaCamp'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
const HomePixelCamp = defineAsyncComponent(() => import('@/components/home/HomePixelCamp.vue'))
const { themeStyle } = useDesktopPreferences()
const campFeatured = ref<CampCharacter | null>(null)
const manga = computed(() => themeStyle.value === 'manga')
const showPixelCamp = computed(() => opened.value && themeStyle.value === 'terraria' && isLocalStudioHost())
import StudioActionLink from '@/components/ui/StudioActionLink.vue'
import StudioSkeleton from '@/components/ui/StudioSkeleton.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import CardEdgeLight from '@/components/visual/CardEdgeLight.vue'
import { useStageParallax } from '@/composables/useStageParallax'
import { useListArtworkTilt } from '@/composables/useArtworkTilt'
import { useMotionPreference } from '@/composables/useMotionPreference'
import HomeChapterArt from '@/components/home/HomeChapterArt.vue'
import { useHomeChapterArt } from '@/composables/useHomeChapterArt'
import characterOriginal from '@/assets/illustrations/atelier-character-spot.webp'
import modelOriginal from '@/assets/illustrations/atelier-model-spot.webp'
import collectionOriginal from '@/assets/illustrations/atelier-collection-spot.webp'
import { useThemeIllustration } from '@/composables/useThemeIllustration'
import { useScrollReveal } from '@/composables/useScrollReveal'
import { useSceneStore } from '@/stores/sceneStore'

useScrollReveal()
const heroStage = ref<HTMLElement | null>(null)
const heroParallax = useStageParallax(heroStage)
const popTilt = useListArtworkTilt('.pop-portrait-plane', () => true, { maxTilt: 3.5, maxLift: 2 })
const motionReduced = useMotionPreference()
const popCruisePaused = ref(false)
const HERO_MOTES: ReadonlyArray<{ id: number; style: CSSProperties }> = [
  { id: 1, style: { '--hm-x': '46%', '--hm-y': '22%', '--hm-size': '5px', '--hm-duration': '11s', '--hm-delay': '-2s', '--hm-dx': '14px', '--hm-dy': '-28px' } as CSSProperties },
  { id: 2, style: { '--hm-x': '58%', '--hm-y': '68%', '--hm-size': '4px', '--hm-duration': '14s', '--hm-delay': '-7s', '--hm-dx': '-12px', '--hm-dy': '-34px' } as CSSProperties },
  { id: 3, style: { '--hm-x': '71%', '--hm-y': '30%', '--hm-size': '6px', '--hm-duration': '13s', '--hm-delay': '-4s', '--hm-dx': '18px', '--hm-dy': '-30px' } as CSSProperties },
  { id: 4, style: { '--hm-x': '82%', '--hm-y': '72%', '--hm-size': '4px', '--hm-duration': '15s', '--hm-delay': '-9s', '--hm-dx': '-16px', '--hm-dy': '-36px' } as CSSProperties },
  { id: 5, style: { '--hm-x': '90%', '--hm-y': '42%', '--hm-size': '5px', '--hm-duration': '12s', '--hm-delay': '-5s', '--hm-dx': '-10px', '--hm-dy': '-26px' } as CSSProperties },
  { id: 6, style: { '--hm-x': '36%', '--hm-y': '78%', '--hm-size': '3px', '--hm-duration': '16s', '--hm-delay': '-11s', '--hm-dx': '12px', '--hm-dy': '-32px' } as CSSProperties },
]
const inspirationSection = ref<HTMLElement | null>(null)
const atelierSection = ref<HTMLElement | null>(null)
const toolsSection = ref<HTMLElement | null>(null)
const artworkReady = reactive({ characters: false, entries: false, tools: false })
let artworkObserver: IntersectionObserver | undefined
onMounted(() => {
  if (!('IntersectionObserver' in window)) {
    artworkReady.characters = artworkReady.entries = artworkReady.tools = true
    loadPopularCharacters()
    return
  }
  const sections = new Map<HTMLElement | null, keyof typeof artworkReady>([
    [inspirationSection.value, 'characters'], [atelierSection.value, 'entries'], [toolsSection.value, 'tools'],
  ])
  // Native lazy loading eagerly fetches several screens ahead. Keep links and
  // reserved artwork space immediately available, then warm images near view.
  artworkObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const section = sections.get(entry.target as HTMLElement)
      if (entry.isIntersecting && section) {
        artworkReady[section] = true
        if (section === 'characters') loadPopularCharacters()
        artworkObserver?.unobserve(entry.target)
      }
    }
  }, { rootMargin: '100px' })
  for (const section of sections.keys()) if (section) artworkObserver.observe(section)
})
onUnmounted(() => artworkObserver?.disconnect())
const studioArt = useHomeChapterArt('draw')
const sceneArt = useHomeChapterArt('scene')
const motionArt = useHomeChapterArt('motion')
const roomArt = useHomeChapterArt('room')
const archiveArt = useHomeChapterArt('collection')
const characterSpot = useThemeIllustration(characterOriginal, 'character')
const modelSpot = useThemeIllustration(modelOriginal, 'model')
const collectionSpot = useThemeIllustration(collectionOriginal, 'collection')

let awaitingProfile = false
const draftTitle = ref<string | null>(null)
const draftHint = computed(() => draftTitle.value === null ? '' : t('lastDraft', { title: draftTitle.value || t('unfinished') }))
const { recentWorks, loading: recentWorksLoading, error: recentWorksError, sourceRevision: recentSourceRevision,
  recentCovers, loadCovers, coverUrl, previewUrl, load: loadRecentWorks, markPainted, releaseUnusedCovers } = useHomeRecentWorks(recentGrid, foreground)
const recentTilt = useListArtworkTilt('.recent-cover-plane', () => !recentWorksLoading.value, { maxTilt: 4.5, maxLift: 4 })
watch(recentSourceRevision, () => {
  awaitingProfile = true
  draftTitle.value = null
  // Also retire the click while the async preview component is still loading.
  recentPreview.value = null; recentPreviewSource.value = null; recentPreviewRequest.value++
}, { flush: 'sync' })
async function retryRecentWorks(event: MouseEvent) {
  const origin = event.currentTarget, revision = recentSourceRevision.value
  const page = origin instanceof HTMLElement && document.activeElement === origin ? origin.closest('.home-page') : null
  await loadRecentWorks()
  await nextTick()
  if (revision === recentSourceRevision.value && page?.isConnected && document.activeElement === document.body) {
    page.querySelector<HTMLElement>('.home-resume .recent-card, .recent-empty-state .btn')?.focus({ preventScroll: true })
  }
}
const journalReady = ref(false)
const journalEnabled = () => opened.value && journalReady.value
const { recentScenes, featuredScenes, loading: journalLoading, error: journalError, canRefresh: canRefreshJournal, refresh: refreshJournal } = useHomeSceneHighlights(journalEnabled)
const { entryFor: sampleEntryFor, thumbUrl: sampleThumbUrl } = useShowcaseAssets(undefined, journalEnabled)
const sceneStore = useSceneStore()
const homeMuse = ref<'nene' | 'natsume'>('nene')
const museThemeStyle = useCharacterAtmosphere(() => homeMuse.value, () => sceneStore.characters)
const creationEntries = computed(() => [
  { id: 'make', title: t('startDrawing'), action: t('openDrawing'), to: '/prompt-builder', art: studioArt.value },
  { id: 'scene', title: shellText('inspiration'), action: t('findInspiration'), to: '/scene-explorer', art: sceneArt.value },
  { id: 'motion', title: shellText('video'), action: t('startCreating'), to: '/studio-projects?tool=video', art: motionArt.value },
  { id: 'room', title: shellText('room'), action: t('enterRoom'), to: `/chat?character=${homeMuse.value}`, art: roomArt.value },
  { id: 'archive', title: shellText('navLookbook'), action: t('openLookbook'), to: '/showcase', art: archiveArt.value },
])
const heroImmediate = ref(false)
const heroSheenSeq = ref(0)
const heroSheenPending = ref(false)
const heroName = computed(() => homeMuse.value === 'nene' ? t('nene') : t('natsume'))
const { displayTheme } = useTheme()
const { heroes } = useHomeHeroes(() => opened.value, () => displayTheme.value)
const { image: heroImage, loaded: heroLoaded, failed: heroFailed, retry: reloadHero } = useRuntimeImage(() => opened.value ? heroes.value[homeMuse.value].image : '')
const displayedMuse = ref<'nene' | 'natsume' | null>(null)
const paintedHeroes = reactive<Partial<Record<'nene' | 'natsume', { src: string; crossorigin?: '' | 'anonymous' | 'use-credentials' }>>>({})
// Let the first visible image load and paint in its own node. Only a replacement
// needs a hidden decoder while the previously painted portrait remains on screen.
const visibleHero = computed(() => {
  const previous = displayedMuse.value && paintedHeroes[displayedMuse.value]
  return previous && (displayedMuse.value !== homeMuse.value || previous.src !== heroImage.value.src)
    ? previous : heroImage.value
})
const preloadedHeroUrls = new Set<string>()
const portraitName = computed(() => (displayedMuse.value || homeMuse.value) === 'nene' ? t('nene') : t('natsume'))
function warmAlternateHero(url: string) {
  if (typeof Image === 'undefined' || !url) return
  const resolved = resolveRuntimeUrl(url)
  if (!resolved || preloadedHeroUrls.has(resolved)) return
  const probe = new Image()
  probe.decoding = 'async'
  probe.setAttribute('fetchpriority', 'low')
  probe.onload = () => { preloadedHeroUrls.add(resolved) }
  probe.src = resolved
}
// Prioritize the chosen portrait; swap synchronously when the opposite theme image is preloaded
// so the circular view-transition reveals the day/night lighting change in one unified sweep.
watch([homeMuse, () => heroImage.value.src, heroLoaded], ([muse, src, loaded]) => {
  if (loaded || (src && preloadedHeroUrls.has(src))) {
    paintedHeroes[muse] = { src, crossorigin: heroImage.value.crossorigin }
    if (src) preloadedHeroUrls.add(src)
  }
  if (paintedHeroes[muse]?.src === src) displayedMuse.value = muse
}, { immediate: true, flush: 'sync' })
const showHeroLoading = ref(false)
watch(
  [heroLoaded, heroFailed, () => heroImage.value.src, displayedMuse, homeMuse],
  ([loaded, failed, src, shown, muse], _, onCleanup) => {
    const alreadyReady = loaded || failed || !src
      || preloadedHeroUrls.has(src)
      || (shown === muse && paintedHeroes[muse]?.src === src)
    if (alreadyReady) {
      showHeroLoading.value = false
      return
    }
    showHeroLoading.value = false
    const timer = setTimeout(() => { showHeroLoading.value = true }, 240)
    onCleanup(() => clearTimeout(timer))
  },
  { immediate: true, flush: 'sync' },
)
watch([foreground, heroLoaded], ([shown, loaded]) => {
  if (!shown || !loaded) return
  const current = heroes.value[homeMuse.value]
  const other = heroes.value[homeMuse.value === 'nene' ? 'natsume' : 'nene']
  warmAlternateHero(other.image)
  warmAlternateHero(current.alternateImage)
})
watch(runtimeResourceIdentity, () => { delete paintedHeroes.nene; delete paintedHeroes.natsume; preloadedHeroUrls.clear(); displayedMuse.value = null }, { flush: 'sync' })
watch(displayedMuse, (next, prev) => {
  if (!next || !prev || next === prev) return
  if (heroSheenPending.value && !heroImmediate.value && !motionReduced.value) {
    heroSheenPending.value = false
    heroSheenSeq.value += 1
  } else {
    heroSheenPending.value = false
  }
})
watch(motionReduced, reduced => {
  if (reduced) { heroSheenPending.value = false; heroSheenSeq.value = 0 }
})
function selectMuse(muse: 'nene' | 'natsume', event: MouseEvent) {
  const isKeyboard = event.detail === 0
  heroImmediate.value = isKeyboard
  if (muse === homeMuse.value) return
  heroSheenPending.value = !isKeyboard && !motionReduced.value
  if (isKeyboard) heroSheenSeq.value = 0
  homeMuse.value = muse
}
function retryHero(event: MouseEvent) {
  const origin = event.currentTarget
  const hero = origin instanceof HTMLElement && document.activeElement === origin ? origin.closest('.home-hero') : null
  reloadHero()
  if (hero) void nextTick(() => {
    // The retry button leaves with its error state; preserve only the focus
    // it owned, and never pull the user back from a newly focused control.
    if (hero.isConnected && document.activeElement === document.body) {
      hero.querySelector<HTMLButtonElement>('.hero-muses button[aria-pressed="true"]')?.focus({ preventScroll: true })
    }
  })
}

// ── 热门角色：样张立绘横条（立绘来自展示库发布 assets/characters/popular-<id>.png） ──
const popularCharacters = computed(() => sceneStore.directoryCharacters)
const popularStripCharacters = computed(() => popularCharacters.value.slice(0, 16))
const canPopMarquee = computed(() => popularStripCharacters.value.length >= 6)
const directoryPending = ref(true)
let directoryRequest = 0
function loadPopularCharacters() {
  if (!profileReadable.value) return
  const request = ++directoryRequest
  directoryPending.value = true
  void sceneStore.loadCharacterDirectory().catch(error => console.warn('角色加载失败：', error))
    .finally(() => { if (request === directoryRequest) directoryPending.value = false })
}
watch([() => sceneStore.version, profileReadable], () => { if (artworkReady.characters) loadPopularCharacters() })
function portraitSrc(id: string): string {
  // 横条卡片仅 ~180px 宽，加载 1.2MB 原图曾把首页资源预算打爆 5 倍（16MB）。
  // 改用 build-character-thumbs.py 预生成的 360px WebP 缩略图（~19KB/张）；
  // 源 PNG 重发后需重跑该脚本（mtime 过期自动重建）。
  return resolveRuntimeUrl(popularPortraitSrc(id, sceneStore.version || 3))
}

function charName(id: string | undefined) {
  return id === 'nene' ? t('neneShort') : id === 'natsume' ? t('natsumeShort') : id || '·'
}
function fmtDate(ts: string | number | undefined) {
  const value = typeof ts === 'number' || typeof ts === 'string' ? ts : 0
  return new Date(value).toLocaleDateString(uiLocale.value, { month: 'short', day: 'numeric' })
}

function readDraft(): { updatedAt: number; sceneId?: string; sceneTitle?: string; story?: string } | null {
  try {
    const parsed: unknown = JSON.parse(readPromptDraft() || 'null')
    if (!parsed || typeof parsed !== 'object') return null
    const draft = parsed as Record<string, unknown>
    if (!Number(draft.updatedAt)) return null
    return {
      updatedAt: Number(draft.updatedAt),
      sceneId: typeof draft.sceneId === 'string' ? draft.sceneId : undefined,
      sceneTitle: typeof draft.sceneTitle === 'string' ? draft.sceneTitle : undefined,
      story: typeof draft.story === 'string' ? draft.story : undefined,
    }
  } catch { return null }
}

const continueLink = computed(() => {
  if (draftHint.value) return { to: '/prompt-builder?resume=1', label: t('continueDraft') }
  const latest = recentWorks.value[0]
  return latest ? artworkContinueTarget(latest, 'regen', t) : { to: '/scene-explorer', label: t('chooseScene') }
})
const continueHint = computed(() => {
  const latest = recentWorks.value[0]
  return draftHint.value || (latest ? t('lastSaved', { title: latest.sceneTitle || latest.scene || t('untitled') }) : '')
})

function refreshDraft() {
  if (!foreground.value) return
  awaitingProfile = !profileSnapshotIsCurrent()
  if (awaitingProfile) { draftTitle.value = null; return }
  const draft = readDraft()
  if (!draft || (!draft.sceneId && !draft.story)) { draftTitle.value = null; return }
  const characters = Array.from(draft.sceneTitle || draft.story || '')
  draftTitle.value = characters.slice(0, 24).join('') + (characters.length > 24 ? '…' : '')
}

watch(foreground, (shown, _, onCleanup) => {
  if (!shown) return
  const stop = subscribePromptDraft(refreshDraft)
  // Reconnecting to the same unchanged draft need not emit a per-key update.
  // Read after the sync event has returned and its authority is committed.
  const synced = () => { if (awaitingProfile) queueMicrotask(refreshDraft) }
  window.addEventListener('huiyu:profile-sync-complete', synced)
  onCleanup(() => { stop(); window.removeEventListener('huiyu:profile-sync-complete', synced) })
  refreshDraft()
}, { immediate: true })

</script>

<style scoped src="@/assets/css/home.css"></style>
