<template>
  <article ref="archiveRoot" class="page character-page library-page character-editorial" tabindex="-1" :aria-busy="loading" :style="[characterAtmosphereStyle, { '--character-ornament': portraitPalette.accent }]">
    <header class="library-header" data-route-arrive><div><h1 data-screentone-furniture>{{ t('profiles') }}</h1></div><div class="archive-header-actions"><button v-if="!showShelf" type="button" class="btn btn-ghost" @click="showBookshelf"><ArchiveIcon name="gallery" />{{ t('backToBookshelf') }}</button><CharacterContextNav v-if="current" :character-id="current.id" active="profile" :scene-path="isPopular ? '/popular-scenes' : '/scene-explorer'" /><RouterLink v-else to="/popular-scenes" class="btn btn-ghost"><ArchiveIcon name="image" />{{ t('browseCharacterScenes') }}</RouterLink></div></header>

    <ArchiveStatePanel
      v-if="loading"
      kind="loading"
      :title="t('loading')"
    />
    <ArchiveStatePanel
      v-else-if="loadError"
      kind="error"
      :title="t('loadFailed')"
      :message="t('loadFailedHint')"
    >
      <button class="btn btn-primary" type="button" @click="retryProfiles">{{ t('reload') }}</button>
    </ArchiveStatePanel>
    <ArchiveStatePanel
      v-else-if="!characters.length"
      kind="empty"
      :title="t('noCharacters')"
    />
    <template v-else>
        <CharacterBookshelf v-if="showShelf || shelfVisited" v-show="showShelf" v-content-motion:left="showShelf" ref="bookshelf" :items="directoryItems" :selected-id="lastViewedId" :initial-state="initialShelf" @vue:mounted="shelfVisited = true" @select="selectCharacter" />
      <div v-if="!showShelf" class="library-layout" v-content-motion:right="!showShelf">
        <BrowsingCharacterDirectory v-model:search="directorySearch" :items="directoryItems" :selected-id="current?.id || ''" @select="selectCharacter" />
        <div ref="profileAnchor" tabindex="-1" class="library-detail" data-route-arrive>
          <div class="archive-view-switch studio-segments" role="group" :aria-label="t('profileSections')"><AnimatedSelection />
            <button type="button" :aria-pressed="archiveSection === 'profile'" @click="archiveSection = 'profile'">{{ t('profileTab') }}</button>
            <button type="button" :aria-pressed="archiveSection === 'relations'" @pointerenter="prewarmRelations" @focus="prewarmRelations" @click="archiveSection = 'relations'">{{ t('relationsTab') }}</button>
          </div>
          <div v-if="archiveSection === 'relations' && current" v-content-motion:right="archiveSection">
            <AsyncPanel :key="sceneStore.version" :loader="loadRelationsPanel" :label="t('relationMap')" v-slot="{ component }">
              <component :is="component" :profiles="relationProfiles" :character-id="current.id" @open-profile="openRelatedProfile" />
            </AsyncPanel>
          </div>
          <div v-else v-content-motion:[profileMotionDir]="`${archiveSection}:${current?.id}`">
      <section v-if="current" :aria-label="t('namedProfile', { name: currentName })" class="character-hero">
        <CharacterParticleStage :character-id="current.id" :name="currentName" :initial-original="preferOriginal">
          <div class="portrait" :class="{ natsume: current.id === 'natsume' }" :data-portrait-state="paintedPortrait?.state || portraitView.state" :aria-busy="portraitPending">
            <img v-for="frame in portraitFrames" :key="frame.token" :crossorigin="frame.crossorigin" class="portrait-image"
              :src="frame.src" :data-attempt-token="frame.token" :class="{ 'is-loaded': frame.token === paintedPortrait?.token, 'is-candidate': frame.token !== paintedPortrait?.token, 'is-continuous': frame.continued }"
              :alt="frame.token === paintedPortrait?.token ? (portraitPending || portraitError ? t('lastPortraitAlt', { name: currentName }) : (uiLocale === 'zh-CN' ? current.portrait?.alt || currentName : currentName)) : ''" :aria-hidden="frame.token !== paintedPortrait?.token ? 'true' : undefined"
              loading="eager" decoding="async" @load="measurePortrait"
              @error="onPortraitError" />
            <span v-if="!paintedPortrait && showPortraitLoading" class="portrait-loading" role="status"><ArchiveIcon name="image" />{{ t('portraitLoading') }}</span>
            <div v-if="!paintedPortrait && portraitView.state === 'missing'" class="portrait-missing" role="status">
              <ArchiveIcon name="image" class="portrait-missing-icon" />
              <strong class="portrait-missing-title">{{ portraitView.reason === 'empty' ? t('portraitUnregistered') : t('portraitMissing') }}</strong>
              <span class="portrait-missing-text">{{ portraitMissingText }}</span>
            </div>
            <div v-if="portraitFeedback || portraitError" class="portrait-feedback">
              <p v-if="portraitFeedback" role="status">{{ portraitFeedback }}</p>
              <button v-if="portraitError" class="btn btn-ghost btn-sm" type="button" @click="retryPortrait"><ArchiveIcon name="refresh" />{{ t('retry') }}</button>
            </div>
          </div>
          <template #plate-meta>
            <RouterLink v-if="isLocalStudioHost()" class="btn btn-ghost btn-sm" :to="{ path: '/scene-manager', query: { tab: 'portraits', character: current.id } }"><ArchiveIcon name="image" />{{ t('changePortrait') }}</RouterLink>
            <span class="portrait-badge"><ArchiveIcon name="image" /> {{ paintedPortrait && (portraitPending || portraitError) ? t('lastPortrait') : characterArtEntry(current.id) ? t('customPortrait') : isPopularPortraitPending(current.id) ? t('pendingPortrait') : isPopular ? t('sceneSample') : t('portrait') }}</span>
            <StudioTooltip :content="franchiseLabel(franchiseKey(current.source))">
              <span class="portrait-source" tabindex="0">{{ franchiseLabel(franchiseKey(current.source)) }}</span>
            </StudioTooltip>
          </template>
        </CharacterParticleStage>
        <div class="character-reading-column">
        <div class="character-profile">
          <h2 class="character-name">{{ currentName }}</h2>
          <div v-if="hasIdentity" class="identity-row">
            <span v-if="displayIdentity.role" class="item role">{{ displayIdentity.role }}</span>
            <span v-if="displayIdentity.age" class="item">{{ displayIdentity.age }}</span>
            <span v-if="displayIdentity.occupation" class="item">{{ displayIdentity.occupation }}</span>
            <span v-if="displayIdentity.faction" class="item">{{ displayIdentity.faction }}</span>
          </div>
          <div v-if="current.alias?.length" class="character-alias">{{ current.alias.join(' / ') }}</div>
          <dl v-if="dossierSpecs.length" class="character-specs" :aria-label="t('profileFacts')">
            <div v-for="spec in dossierSpecs" :key="spec.label" class="character-spec-item">
              <dt>{{ spec.label }}</dt>
              <dd>{{ spec.value }}</dd>
            </div>
          </dl>
          <div class="character-actions" :aria-label="t('quickActions')">
            <RouterLink class="btn btn-primary" :to="isPopular
              ? `/prompt-builder?popular=${encodeURIComponent(current.id)}`
              : `/prompt-builder?char=${encodeURIComponent(current.id)}`"><ArchiveIcon name="spark" />{{ t('startDrawing') }}</RouterLink>
            <RouterLink v-if="!isPopular" class="btn btn-ghost" :to="`/chat?character=${encodeURIComponent(current.id)}`">{{ t('characterRoom') }}</RouterLink>
            <RouterLink class="btn btn-ghost" :to="isPopular
              ? `/popular-scenes?character=${encodeURIComponent(current.id)}`
              : `/scene-explorer?character=${encodeURIComponent(current.id)}`">{{ isPopular ? t('relatedScenes') : t('coreScenes') }}</RouterLink>
            <RouterLink v-if="portraitSources.main && !isPopularPortraitPending(current.id)" class="btn btn-quiet btn-sm" :to="{ path: '/studio-projects', query: { character: current.id } }"><ArchiveIcon name="folder" />{{ t('projects') }}</RouterLink>
            <StudioTooltip v-if="animeResourceUrl" :content="t('searchAnimeGarden')">
              <a class="btn btn-quiet btn-sm" :href="animeResourceUrl" target="_blank" rel="noopener noreferrer"
                :aria-label="t('searchAnimeGardenAria', { work: animeResourceWork })"><ArchiveIcon name="search" /><span class="anime-resource-title">{{ animeResourceWork }}</span></a>
            </StudioTooltip>
          </div>
          <figure v-if="characterConfig?.officialQuote || characterConfig?.officialQuoteCn || displayVoice" class="voice-block">
            <div class="voice-block-inner">
              <figcaption class="voice-label">
                <ArchiveIcon name="chat" />
                <span>{{ characterConfig?.officialQuote ? t('signatureQuote') : t('speechExample') }}</span>
              </figcaption>
              <p v-if="displayVoicePrimary" class="voice-line">{{ displayVoicePrimary }}</p>
              <blockquote v-if="characterConfig?.officialQuote" class="voice-jp" lang="ja">{{ characterConfig.officialQuote }}</blockquote>
              <p v-if="displayVoiceTone" class="voice-tone">{{ displayVoiceTone }}</p>
            </div>
          </figure>
          <div v-if="displayTags.length" class="tags-grid">
            <span v-for="tag in displayTags" :key="tag" class="tag-chip">{{ tag }}</span>
          </div>
          <section v-if="displayStory" class="character-story" :aria-label="t('story')">
            <h3 class="lab">{{ t('story') }}</h3>
            <p id="character-background" class="profile-story" :class="{ expanded: bgExpanded }">{{ displayStory }}</p>
            <button class="profile-story-toggle" type="button" :aria-expanded="bgExpanded" aria-controls="character-background" @click="bgExpanded = !bgExpanded">{{ bgExpanded ? t('collapse') : t('expand') }}<StudioToggleIcon :active="bgExpanded" /></button>
          </section>
          <div v-if="displayPersonality.length || displayLikes.length" class="detail-grid">
            <section v-if="displayPersonality.length" class="detail-section profile-detail-card"><div class="lab"><ArchiveIcon name="star" />{{ t('personality') }}</div><div class="chips"><span v-for="p in displayPersonality" :key="p" class="chip trait">{{ p }}</span></div></section>
            <section v-if="displayLikes.length" class="detail-section profile-detail-card"><div class="lab"><ArchiveIcon name="love" />{{ t('likes') }}</div><div class="chips"><span v-for="l in displayLikes" :key="l" class="chip">{{ l }}</span></div></section>
          </div>
        </div>

      <details v-if="current?.lora" :key="current.id" class="character-production">
        <StudioDisclosureSummary><span><ArchiveIcon name="image" />{{ t('modelInfo') }}</span><span class="production-hint">{{ t('loraAndTriggers') }}</span></StudioDisclosureSummary>
        <div class="production-content" data-disclosure-content>
          <section v-if="current.lora" class="detail-section">
            <h3 class="lab">{{ t('linkedLora') }}</h3>
            <div v-if="current.lora.name" class="char-lora">{{ t('registered') }}<code>{{ current.lora.name }}</code></div>
            <div v-if="current.lora.trigger_words?.length" class="char-lora">{{ t('triggers') }}<code>{{ current.lora.trigger_words.join(', ') }}</code></div>
            <RouterLink v-else to="/prompt-builder" class="char-lora link">{{ t('drawingStudio') }}<ArchiveIcon name="chevron-down" /></RouterLink>
          </section>
        </div>
      </details>

      <section v-if="current" :key="current.id" ref="recommendationRoot" class="recommend-section" :tabindex="recommendationsRequested ? -1 : 0"
        :aria-busy="recommendationsLoading" :aria-label="t('characterDefiningScenes')" data-reveal data-reveal-delay="2" @focusin="requestRecommendations">
        <div class="recommend-head">
          <div>
            <h2 class="recommend-title" data-screentone-furniture>{{ t('characterDefiningScenes') }}</h2>
          </div>
          <a v-if="officialProfileUrl" class="official-link" :href="officialProfileUrl" target="_blank" rel="noreferrer">{{ t('officialSource') }}</a>
        </div>
        <ArchiveStatePanel v-if="recommendationsLoading" kind="loading" :title="t('reading')" compact />
        <ArchiveStatePanel v-else-if="recommendationsError" kind="error" :title="t('readFailed')" :message="t('retryHint')" compact>
          <button class="btn btn-ghost btn-sm" type="button" @click="retryRecommendations">{{ t('retry') }}</button>
        </ArchiveStatePanel>
        <ArchiveStatePanel v-else-if="recommendationsRequested && !recommendations.length" kind="empty" :title="t('noScenes')" compact />
        <div v-else-if="recommendationsRequested" class="recommend-grid">
          <article v-for="s in recommendations" :key="s.id" class="recommend-card card-info" :data-sensitive="isRecommendSensitive(s) || undefined">
            <div class="cg-cover">
              <RuntimeImage :src="recommendThumbSrc(s.id)" v-slot="{ image, loaded, failed }">
                <img v-if="image.src && !failed" v-bind="image" class="cg-thumb" :class="{ 'is-ready': loaded }" alt="" loading="lazy" decoding="async" />
                <SensitivePreviewVeil v-if="loaded && !failed && isRecommendSensitive(s)" :src="image.src" :crossorigin="image.crossorigin" />
              </RuntimeImage>
              <span class="cg-archive-code">{{ recommendArchiveCode(s.id) }}</span>
              <span v-if="isRecommendSensitive(s)" class="cg-rating-badge">R18</span>
            </div>
            <div class="cg-body">
              <h3 class="cg-title">{{ displayRecommendationTitle(s) }}</h3>
              <div v-if="displayRecommendationReason(s.id)" class="cg-reason">{{ displayRecommendationReason(s.id) }}</div>
              <p class="cg-story">{{ displayRecommendationStory(s) }}</p>
              <footer class="cg-actions">
                <button v-if="displayRecommendationStory(s)" class="btn btn-quiet btn-sm" type="button" :aria-label="t('fullStory', { title: displayRecommendationTitle(s) })" @click="openRecommendationStory(s, $event)">{{ t('readStory') }}</button>
                <RouterLink class="btn btn-ghost btn-sm" :to="recommendationDrawUrl(s)">{{ t('drawScene') }}</RouterLink>
              </footer>
            </div>
          </article>
        </div>
      </section>
        </div>
      </section>
          </div>
        </div>
      </div>
    </template>
    <Teleport to="body">
      <dialog ref="recommendationDialog" class="recommendation-story-dialog" aria-labelledby="recommendation-story-title"
        @cancel.prevent.stop="recommendationStoryDialog.close()" @keydown.esc.stop @click="closeRecommendationBackdrop">
        <header class="recommendation-story-head">
          <div><h2 id="recommendation-story-title">{{ activeStory ? displayRecommendationTitle(activeStory) : '' }}</h2></div>
          <button class="btn btn-ghost btn-sm btn-icon" type="button" :aria-label="t('closeStory')" autofocus @click="recommendationStoryDialog.close()"><ArchiveIcon name="close" /></button>
        </header>
        <p ref="recommendationStoryBody" class="recommendation-story-body" tabindex="0">{{ activeStory ? displayRecommendationStory(activeStory) : '' }}</p>
        <footer class="recommendation-story-actions">
          <RouterLink v-if="activeStory" class="btn btn-primary" :to="recommendationDrawUrl(activeStory)"><ArchiveIcon name="spark" />{{ t('drawScene') }}</RouterLink>
        </footer>
      </dialog>
    </Teleport>
  </article>
