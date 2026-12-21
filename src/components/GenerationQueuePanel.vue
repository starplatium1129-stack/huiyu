<template>
  <div v-if="total" class="sd-queue advanced-decision">
    <div class="sd-queue-head">
      <!--
        2026-09-06 体验报告 F6：位置与总量分别来自 done / batchTotal——
        旧算法 total（等待+在途）随完成缩水，运行中恒显示「第 1 张」。
        运行中：第 done+1 / 共 done+total；暂停空闲：已完成 done · 等待 N。
      -->
      <span>{{ t('legacySdHeader', { headerText }) }}</span>
      <span class="row-tight">
        <button v-if="paused" class="btn btn-ghost btn-sm" type="button" @click="emit('resume')">{{ t('verifyOriginalTask') }}</button>
        <button v-else class="btn btn-ghost btn-sm" type="button" @click="emit('pause')">{{ t('pause') }}</button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="!queue.length" @click="clearWaiting">{{ t('clearWaiting') }}</button>
      </span>
    </div>
    <p v-if="pausedReason" class="sd-queue-reason">{{ pausedReason }}</p>
    <div class="sd-queue-list">
      <div v-if="activeJob" class="sd-queue-item sd-queue-item-active">
        <BorderBeam size="sm" color-variant="accent" border-radius="var(--r-md)" />
        <!-- 速度线：斜向细线持续流动，一眼看出"这条在跑" -->
        <span class="fx-speed-lines" aria-hidden="true"></span>
        <span class="sd-queue-index">{{ t('verifying') }}</span>
        <div class="sd-queue-copy">
          <div class="sd-queue-title">{{ activeJob.title }}</div>
          <div class="sd-queue-meta">{{ t('jobMeta', { size: activeJob.size, seed: seedLabel(activeJob.seed) }) }}</div>
          <!-- 进度条用 scaleX 表达（动效铁律：只动 transform，不逐帧改 width）；
               后端给不出进度时退回 indeterminate，不伪造百分比。 -->
          <div
            class="sd-queue-progress"
            role="progressbar"
            :aria-valuenow="progressKnown ? progressPercent : undefined"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-label="progressKnown ? t('progressAriaKnown') : t('progressAriaRunning')"
          >
            <i :class="{ 'is-indeterminate': !progressKnown }" :style="barStyle"></i>
          </div>
        </div>
        <strong class="sd-queue-percent">{{ progressKnown ? `${progressPercent}%` : t('inProgress') }}</strong>
      </div>
      <!-- 出完一张的瞬间演出：集中线 + 拟声词。
           纯装饰（aria-hidden），不承载信息，删掉不影响可用性。 -->
      <div v-if="justFinished" class="sd-queue-burst" aria-hidden="true">
        <span class="fx-focus-lines is-bursting"></span>
        <span class="fx-onome is-popping">ドンッ</span>
      </div>
      <div v-for="(job, index) in queue" :key="job.id" class="sd-queue-item">
        <span class="sd-queue-index">{{ waitingIndex(index) }}</span>
        <div class="sd-queue-copy">
          <div class="sd-queue-title">{{ job.title }}</div>
          <div class="sd-queue-meta">{{ t('jobMeta', { size: job.size, seed: seedLabel(job.seed) }) }}</div>
        </div>
        <button class="sd-queue-remove" type="button" :aria-label="t('removeFromQueue')" @click="emit('remove', job.id)"><ArchiveIcon name="close" /></button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import '@/assets/css/director/generation-fx.css'
import { generationQueuePanelText as t } from '@/i18n/generationQueuePanel'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import BorderBeam from '@/components/visual/BorderBeam.vue'
import { confirmAction } from '@/composables/useConfirm'
import type { SDQueueJob } from '@/composables/generation/useSDQueue'

const props = defineProps<{
  total: number
  /** 本轮已成功出完的张数（只增不减，新一轮归零）。 */
  done: number
  paused: boolean
  activeJob: Readonly<SDQueueJob> | null
  queue: ReadonlyArray<Readonly<SDQueueJob>>
  /** 当前任务进度 0–1；null = 后端给不出进度，走 indeterminate。 */
  progress?: number | null
  /** 暂停原因（队列在任务失败时自动暂停，这里说明为什么）。 */
  pausedReason?: string
}>()

const emit = defineEmits<{
  pause: []
  resume: []
  clear: []
  remove: [id: string]
}>()

async function clearWaiting() {
  const ids = props.queue.map(job => job.id)
  if (!ids.length || !await confirmAction({ title: t('confirmClearWaiting', { length: ids.length }), confirmLabel: t('clearWaiting') })) return
  if (ids.length === props.queue.length && ids.every((id, index) => props.queue[index]?.id === id)) emit('clear')
}

function seedLabel(seed: number) {
  return seed < 0 ? t('randomSeed') : seed
}

/** 本轮总量固定为 done+total（total=等待+在途），分母不再随完成漂移（F6）。 */
const batchTotal = computed(() => props.done + props.total)

/** 头部进度文案：运行中报「第几/共几」，暂停空闲时如实报「已完成·等待」。 */
const headerText = computed(() => {
  const pausedSuffix = props.paused ? t('pausedSuffix') : ''
  if (props.activeJob) {
    return t('runningSummary', {
      current: props.done + 1,
      batchTotal: batchTotal.value,
      pausedSuffix,
    })
  }
  return t('idleSummary', {
    done: props.done,
    length: props.queue.length,
    pausedSuffix,
  })
})

/** 等待列表的绝对序号：接续「已完成 + 在途」之后，不再是每行都从 1 数起。 */
function waitingIndex(index: number) {
  return props.done + (props.activeJob ? 1 : 0) + index + 1
}

