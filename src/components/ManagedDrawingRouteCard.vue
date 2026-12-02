<template>
  <div v-if="isDismissed">
    <StudioTooltip content="重新打开推荐配方与复用">
      <button ref="reopenButton" class="btn btn-quiet btn-sm managed-route-reopen-btn" type="button" @click="restoreBanner">
        <ArchiveIcon name="info" /><span class="studio-control-label">推荐配方：{{ route.title }}</span>
      </button>
    </StudioTooltip>
  </div>
  <details v-else ref="routeCard" class="managed-route-card" :open="!isCollapsed" @toggle="onToggle">
    <StudioDisclosureSummary class="managed-route-summary">
      <span class="managed-route-heading"><span>推荐配方与复用<small v-if="route.experimental">实验路线</small></span><strong aria-live="polite">{{ route.title }}</strong></span>
    </StudioDisclosureSummary>
    <div data-disclosure-content class="managed-route-body">
      <p class="managed-route-kicker">{{ route.engine === 'sd' ? '旧作品配方' : expert ? '系统推荐路线' : '系统自动选择' }}</p>
      <p>{{ route.summary }}</p>
      <div class="managed-route-facts">
        <span>{{ promptFormatLabel(route.promptFormat) }}</span>
        <span class="managed-route-status" :data-experimental="route.experimental || undefined">{{ route.experimental ? '实验路线' : '稳定路线' }}</span>
        <span>{{ route.engine === 'sd' ? '双角色工作流' : '托管高质量工作流' }}</span>
      </div>
      <ul class="managed-route-reasons">
        <li v-for="reason in route.reasons" :key="reason">{{ reason }}</li>
      </ul>
      <div v-if="recipes.length" class="successful-recipes">
        <span>最近成功成片</span>
        <StudioTooltip v-for="recipe in recipes" :key="recipe.id" anchor :content="busy ? '生成中，完成后可复用配方' : '复用这张作品的绘制设置'">
          <button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="$emit('reuse', recipe.id)">
            <span class="studio-control-label">{{ recipe.label }}</span>
          </button>
        </StudioTooltip>
      </div>
      <div class="managed-route-actions" role="group" aria-label="推荐配方操作">
        <StudioTooltip v-if="expert && route.engine !== 'sd'" anchor :content="busy ? '生成中，完成后可采用推荐路线' : '用推荐配方更新当前绘制设置'">
          <button class="btn btn-primary btn-sm" type="button" :disabled="busy" @click="$emit('apply')">
            <ArchiveIcon name="spark" /><span class="studio-control-label">采用推荐路线</span>
          </button>
        </StudioTooltip>
        <StudioTooltip content="关闭推荐，可从此处重新打开">
          <button class="btn btn-quiet btn-icon btn-sm managed-route-dismiss" type="button" aria-label="关闭路线推荐" @click="dismissBanner">
            <ArchiveIcon name="close" />
          </button>
        </StudioTooltip>
      </div>
    </div>
  </details>
</template>