</template>

<script lang="ts">
import type { CharacterBookshelfState } from '@/components/library/CharacterBookshelf.vue'

// Keep only browsing values across route unmounts, without retaining the page or its resources.
let archiveBrowse: { search: string; shelf?: CharacterBookshelfState } = { search: '' }
</script>

<script setup lang="ts">
import { characterLibraryText as t } from '@/i18n/characterLibrary'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { resolveRuntimeUrl } from '@/platform/runtimeUrl'
import { popularPortraitFullSrc } from '@/utils/popularPortraitSource'
import neneShelfPortrait from '@/assets/illustrations/nene-portrait-384.webp'
import natsumeShelfPortrait from '@/assets/illustrations/natsume-portrait-384.webp'
import { characterArtEntry } from '@/platform/characterArtState'
import { characterParticleTheme, clearCharacterAtmosphere } from '@/utils/characterTheme'
import { useCharacterAtmosphere } from '@/composables/useCharacterAtmosphere'
import {
  useCharacterRecommendations, useCharacterArchiveNavigation, usePortraitFallback,
} from '@/composables/useCharacterRecommendations'
import { CHARACTERS } from '@/config/characters'

import CharacterParticleStage from '@/components/library/CharacterParticleStage.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import SensitivePreviewVeil from '@/components/visual/SensitivePreviewVeil.vue'
import { ref, computed, defineAsyncComponent, nextTick, onActivated, onBeforeUnmount, onMounted, shallowReactive, toRaw, watch } from 'vue'
import { catalogApi } from '@/api/catalogApi'
import { useSceneStore } from '@/stores/sceneStore'
import CharacterBookshelf from '@/components/library/CharacterBookshelf.vue'
import CharacterContextNav from '@/components/library/CharacterContextNav.vue'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioToggleIcon from '@/components/ui/StudioToggleIcon.vue'
import { useScrollReveal } from '@/composables/useScrollReveal'
import { franchiseLabel, franchiseKey } from '@/utils/franchiseLabel'
import {
  parseCharacterProfiles, popularPortraitSrc, isPopularPortraitPending,
} from '@/utils/characterProfiles'
import { prefetchAsyncPanel } from '@/utils/asyncPanelCache'
import {
  localizeBlueprintDescription, localizeBlueprintTitle, localizeCharacterName,
  localizeCharacterProfile, localizeCoreSceneDetail, localizeCurationReason, localizeSceneTitle,
} from '@/i18n/dataDisplay'
import { uiLocale } from '@/i18n/runtime'