/** 未传 / null 都算「后端给不出进度」，统一走 indeterminate。 */
const progressKnown = computed(() => typeof props.progress === 'number')

const progressPercent = computed(() =>
  progressKnown.value ? Math.max(0, Math.min(100, Math.round((props.progress as number) * 100))) : 0)

const barStyle = computed(() => ({ '--progress': `${progressPercent.value / 100}` }))

// 出完一张的瞬间演出。只在「有任务在跑 → 没有任务在跑」这一次跃迁时触发，
// 队列里还有后续任务时也能看到，所以每张图出完都有一次正反馈。
// 用 activeJob 而不是 total 判定：total 归零时整个面板会 v-if 掉，
// 演出就渲染不出来了（最后一张反而看不到，不合逻辑）。
const justFinished = ref(false)
let finishTimer = 0
watch(
  () => props.activeJob,
  (now, prev) => {
    if (!prev || now) return
    justFinished.value = true
    window.clearTimeout(finishTimer)
    finishTimer = window.setTimeout(() => { justFinished.value = false }, 620)
  },
)
onBeforeUnmount(() => window.clearTimeout(finishTimer))
</script>

<style>
@reference "../assets/css/tailwind.css";
  /* ============================================================
   GenerationQueuePanel 面板样式 —— 随 defineAsyncComponent 组件懒加载
   （2026-08-27 P0 审计分产：自 director/panels.css 规则级切出，
    保留选择器层叠；基础声明由 Tailwind 工具类编译。此文件按需加载）
   ============================================================ */
  .pb .sd-queue { margin:var(--s-3) 0 0; @apply tw:p-s-3; border:1px solid var(--border-soft); @apply tw:rounded-md; background:color-mix(in srgb,var(--bg-deep) 82%,transparent); @apply tw:text-left; }
  .pb .sd-queue[hidden] { @apply tw:hidden; }
  .pb .sd-queue-head { @apply tw:flex tw:items-center tw:justify-between tw:gap-s-2 tw:mb-s-2 tw:text-secondary tw:text-label-sm tw:font-bold; }
  .pb .sd-queue-list { @apply tw:grid tw:gap-s-2; }
  .pb .sd-queue-item { @apply tw:grid; grid-template-columns:auto minmax(0,1fr) auto; @apply tw:items-center tw:gap-s-2; padding:var(--s-2) var(--s-3); border:1px solid var(--border-soft); @apply tw:rounded-sm; background:var(--bg-surface); }
  .pb .sd-queue-index { @apply tw:text-accent; font:700 var(--fs-mono-sm) var(--font-mono); }
  .pb .sd-queue-copy { @apply tw:min-w-0; }
  .pb .sd-queue-title { @apply tw:overflow-hidden tw:text-ellipsis tw:whitespace-nowrap tw:text-primary tw:text-label-sm; }
  .pb .sd-queue-meta { @apply tw:text-muted tw:text-mono-sm; }
  .pb .sd-queue-remove { border:0; background:transparent; @apply tw:text-muted tw:cursor-pointer tw:text-body-lg; }
  .pb .sd-queue-remove:hover { @apply tw:text-danger-text; }

  /* ---- 日系演出层（2026-08-28 新增）----
     .sd-queue 需要定位上下文，否则 burst 的 absolute 会跑到更外层去；
     .sd-queue-item-active 还要 overflow:hidden 才能把速度线裁在圆角内。
     两个图层都是装饰（模板里已 aria-hidden），不参与无障碍树。 */
  .pb .sd-queue { @apply tw:relative; }
  .pb .sd-queue-item-active { @apply tw:relative tw:overflow-hidden; }
  .pb .sd-queue-item-active .sd-queue-index,
  .pb .sd-queue-item-active .sd-queue-copy { @apply tw:relative; z-index:var(--z-base); }
  .pb .sd-queue-burst {
    @apply tw:absolute; inset:0; z-index:var(--z-raised);
    @apply tw:grid; place-items:center;
    @apply tw:overflow-hidden tw:rounded-md tw:pointer-events-none;
  }
  .pb .sd-queue-burst .fx-focus-lines { @apply tw:absolute; inset:0; }
  .pb .sd-queue-burst .fx-onome { @apply tw:relative tw:text-title; }

  /* ---- 进度与暂停原因（2026-08-30 UX 审计 P1）----
     进度条只动 transform（scaleX），不逐帧改 width，符合动效铁律；
     未知进度走 indeterminate 的横向平移动画，同样只碰 transform。 */
  .pb .sd-queue-reason {
    margin:0 0 var(--s-2); @apply tw:text-danger-text tw:text-label-sm tw:leading-label;
  }
  .pb .sd-queue-progress {
    @apply tw:relative tw:h-[3px] tw:mt-[6px] tw:overflow-hidden tw:rounded-pill; background:color-mix(in srgb,var(--border-soft) 70%,transparent);
  }
  .pb .sd-queue-progress > i {
    @apply tw:absolute; inset:0; @apply tw:block tw:rounded-pill;
    background:var(--accent); transform-origin:left center;
    transform:scaleX(var(--progress,0));
    transition:transform var(--motion-surface) var(--ease-out);
  }
  .pb .sd-queue-progress > i.is-indeterminate {
    @apply tw:w-[40%]; transform:none; transition:none;
    animation:sd-queue-indeterminate 1.1s var(--ease-out) infinite;
  }
  .pb .sd-queue-percent { @apply tw:text-accent; font:700 var(--fs-mono-sm) var(--font-mono); }

  @keyframes sd-queue-indeterminate {
    from { transform:translateX(-100%) }
    to   { transform:translateX(250%) }
  }
</style>
