<template>
  <section ref="camp" class="container home-section pixel-camp" aria-labelledby="pixel-camp-title">
    <div class="pixel-camp-head">
      <div class="pixel-camp-title-group">
        <ArchiveIcon name="spark" />
        <h2 id="pixel-camp-title">{{ t('campTitle') }}</h2>
        <p class="pixel-camp-mood">{{ moodSummary }}</p>
      </div>
      <div class="pixel-camp-controls">
        <button
          v-if="activeTask"
          type="button"
          class="btn btn-primary btn-sm pixel-task-pill"
          @click="openTaskCenter"
        >
          <ArchiveIcon :name="activeTask.kind === 'video' ? 'clap' : 'spark'" />
          <span>{{ activeTask.kind === 'video' ? t('videoComposing') : t('studioDrawing') }}{{ activeTask.progress !== null ? ` · ${activeTask.progress}%` : '' }}</span>
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-sm pixel-sky-toggle"
          :aria-label="t('toggleSkyAria', { sky: skyOverrideLabel })"
          @click="cycleSkyMode"
        >
          <span>{{ t('skyButtonLabel', { sky: skyOverrideLabel }) }}</span>
        </button>
      </div>
    </div>

    <HomePixelCampStage
      ref="stageRef"
      :phase="skyPhase"
      :activity="campActivity"
      :active-task-label="activeTask?.title"
      :unlocks="unlocks"
      :featured="featuredCharacter"
      :artwork-count="wallWorks.length"
      :speech="renderedSpeech"
      @building="onBuildingClick"
      @character="onCharacterGreet"
    />

    <div v-if="wallWorks.length" class="pixel-camp-wall" :aria-label="t('wallAria')">
      <div class="pixel-wall-head">
        <strong>{{ t('wallTitle') }}</strong>
        <span>{{ t('wallSubtitle', { count: wallWorks.length }) }}</span>
      </div>
      <div class="pixel-wall-frames">
        <button
          v-for="item in wallWorks"
          :key="item.id"
          type="button"
          class="pixel-wall-frame"
          :aria-label="t('wallOpenArtworkAria', { title: item.sceneTitle || item.scene || t('untitled') })"
          @click="onOpenArtwork(item, $event)"
        >
          <span class="pixel-wall-thumb">
            <HomeArtworkCover :key="item.image_id" :src="coverUrl?.(item) ?? ''" />
          </span>
          <span class="pixel-wall-label">{{ item.sceneTitle || item.scene || t('untitled') }}</span>
        </button>
      </div>
    </div>

    <dl class="pixel-metrics">
      <div v-for="metric in metrics" :key="metric.id">
        <dt>{{ t(metric.labelKey) }}</dt>
        <dd>{{ stats[metric.id] ?? '—' }}</dd>
      </div>
    </dl>

    <details class="pixel-camp-badges">
      <summary>{{ t('badgesSummary') }} <span>{{ unlockedCount }} / {{ CAMP_BADGES.length }}</span></summary>
      <ul>
        <li
          v-for="badge in badgeRows"
          :key="badge.id"
          :data-unlocked="badge.progress.unlocked"
        >
          <div class="pixel-badge-top">
            <ArchiveIcon :name="badge.icon" />
            <strong>{{ badge.label }}</strong>
            <span class="pixel-badge-state">
              {{ badge.progress.unlocked ? t('badgeUnlocked') : badge.progress.current !== null ? `${badge.progress.current} / ${badge.progress.target}` : t('badgeThresholdUnlock', { threshold: badge.threshold }) }}
            </span>
          </div>
          <span class="pixel-badge-reward">{{ badge.reward }}</span>
        </li>
      </ul>
    </details>
  </section>
</template>

<script setup lang="ts">
import { homeCampText as t, type HomeCampMessageKey } from '@/i18n/homeCamp'
import { computed, onActivated, onDeactivated, onScopeDispose, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useEventListener, useIntersectionObserver } from '@vueuse/core'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import HomeArtworkCover from '@/components/home/HomeArtworkCover.vue'
import HomePixelCampStage from '@/components/home/HomePixelCampStage.vue'
import { useTheme } from '@/composables/useTheme'
import { useTaskCenter } from '@/composables/useTaskCenter'
import { playInterfaceTone } from '@/composables/useInterfaceFeedback'
import { readCompanionAffectionActivity } from '@/composables/useCompanionAffection'
import { runtimeTasks } from '@/stores/runtimeTaskState'
import { artworkRepository } from '@/storage/artworkRepository'
import { captureStudioProjectRepository } from '@/storage/studioProjectRepository'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import type { ArtworkRecord } from '@/types/artwork'
import { terrariaSkyPhase, type TerrariaSkyPhase } from '@/utils/terrariaDaylight'
import {
  CAMP_BADGES,
  campAffectionStats,
  campBadgeProgress,
  campBadgeUnlocked,
  campCompanion,
  campUnlocks,
  resolveCampActiveTask,
  type CampActivityKind,
  type CampBadge,
  type CampBuildingId,
  type CampCharacter,
  type CampMetric,
  type CampStats,
} from '@/utils/terrariaCamp'