const BrowsingCharacterDirectory = defineAsyncComponent(() => import('@/components/library/BrowsingCharacterDirectory.vue'))
const sceneStore = useSceneStore()
const characters = computed(() => parseCharacterProfiles(sceneStore.archiveProfiles))
interface LoadedRelationGraph { ownerId: string | null; hasGraph: boolean; graph: unknown }
const relationsByCharacter = shallowReactive(new Map<string, LoadedRelationGraph>())
const relationsInflight = new Map<string, Promise<void>>()
async function ensureRelationsFor(id?: string): Promise<void> {
  if (!id) return
  if (!isLocalStudioHost()) {
    await sceneStore.loadCharacterProfiles()
    return
  }
  if (relationsByCharacter.has(id)) return
  const existing = relationsInflight.get(id)
  if (existing) return existing
  const version = sceneStore.version
  const task = catalogApi.relations(id)
    .then(reply => {
      if (version === sceneStore.version) {
        relationsByCharacter.set(id, { ownerId: reply.ownerId, hasGraph: reply.hasGraph, graph: reply.graph })
      }
    })
    .catch(() => sceneStore.loadCharacterProfiles())
    .finally(() => { if (relationsInflight.get(id) === task) relationsInflight.delete(id) })
  relationsInflight.set(id, task)
  return task
}
const relationProfiles = computed(() => {
  if (!isLocalStudioHost() || sceneStore.characters.length) {
    return parseCharacterProfiles(toRaw(sceneStore.characters))
  }
  const activeId = current.value?.id
  const loaded = activeId ? relationsByCharacter.get(activeId) : undefined
  if (!loaded || !loaded.hasGraph) return characters.value
  const ownerId = loaded.ownerId || activeId
  const rawList = toRaw(sceneStore.archiveProfiles)
  const ownerIndex = rawList.findIndex(item => item.id === ownerId)
  if (ownerIndex < 0) return characters.value
  const patched = parseCharacterProfiles([{ ...rawList[ownerIndex], relationshipGraph: loaded.graph }])[0]
  if (!patched) return characters.value
  return characters.value.map(profile => profile.id === patched.id ? patched : profile)
})
const archiveSection = ref<'profile' | 'relations'>('profile')
const profileMotionDir = ref<'left' | 'up'>('up')
watch(archiveSection, (next, prev) => {
  profileMotionDir.value = next === 'profile' && prev === 'relations' ? 'left' : 'up'
}, { flush: 'sync' })
async function loadRelationsPanel() {
  const [panel] = await Promise.all([
    import('@/components/library/CharacterRelationsPanel.vue'),
    ensureRelationsFor(current.value?.id),
  ])
  return panel
}
function prewarmRelations() {
  prefetchAsyncPanel(loadRelationsPanel)
  void ensureRelationsFor(current.value?.id)
}
async function openRelatedProfile(id: string) {
  archiveSection.value = 'profile'; selectCharacter(id)
  await nextTick()
  profileAnchor.value?.focus({ preventScroll: true })
}
const loading = ref(!characters.value.length)
const profileAnchor = ref<HTMLElement | null>(null)
const archiveRoot = ref<HTMLElement | null>(null)
const bookshelf = ref<InstanceType<typeof CharacterBookshelf> | null>(null)
const shelfVisited = ref(false)
const initialShelf = archiveBrowse.shelf
const directorySearch = ref(archiveBrowse.search)
onBeforeUnmount(() => {
  archiveBrowse = { search: directorySearch.value, shelf: bookshelf.value?.snapshot() ?? archiveBrowse.shelf }
})
const { current, showShelf, lastViewedId, selectCharacter: navigateCharacter, showBookshelf } = useCharacterArchiveNavigation(
  characters, profileAnchor, () => bookshelf.value?.focusSelected(),
)
const characterAtmosphereStyle = useCharacterAtmosphere(
  () => (showShelf.value ? '' : current.value?.id || ''),
  () => sceneStore.archiveProfiles,
)
watch([showShelf, () => current.value?.id], ([shelf, id]) => {
  if (shelf || !id) clearCharacterAtmosphere()
}, { immediate: true, flush: 'post' })
onActivated(() => {
  if (showShelf.value || !current.value?.id) clearCharacterAtmosphere()
  // A cached portrait can finish off-document, where its original event was
  // deliberately ignored. Reconcile that attempt without requesting it again.
  if (!portraitPending.value) return
  const candidate = archiveRoot.value?.querySelector<HTMLImageElement>('.portrait-image.is-candidate')
  if (!candidate?.complete) return
  const token = candidate.dataset.attemptToken || ''
  if (candidate.naturalWidth) void loadPortrait(token, candidate)
  else failPortrait(token, candidate)
})
const preferOriginal = ref(false)
const portraitPalette = computed(() => characterParticleTheme(current.value?.id || '', current.value?.source))
const characterConfig = computed(() => (current.value ? CHARACTERS[current.value.id] : undefined))
const currentName = computed(() => current.value ? localizeCharacterName(current.value.id, current.value.name) : '')
const profileL10n = computed(() => current.value ? localizeCharacterProfile(current.value.id) : undefined)
const displayIdentity = computed(() => {
  const raw = current.value?.identity
  const loc = profileL10n.value?.identity
  return {
    role: loc?.role || raw?.role || '',
    age: loc?.age || raw?.age || '',
    occupation: loc?.occupation || raw?.occupation || '',
    faction: loc?.faction || raw?.faction || '',
    school: loc?.school || raw?.school || '',
    region: loc?.region || raw?.region || '',
    race: loc?.race || raw?.race || '',
  }
})
const displayVoice = computed(() => profileL10n.value?.voice || current.value?.voice || '')
const displayVoicePrimary = computed(() => {
  if (uiLocale.value === 'zh-CN') return characterConfig.value?.officialQuoteCn || current.value?.voice || ''
  if (characterConfig.value?.officialQuote) return uiLocale.value === 'ja' ? '' : displayVoice.value
  return displayVoice.value
})
const displayVoiceTone = computed(() => {
  if (uiLocale.value === 'zh-CN') {
    return characterConfig.value?.officialQuoteCn && current.value?.voice && current.value.voice !== characterConfig.value.officialQuoteCn
      ? current.value.voice : ''
  }
  return characterConfig.value?.officialQuote && uiLocale.value === 'ja' && displayVoice.value && displayVoice.value !== characterConfig.value.officialQuote
    ? displayVoice.value : ''
})
const displayTags = computed(() => profileL10n.value?.tags?.length ? profileL10n.value.tags : (current.value?.tags ?? []))
const displayStory = computed(() => profileL10n.value?.bg_story || current.value?.bg_story || '')
const displayPersonality = computed(() => profileL10n.value?.personality?.length ? profileL10n.value.personality : (current.value?.personality ?? []))
const displayLikes = computed(() => profileL10n.value?.likes?.length ? profileL10n.value.likes : (current.value?.likes ?? []))
const dossierSpecs = computed(() => {
  const cfg = characterConfig.value
  const identity = displayIdentity.value
  const rows: Array<{ label: string; value: string }> = []
  if (cfg?.birthday) rows.push({ label: t('birthday'), value: cfg.birthday })
  if (cfg?.height) rows.push({ label: t('height'), value: cfg.height })
  if (cfg?.bloodType) rows.push({ label: t('bloodType'), value: cfg.bloodType })
  if (cfg?.threeSizes) rows.push({ label: t('measurements'), value: cfg.threeSizes })
  if (identity.school) rows.push({ label: t('school'), value: identity.school })
  if (identity.region) rows.push({ label: t('region'), value: identity.region })
  if (identity.race) rows.push({ label: t('species'), value: identity.race })
  return rows
})
function selectCharacter(id: string) {
  if (showShelf.value) {
    const card = [...(archiveRoot.value?.querySelectorAll<HTMLElement>('.bookshelf-character') || [])].find(item => item.dataset.character === id)
    const image = card?.querySelector('img')
    preferOriginal.value = Boolean(image?.complete && image.naturalWidth)
  }
  navigateCharacter(id)
}
const bgExpanded = ref(false)
useScrollReveal()