<script setup lang="ts">
import { profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { computed, nextTick, ref } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import type { ArtworkRecord } from '@/types/artwork'
import type { DrawSubject } from '@/utils/popularContent'
import {
  promptFormatLabel,
  type DrawingRouteRecommendation,
} from '@/utils/drawingRoute'

const COLLAPSED_KEY = 'aics_managed_route_collapsed_v1'
const DISMISSED_KEY = 'aics_managed_route_dismissed_v1'

const props = defineProps<{
  route: DrawingRouteRecommendation
  history: readonly ArtworkRecord[]
  subject: DrawSubject
  expert: boolean
  busy: boolean
}>()

defineEmits<{
  apply: []
  reuse: [id: string | number]
}>()

const isCollapsed = ref<boolean>(localStorage.getItem(COLLAPSED_KEY) !== 'false')
const isDismissed = ref<boolean>(localStorage.getItem(DISMISSED_KEY) === '1')
const routeCard = ref<HTMLDetailsElement | null>(null)
const reopenButton = ref<HTMLButtonElement | null>(null)

function onToggle(event: Event) {
  const collapsed = !(event.currentTarget as HTMLDetailsElement).open
  if (isCollapsed.value === collapsed) return
  isCollapsed.value = collapsed
  try {
    localStorage.setItem(COLLAPSED_KEY, isCollapsed.value ? 'true' : 'false')
  } catch {}
}

async function dismissBanner() {
  isDismissed.value = true
  try {
    localStorage.setItem(DISMISSED_KEY, '1')
  } catch {}
  await nextTick()
  reopenButton.value?.focus()
}

async function restoreBanner() {
  isDismissed.value = false
  try {
    localStorage.removeItem(DISMISSED_KEY)
  } catch {}
  await nextTick()
  routeCard.value?.querySelector('summary')?.focus()
}

const recipes = computed(() => props.history.toReversed()
  .filter(entry => {
    if (!entry.image_id) return false
    if (props.subject.kind === 'popular') {
      return entry.subject === 'popular'
        && entry.characterId === props.subject.characterId
        && entry.engine === props.route.engine
    }
    const character = props.route.engine === 'sd'
      ? 'triad'
      : props.route.generationCharacter === 'natsume' ? 'natsume' : 'nene'
    if (entry.subject === 'popular' || entry.character !== character) return false
    if (props.route.engine === 'sd') return entry.engine == null || entry.engine === 'sd'
    return entry.engine === 'anima' && (props.route.loraId ? entry.loraId === props.route.loraId : entry.noLora === true || entry.loraId === null || entry.loraId === '')
  })
  .slice(0, 3)
  .map(entry => {
    const title = entry.sceneTitle || (entry.story ? entry.story.slice(0, 12) : '自由创作')
    const engine = entry.engine === 'krea2' ? 'Krea' : entry.engine === 'anima' ? 'Anima' : 'WAI'
    return { id: entry.id, label: `${title} · ${engine}` }
  }))
</script>

<style scoped>
/* A compact disclosure within the existing parameter surface. */
.managed-route-card { min-width:0; max-width:100%; padding:var(--s-2) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:transparent; }
.managed-route-card > .managed-route-summary { min-height:var(--control-height-sm); padding:0; color:var(--text-secondary); list-style:none; cursor:pointer; }
.managed-route-summary::-webkit-details-marker { display:none; }
.managed-route-summary:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.managed-route-heading { display:grid; gap:0; min-width:0; font:500 var(--fs-label-xs)/var(--lh-label) var(--font-sans); overflow-wrap:anywhere; }
.managed-route-heading > span { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); }
.managed-route-heading small { color:var(--warning-text); font-size:var(--fs-label-xs); }
.managed-route-heading strong { color:var(--text-primary); font-size:var(--fs-label); font-weight:600; }
.managed-route-body { display:grid; gap:var(--s-3); min-width:0; padding-top:var(--s-3); color:var(--text-secondary); font:400 var(--fs-label)/var(--lh-body) var(--font-sans); overflow-wrap:anywhere; }
.managed-route-body p { margin:0; }
.managed-route-body .managed-route-kicker { font-weight:600; }
.managed-route-facts { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-1) var(--s-2); font-size:var(--fs-label-xs); }
.managed-route-facts span { max-width:100%; padding:2px var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-pill); }
.managed-route-status[data-experimental] { color:var(--warning-text); border-color:var(--warning-text); }
.managed-route-reasons { display:grid; gap:var(--s-2); margin:0; padding-inline-start:var(--s-4); }
.managed-route-actions { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); min-width:0; }
.managed-route-actions .managed-route-dismiss { margin-inline-start:auto; }
.successful-recipes { display:grid; gap:var(--s-2); min-width:0; }
.successful-recipes .studio-tooltip-anchor,.successful-recipes .btn { width:100%; min-width:0; }
.successful-recipes .btn,.managed-route-reopen-btn { justify-content:flex-start; max-width:100%; text-align:left; white-space:normal; overflow-wrap:anywhere; }
.managed-route-reopen-btn .studio-control-label { min-width:0; }
@media (hover:hover) and (pointer:fine) { .managed-route-summary:hover { color:var(--text-primary); } }
@media (forced-colors:active) { .managed-route-summary:focus-visible { outline:2px solid Highlight; outline-offset:2px; box-shadow:none; } }
</style>