const props = withDefaults(defineProps<{
  recentWorks?: ArtworkRecord[]
  coverUrl?: (item: ArtworkRecord) => string
}>(), {
  recentWorks: () => [],
})

const emit = defineEmits<{
  featured: [character: CampCharacter | null]
  openArtwork: [item: ArtworkRecord, event: MouseEvent]
  needCovers: []
}>()

const router = useRouter()
const camp = ref<HTMLElement | null>(null)
const stageRef = ref<InstanceType<typeof HomePixelCampStage> | null>(null)
const stats = ref<CampStats>({ artworks: null, characters: null, affection: null, clips: null })
const featuredCharacter = ref<CampCharacter | null>(null)
const { displayTheme } = useTheme()
const { tasks: localTasks, activeCount, openRuntimeTasks } = useTaskCenter()

const SKY_MODES = ['auto', 'dawn', 'day', 'dusk', 'night'] as const
type SkyMode = typeof SKY_MODES[number]
const skyMode = ref<SkyMode>('auto')
const clockMinute = ref(Date.now())
let clockTimer: ReturnType<typeof setInterval> | undefined

const skyPhase = computed<TerrariaSkyPhase>(() => {
  if (skyMode.value !== 'auto') return skyMode.value
  return terrariaSkyPhase(new Date(clockMinute.value), displayTheme.value)
})

const skyKeys: Record<TerrariaSkyPhase, { badge: HomeCampMessageKey; mood: HomeCampMessageKey }> = {
  dawn: { badge: 'skyDawnBadge', mood: 'skyDawnMood' },
  day: { badge: 'skyDayBadge', mood: 'skyDayMood' },
  dusk: { badge: 'skyDuskBadge', mood: 'skyDuskMood' },
  night: { badge: 'skyNightBadge', mood: 'skyNightMood' },
}

const skyOverrideLabel = computed(() => {
  if (skyMode.value === 'auto') return t('skyRealtime', { badge: t(skyKeys[skyPhase.value].badge) })
  return t(skyKeys[skyMode.value].badge)
})

function cycleSkyMode() {
  const index = SKY_MODES.indexOf(skyMode.value)
  skyMode.value = SKY_MODES[(index + 1) % SKY_MODES.length]!
  playInterfaceTone('tap')
}

const activeTask = computed(() => {
  const runtimeList = runtimeTasks.value
    .filter(task => !task.upstreamSettled && (task.status === 'running' || task.status === 'queued' || task.status === 'submitting'))
    .map(task => ({
      kind: task.kind,
      status: 'running',
      title: task.liveProgress?.message || (task.kind === 'video' || task.kind === 'batch' ? t('videoComposing') : t('easelDrawing')),
      progress: task.liveProgress?.value ?? null,
    }))
  const pageList = localTasks.value
    .filter(task => task.status === 'running')
    .map(task => ({
      kind: task.kind,
      status: task.status,
      title: task.title,
      progress: task.progress ?? null,
    }))
  return resolveCampActiveTask([...runtimeList, ...pageList])
})

const celebrating = ref(false)
let celebrateTimer: ReturnType<typeof setTimeout> | undefined

const campActivity = computed<CampActivityKind>(() => {
  if (activeTask.value) return activeTask.value.kind
  if (celebrating.value) return 'celebrating'
  return 'idle'
})

const unlocks = computed(() => campUnlocks(stats.value))
const wallWorks = computed(() => props.recentWorks.slice(0, 3))

const moodSummary = computed(() => {
  if (activeTask.value) {
    return activeTask.value.kind === 'video'
      ? t('moodVideoRunning', { title: activeTask.value.title })
      : t('moodDrawingRunning', { title: activeTask.value.title })
  }
  if (celebrating.value) return t('moodCelebrating')
  const sky = skyKeys[skyPhase.value]
  return `${t(sky.badge)} · ${t(sky.mood)}`
})

