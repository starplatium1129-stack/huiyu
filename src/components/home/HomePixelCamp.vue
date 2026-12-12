<template>
  <section ref="camp" class="container home-section pixel-camp" aria-labelledby="pixel-camp-title">
    <div class="pixel-camp-head">
      <ArchiveIcon name="spark" />
      <h2 id="pixel-camp-title">创作营地</h2>
      <p>{{ daytime ? '日光羊皮纸 · 今日营业' : '篝火深夜 · 灯火未熄' }}</p>
    </div>
    <dl class="pixel-metrics">
      <div v-for="metric in metrics" :key="metric.id">
        <dt>{{ metric.label }}</dt>
        <dd>{{ stats[metric.id] ?? '—' }}</dd>
      </div>
    </dl>
    <details class="pixel-camp-badges">
      <summary>成就图鉴 <span>{{ unlockedCount }} / {{ CAMP_BADGES.length }}</span></summary>
      <ul>
        <li v-for="badge in CAMP_BADGES" :key="badge.id" :data-unlocked="campBadgeUnlocked(stats, badge)">
          <ArchiveIcon :name="badge.icon" />
          <strong>{{ badge.label }}</strong>
          <span>{{ campBadgeUnlocked(stats, badge) ? '已解锁' : `${metricLabel[badge.metric]}达到 ${badge.threshold}` }}</span>
        </li>
      </ul>
    </details>
  </section>
</template>

<script setup lang="ts">
import { computed, onActivated, onDeactivated, onScopeDispose, ref, watch } from 'vue'
import { useEventListener, useIntersectionObserver } from '@vueuse/core'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useTheme } from '@/composables/useTheme'
import { readCompanionAffectionActivity } from '@/composables/useCompanionAffection'
import { artworkRepository } from '@/storage/artworkRepository'
import { captureStudioProjectRepository } from '@/storage/studioProjectRepository'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { CAMP_BADGES, campAffectionStats, campBadgeUnlocked, campCompanion, type CampCharacter, type CampMetric, type CampStats } from '@/utils/terrariaCamp'

const emit = defineEmits<{ featured: [character: CampCharacter | null] }>()
const camp = ref<HTMLElement | null>(null)
const stats = ref<CampStats>({ artworks: null, characters: null, affection: null, clips: null })
const { displayTheme } = useTheme()
const daytime = computed(() => displayTheme.value === 'light')
const metricLabel: Record<CampMetric, string> = { artworks:'累计作品', characters:'互动角色', affection:'最高好感', clips:'完成短片' }
const metrics = Object.entries(metricLabel).map(([id, label]) => ({ id: id as CampMetric, label }))
const unlockedCount = computed(() => CAMP_BADGES.filter(badge => campBadgeUnlocked(stats.value, badge)).length)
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
  emit('featured', campCompanion(affection, counts))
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
      emit('featured', campCompanion(affection, counts))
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

useIntersectionObserver(camp, entries => {
  near = entries.some(entry => entry.isIntersecting)
  if (near && !lastRead) { lastRead = true; void refreshCamp() }
}, { rootMargin: '180px' })
function resetCamp() {
  read?.abort(); read = undefined
  stats.value = { artworks: null, characters: null, affection: null, clips: null }
  emit('featured', null)
  lastRead = near
  void refreshCamp()
}
useEventListener(window, 'huiyu:profile-sync-complete', resetCamp)
watch(runtimeResourceIdentity, resetCamp)
onActivated(() => { lastRead = near; void refreshCamp() })
onDeactivated(() => { read?.abort(); read = undefined; lastRead = false })
onScopeDispose(() => { read?.abort(); emit('featured', null) })
</script>

<style scoped>
.pixel-camp {
  border: 2px solid var(--border-strong);
  padding: var(--s-5);
  background: var(--bg-surface);
  box-shadow: var(--shadow-card);
}
.pixel-camp-head, .pixel-camp-badges summary {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  flex-wrap: wrap;
}
.pixel-camp-head p, .pixel-camp-badges summary span {
  margin: 0;
  color: var(--text-muted);
}
.pixel-metrics, .pixel-camp-badges ul {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 140px), 1fr));
  gap: var(--s-2);
  padding: 0;
}
.pixel-metrics div, .pixel-camp-badges li {
  padding: var(--s-3);
  border: 1px solid var(--border-strong);
}
.pixel-metrics dd { margin: 0; font-variant-numeric: tabular-nums; font-weight: 700; }
.pixel-camp-badges summary { min-height: 40px; cursor: pointer; }
.pixel-camp-badges li { display: grid; gap: var(--s-1); list-style: none; }
.pixel-camp-badges li[data-unlocked="true"] { border-color: var(--accent); }
</style>