const shelfPortraits: Record<string, string> = {
  'nene-portrait.webp': neneShelfPortrait, 'natsume-portrait.webp': natsumeShelfPortrait,
}
const directoryItems = computed(() => characters.value.map(character => ({
  id: character.id,
  name: localizeCharacterName(character.id, character.name),
  source: character.source,
  aliases: [character.name, ...(character.alias ?? [])],
  image: character.type === 'popular' ? popularPortraitSrc(character.id)
    : characterArtEntry(character.id)?.thumbnailUrl
      || shelfPortraits[character.portrait?.image?.split('?')[0]?.split('/').at(-1) || '']
      || character.portrait?.image,
  fullImage: character.type === 'popular' ? popularPortraitFullSrc(character.id) : characterArtEntry(character.id)?.portraitUrl || character.portrait?.image,
})))

const portraitSources = computed(() => {
  const profile = current.value
  const main = resolveRuntimeUrl(profile?.type === 'popular' ? popularPortraitFullSrc(profile.id)
    : (characterArtEntry(profile?.id || '')?.portraitUrl || profile?.portrait?.image))
  return { id: profile?.id || '', main,
    thumb: profile?.type === 'popular' ? resolveRuntimeUrl(popularPortraitSrc(profile.id)) : '' }
})
const { view: portraitView, frames: portraitFrames, painted: paintedPortrait, pending: portraitPending,
  error: portraitError, fail: failPortrait, loaded: loadPortrait, retry: reloadPortrait } = usePortraitFallback(portraitSources)