const metrics: ReadonlyArray<{ id: CampMetric; labelKey: HomeCampMessageKey }> = [
  { id: 'artworks', labelKey: 'metricArtworks' },
  { id: 'characters', labelKey: 'metricCharacters' },
  { id: 'affection', labelKey: 'metricAffection' },
  { id: 'clips', labelKey: 'metricClips' },
]
const badgeTextKeys: Record<CampBadge['id'], { label: HomeCampMessageKey; reward: HomeCampMessageKey }> = {
  'first-art': { label: 'badgeFirstArtLabel', reward: 'badgeFirstArtReward' },
  'art-ten': { label: 'badgeArtTenLabel', reward: 'badgeArtTenReward' },
  'meet-three': { label: 'badgeMeetThreeLabel', reward: 'badgeMeetThreeReward' },
  'affection-fifty': { label: 'badgeAffectionFiftyLabel', reward: 'badgeAffectionFiftyReward' },
  'first-clip': { label: 'badgeFirstClipLabel', reward: 'badgeFirstClipReward' },
  'five-clips': { label: 'badgeFiveClipsLabel', reward: 'badgeFiveClipsReward' },
}
const unlockedCount = computed(() => CAMP_BADGES.filter(badge => campBadgeUnlocked(stats.value, badge)).length)
const badgeRows = computed(() =>
  CAMP_BADGES.map(badge => ({
    ...badge,
    label: t(badgeTextKeys[badge.id].label),
    reward: t(badgeTextKeys[badge.id].reward),
    progress: campBadgeProgress(stats.value, badge),
  })),
)

const characterLineKeys: Record<CampCharacter, Record<CampActivityKind, readonly HomeCampMessageKey[]>> = {
  nene: {
    idle: ['lineNeneIdle1', 'lineNeneIdle2', 'lineNeneIdle3'],
    drawing: ['lineNeneDrawing1', 'lineNeneDrawing2'],
    video: ['lineNeneVideo1', 'lineNeneVideo2'],
    celebrating: ['lineNeneCelebrating1', 'lineNeneCelebrating2'],
  },
  natsume: {
    idle: ['lineNatsumeIdle1', 'lineNatsumeIdle2', 'lineNatsumeIdle3'],
    drawing: ['lineNatsumeDrawing1', 'lineNatsumeDrawing2'],
    video: ['lineNatsumeVideo1', 'lineNatsumeVideo2'],
    celebrating: ['lineNatsumeCelebrating1', 'lineNatsumeCelebrating2'],
  },
}
const skyLineKeys: Record<CampCharacter, Record<TerrariaSkyPhase, HomeCampMessageKey>> = {
  nene: { dawn: 'lineNeneDawn', day: 'lineNeneDay', dusk: 'lineNeneDusk', night: 'lineNeneNight' },
  natsume: { dawn: 'lineNatsumeDawn', day: 'lineNatsumeDay', dusk: 'lineNatsumeDusk', night: 'lineNatsumeNight' },
}

function pickCharacterLineKey(character: CampCharacter, phase: TerrariaSkyPhase, activity: CampActivityKind, tapCount: number): HomeCampMessageKey {
  const pool = activity === 'idle'
    ? [skyLineKeys[character][phase], ...characterLineKeys[character].idle]
    : characterLineKeys[character][activity]
  return pool[Math.abs(tapCount) % pool.length]!
}

const tapCounter = ref<Record<CampCharacter, number>>({ nene: 0, natsume: 0 })
const speechState = ref<{ character: CampCharacter; key: HomeCampMessageKey } | null>(null)
const renderedSpeech = computed(() => speechState.value
  ? { speaker: t(speechState.value.character === 'nene' ? 'neneFull' : 'natsumeFull'), text: t(speechState.value.key) }
  : null)
let speechTimer: ReturnType<typeof setTimeout> | undefined

function showSpeech(character: CampCharacter, key: HomeCampMessageKey) {
  speechState.value = { character, key }
  if (speechTimer) clearTimeout(speechTimer)
  speechTimer = setTimeout(() => { speechState.value = null }, 6500)
}

function onCharacterGreet(character: CampCharacter) {
  const count = tapCounter.value[character]++
  playInterfaceTone('tap')
  showSpeech(character, pickCharacterLineKey(character, skyPhase.value, campActivity.value, count))
}

function onBuildingClick(id: CampBuildingId) {
  playInterfaceTone(id === 'campfire' ? 'confirm' : 'tap')
  if (id === 'campfire') {
    const speaker = featuredCharacter.value ?? 'natsume'
    showSpeech(speaker, speaker === 'nene' ? 'campfireLineNene' : 'campfireLineNatsume')
    return
  }
  if (id === 'easel') { void router.push('/prompt-builder'); return }
  if (id === 'projector') { void router.push('/studio-projects?tool=video'); return }
  if (id === 'chest') {
    celebrating.value = false
    void router.push('/gallery')
    return
  }
  const targetChar = featuredCharacter.value ?? 'nene'
  void router.push(`/chat?character=${encodeURIComponent(targetChar)}`)
}

function onOpenArtwork(item: ArtworkRecord, event: MouseEvent) {
  playInterfaceTone('tap')
  emit('openArtwork', item, event)
}

function openTaskCenter() {
  playInterfaceTone('tap')
  openRuntimeTasks()
}

watch(activeCount, (next, prev) => {
  if (prev > 0 && next === 0) {
    const hasSucceeded = runtimeTasks.value.some(task => task.status === 'succeeded' && task.deliveryState === 'unseen')
      || localTasks.value.some(task => task.status === 'succeeded')
    if (hasSucceeded) {
      celebrating.value = true
      stageRef.value?.celebrate()
      playInterfaceTone('success')
      const speaker = featuredCharacter.value ?? 'nene'
      showSpeech(speaker, pickCharacterLineKey(speaker, skyPhase.value, 'celebrating', 0))
      if (celebrateTimer) clearTimeout(celebrateTimer)
      celebrateTimer = setTimeout(() => { celebrating.value = false }, 8500)
      void refreshCamp()
    }
  }
})

let read: AbortController | undefined
let near = false
let lastRead = false

async function refreshCamp() {
  if (!near || read) return
  read = new AbortController()
  const request = read
  const authority = runtimeResourceIdentity()
  const artwork = artworkRepository
  const current = () => !request.signal.aborted && authority === runtimeResourceIdentity() && artwork === artworkRepository
  const counts = Object.create(null) as Record<string, number>
  let affection: ReturnType<typeof readCompanionAffectionActivity> = {}
  try {
    affection = readCompanionAffectionActivity()
    Object.assign(stats.value, campAffectionStats(affection))
  } catch { /* Keep unavailable metadata separate from real zero values. */ }
  const picked = campCompanion(affection, counts)
  featuredCharacter.value = picked
  emit('featured', picked)
  const loadArt = async () => {
    let total: number
    const readCounts = artwork.readGalleryCounts ?? artwork.readGalleryCatalog
    if (readCounts) {
      const catalog = await readCounts(request.signal)
      total = catalog.total
      for (const row of catalog.characters) counts[row.id] = row.count
    } else {
      const rows = await artwork.readPreferenceHistory()
      total = rows.length
      for (const row of rows) {
        const character = (row as { character?: unknown } | null)?.character
        if (typeof character === 'string' && character) counts[character] = (counts[character] || 0) + 1
      }
    }
    if (current()) {
      stats.value.artworks = total
      const nextFeatured = campCompanion(affection, counts)
      featuredCharacter.value = nextFeatured
      emit('featured', nextFeatured)
    }
  }
  const loadClips = async () => {
    const studio = captureStudioProjectRepository()
    const projects = await studio.listProjects()
    const versions = new Set<string>()
    let index = 0
    // A large project library must not spray all reads at the local workspace.
    const scan = async () => {
      while (current() && index < projects.length) {
        const snapshot = await studio.getProject(projects[index++]!.id)
        const clips = new Set(snapshot.assets.filter(asset => asset.kind === 'clip').map(asset => asset.id))
        const confirmed = new Set(snapshot.versions.filter(version => clips.has(version.assetId)).map(version => version.id))
        for (const shot of snapshot.shots) {
          const id = shot.currentClipVersionId
          if (id && confirmed.has(id)) versions.add(id)
        }
      }
    }
    await Promise.all([scan(), scan()])
    if (current()) stats.value.clips = versions.size
  }
  await Promise.allSettled([loadArt(), loadClips()])
  if (read === request) read = undefined
}

function startClock() {
  if (clockTimer) return
  clockMinute.value = Date.now()
  clockTimer = setInterval(() => { clockMinute.value = Date.now() }, 60_000)
}
function stopClock() {
  if (clockTimer) { clearInterval(clockTimer); clockTimer = undefined }
}

useIntersectionObserver(camp, entries => {
  near = entries.some(entry => entry.isIntersecting)
  if (near) {
    startClock()
    if (props.recentWorks.length) emit('needCovers')
  } else {
    stopClock()
  }
  if (near && !lastRead) { lastRead = true; void refreshCamp() }
}, { rootMargin: '180px' })

watch(() => props.recentWorks.length, count => {
  if (near && count > 0) emit('needCovers')
})