function onPortraitError(event: Event) {
  const image = event.target as HTMLImageElement
  failPortrait(image.dataset.attemptToken || '', image)
}
function measurePortrait(event: Event) {
  const image = event.target as HTMLImageElement
  void loadPortrait(image.dataset.attemptToken || '', image)
}
function retryPortrait(event: MouseEvent) {
  const origin = event.currentTarget
  const footer = origin instanceof HTMLElement && document.activeElement === origin
    ? origin.closest('.character-particle-stage')?.querySelector<HTMLElement>('.portrait-stage-footer')
    : null
  if (footer) {
    const bounds = footer.getBoundingClientRect()
    if (bounds.top < 0 || bounds.bottom > innerHeight) footer.scrollIntoView({ block:'nearest', behavior:'instant' })
    footer.focus({ preventScroll:true })
  }
  reloadPortrait()
}
const portraitMissingText = computed(() => ({
  empty: t('noPortraitSource'),
  broken: t('portraitFilesFailed'),
  nothumb: t('portraitNoThumbnail'),
})[portraitView.value.reason])
const showPortraitLoading = ref(false)
watch(portraitPending, (pending, _, onCleanup) => {
  showPortraitLoading.value = false
  if (!pending) return
  const timer = setTimeout(() => { showPortraitLoading.value = true }, 220)
  onCleanup(() => clearTimeout(timer))
}, { immediate: true, flush: 'sync' })
const portraitFeedback = computed(() => {
  if (!paintedPortrait.value) return ''
  if (portraitPending.value) return showPortraitLoading.value ? t('holdingPortrait') : ''
  if (portraitError.value) return t('retainedPortrait')
  return paintedPortrait.value.state === 'fallback' && current.value && !isPopularPortraitPending(current.value.id)
    ? t('thumbnailHint') : ''
})