function resetCamp() {
  read?.abort(); read = undefined
  stats.value = { artworks: null, characters: null, affection: null, clips: null }
  featuredCharacter.value = null
  emit('featured', null)
  lastRead = near
  void refreshCamp()
}
useEventListener(window, 'huiyu:profile-sync-complete', resetCamp)
watch(runtimeResourceIdentity, resetCamp)
onActivated(() => { lastRead = near; if (near) startClock(); void refreshCamp() })
onDeactivated(() => { read?.abort(); read = undefined; lastRead = false; stopClock() })
onScopeDispose(() => {
  read?.abort()
  stopClock()
  if (speechTimer) clearTimeout(speechTimer)
  if (celebrateTimer) clearTimeout(celebrateTimer)
  emit('featured', null)
})
</script>

<style scoped>
.pixel-camp {
  display: grid;
  gap: var(--s-4);
  border: 3px solid var(--terraria-soil, var(--border-strong));
  padding: var(--s-5);
  background: var(--bg-surface);
  box-shadow: var(--shadow-card);
}

.pixel-camp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
  flex-wrap: wrap;
}

.pixel-camp-title-group {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  flex-wrap: wrap;
}

.pixel-camp-title-group h2 {
  margin: 0;
  font-size: var(--fs-title-sm);
}

.pixel-camp-mood,
.pixel-camp-badges summary span {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-sm);
}

.pixel-camp-controls {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  flex-wrap: wrap;
}

.pixel-task-pill,
.pixel-sky-toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--s-2);
  min-height: var(--control-height-sm);
}

.pixel-camp-wall {
  display: grid;
  gap: var(--s-2);
  padding: var(--s-3);
  border: 2px solid var(--terraria-soil, var(--border-strong));
  background: var(--bg-elevated);
}

.pixel-wall-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--s-2);
  flex-wrap: wrap;
}

.pixel-wall-head strong {
  font-size: var(--fs-label);
  color: var(--text-primary);
}

.pixel-wall-head span {
  font-size: var(--fs-mono-xs);
  color: var(--text-muted);
}

.pixel-wall-frames {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 160px), 1fr));
  gap: var(--s-3);
}

.pixel-wall-frame {
  display: grid;
  gap: var(--s-2);
  padding: var(--s-2);
  border: 2px solid var(--terraria-outline, var(--border-strong));
  background: var(--bg-surface);
  color: var(--text-primary);
  text-align: start;
  cursor: pointer;
  transition: border-color var(--motion-hover) var(--ease-out), transform var(--motion-press) var(--ease-out);
}

.pixel-wall-frame:hover {
  border-color: var(--accent);
  transform: translateY(-2px);
}

.pixel-wall-frame:focus-visible {
  outline: none;
  box-shadow: var(--focus-shadow);
}

.pixel-wall-thumb {
  display: block;
  width: 100%;
  aspect-ratio: 16 / 10;
  overflow: hidden;
  border: 1px solid var(--border-strong);
  background: var(--bg-deep);
}

.pixel-wall-thumb :deep(img) {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.pixel-wall-label {
  font-size: var(--fs-label-sm);
  line-height: var(--lh-label);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pixel-metrics,
.pixel-camp-badges ul {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr));
  gap: var(--s-2);
  margin: 0;
  padding: 0;
}

.pixel-metrics div,
.pixel-camp-badges li {
  padding: var(--s-3);
  border: 2px solid var(--border-strong);
  background: var(--bg-elevated);
}

.pixel-metrics dt {
  color: var(--text-secondary);
  font-size: var(--fs-label-sm);
}

.pixel-metrics dd {
  margin: var(--s-1) 0 0;
  font-size: var(--fs-title-sm);
  font-variant-numeric: tabular-nums;
  font-weight: 700;
}

.pixel-camp-badges summary {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  flex-wrap: wrap;
  min-height: var(--control-height);
  cursor: pointer;
  font-weight: 600;
}

.pixel-camp-badges ul {
  margin-top: var(--s-2);
}

.pixel-camp-badges li {
  display: grid;
  gap: var(--s-1);
  list-style: none;
}

.pixel-camp-badges li[data-unlocked="true"] {
  border-color: var(--accent);
}

.pixel-badge-top {
  display: flex;
  align-items: center;
  gap: var(--s-2);
}

.pixel-badge-state {
  margin-inline-start: auto;
  color: var(--text-secondary);
  font-size: var(--fs-mono-xs);
  font-variant-numeric: tabular-nums;
}

.pixel-camp-badges li[data-unlocked="true"] .pixel-badge-state {
  color: var(--accent);
  font-weight: 700;
}

.pixel-badge-reward {
  color: var(--text-muted);
  font-size: var(--fs-mono-xs);
  line-height: var(--lh-label);
}
</style>