const hasIdentity = computed(() => {
  const id = current.value?.identity || {}
  return id.role || id.age || id.occupation || id.faction
})
const isPopular = computed(() => current.value?.type === 'popular')
const animeResourceWork = computed(() => franchiseLabel(current.value?.source || ''))
const animeResourceUrl = computed(() => animeResourceWork.value
  ? `https://animes.garden/resources?search=${encodeURIComponent(animeResourceWork.value)}`
  : '')
const {
  recommendArchiveCode,
  recommendThumbSrc,
  isRecommendSensitive,
  recommendationsLoading,
  recommendationsError,
  recommendationsRequested,
  requestRecommendations,
  recommendationRoot,
  retryRecommendations,
  recommendations,
  officialProfileUrl,
  recommendationReason,
  recommendationDrawUrl,
  activeStory,
  recommendationDialog,
  recommendationStoryBody,
  recommendationStoryDialog,
  openRecommendationStory,
  closeRecommendationBackdrop,
} = useCharacterRecommendations({ current, showShelf, isPopular })
function displayRecommendationTitle(scene: { id: string; title: string }): string {
  return isPopular.value ? localizeBlueprintTitle(scene.id, scene.title) : localizeSceneTitle(scene.id, scene.title)
}
function displayRecommendationStory(scene: { id: string; story?: string }): string {
  if (!scene.story) return ''
  return isPopular.value
    ? localizeBlueprintDescription(scene.id, scene.story)
    : (localizeCoreSceneDetail(scene.id)?.story || scene.story)
}
function displayRecommendationReason(sceneId: string): string {
  const raw = recommendationReason(sceneId)
  if (!raw) return ''
  return localizeCurationReason('personaCore', sceneId, localizeCurationReason('recommendation', sceneId, raw))
}

const loadError = ref('')
function retryProfiles() {
  archiveRoot.value?.focus({ preventScroll: true })
  void loadProfiles()
}

async function loadProfiles() {
  const version = sceneStore.version
  loading.value = !characters.value.length
  loadError.value = ''
  try {
    await sceneStore.loadCharacterArchive()
  } catch (e) {
    if (version !== sceneStore.version) return
    console.warn('character data load failed', e)
    loadError.value = String(e instanceof Error ? e.message : e)
  }
  if (version === sceneStore.version) loading.value = false
}

watch(() => current.value?.id, id => {
  bgExpanded.value = false
  recommendationStoryDialog.close()
  if (archiveSection.value === 'relations' && id) void ensureRelationsFor(id)
})
watch(() => sceneStore.version, () => {
  relationsByCharacter.clear()
  relationsInflight.clear()
  void loadProfiles()
})
onMounted(() => {
  void loadProfiles()
})
</script>

<style scoped src="@/assets/css/character-view.css"></style>
<style scoped src="@/assets/css/character-editorial.css"></style>
