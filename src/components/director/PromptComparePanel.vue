<template>
  <div class="pb-compare-overlay" @click.self="$emit('close')">
    <div ref="dialog" class="pb-compare" role="dialog" aria-modal="true" aria-label="画面对比">
      <header class="pb-compare-head">
        <div class="pb-compare-heading">
          <h3>画面对比</h3>
          <span v-if="diffSummary" class="pb-compare-summary">{{ diffSummary }}</span>
        </div>
        <div class="pb-compare-toolbar">
          <div class="pb-compare-modes" role="group" aria-label="对比视图模式">
            <button
              class="pb-compare-mode-btn"
              type="button"
              :aria-pressed="viewMode === 'side'"
              @click="viewMode = 'side'"
            >
              并排对比
            </button>
            <button
              class="pb-compare-mode-btn"
              type="button"
              :aria-pressed="viewMode === 'slider'"
              @click="viewMode = 'slider'"
            >
              滑动对比
            </button>
          </div>
          <button
            ref="closeButton"
            class="btn btn-ghost btn-sm btn-compare-close"
            type="button"
            aria-label="关闭画面对比"
            @click="$emit('close')"
          >
            <ArchiveIcon name="close" />
            <span>关闭</span>
          </button>
        </div>
      </header>

      <!-- 模式一：并排对比（画框紧贴图像边界，零黑边/黑圈） -->
      <div
        v-if="viewMode === 'side'"
        class="pb-compare-grid"
        role="region"
        aria-label="并排对比画面与操作"
        tabindex="0"
      >
        <figure
          v-for="item in entries"
          :key="item.side"
          class="pb-compare-card"
          :class="{ 'is-current': item.side === 'current', 'is-archived': item.snap.archived }"
        >
          <div
            class="pb-compare-stage"
            tabindex="-1"
            role="group"
            :aria-label="item.side === 'previous' ? '上一张画面' : '当前画面'"
            :aria-busy="!!item.preview.src.value && !item.preview.loaded.value && !item.preview.failed.value"
          >
            <div
              class="pb-compare-frame"
              :class="{ 'is-placeholder': !item.preview.loaded.value }"
              :style="!item.preview.loaded.value ? { '--snapshot-ratio': snapshotRatioStyle(item.snap.size).ratio, '--snapshot-ratio-num': String(snapshotRatioStyle(item.snap.size).numeric) } : undefined"
            >
              <img
                v-if="item.preview.src.value && !item.preview.failed.value"
                v-bind="item.preview.image.value"
                class="pb-compare-img"
                :alt="item.side === 'previous' ? '上一张生成结果' : '当前生成结果'"
                decoding="async"
                :class="{ 'is-ready': item.preview.loaded.value }"
                @load="onImageLoad(item.side, $event)"
              />
              <div v-if="!item.preview.loaded.value" class="pb-compare-feedback" role="status">
                <ArchiveIcon :name="item.preview.failed.value ? 'warning' : 'image'" />
                <span>{{ item.preview.failed.value ? '加载失败' : item.preview.src.value ? '加载中…' : '无画面' }}</span>
                <button
                  v-if="item.preview.failed.value"
                  class="btn btn-ghost btn-sm"
                  type="button"
                  @click="retryImage(item.index, $event)"
                >
                  重新读取
                </button>
              </div>
              <span class="pb-compare-tag" :class="{ current: item.side === 'current' }">
                {{ item.label }}
              </span>
              <span v-if="item.snap.archived" class="pb-compare-corner-saved" role="status">
                <ArchiveIcon name="success" />
                <span>已入册</span>
              </span>
            </div>
          </div>

          <figcaption class="pb-compare-footer">
            <div class="pb-compare-facts" aria-label="生成参数">
              <span
                v-for="fact in item.facts"
                :key="fact.key"
                class="pb-compare-chip"
                :class="{ 'is-diff': fact.diff }"
              >
                {{ fact.text }}
              </span>
              <span class="pb-compare-time">{{ item.snap.at }}</span>
            </div>

            <div class="pb-compare-actions" role="group" :aria-label="`${item.label}操作`">
              <div class="pb-compare-actions-primary">
                <span v-if="item.snap.archived" class="pb-compare-saved-state" role="status">
                  <ArchiveIcon name="success" />
                  <span>已存入作品册</span>
                </span>
                <button
                  v-else
                  class="btn btn-primary btn-sm pb-compare-save-btn"
                  type="button"
                  :disabled="isSaving(item.side) || !canArchive(item.snap)"
                  :aria-busy="isSaving(item.side)"
                  @click="$emit('save', item.side)"
                >
                  <ArchiveIcon :name="isSaving(item.side) ? 'refresh' : 'gallery'" />
                  <span>{{ isSaving(item.side) ? '入册中…' : '存入作品' }}</span>
                </button>
              </div>

              <div class="pb-compare-actions-secondary">
                <button
                  v-if="item.snap.seed !== null"
                  class="btn btn-ghost btn-sm pb-compare-util-btn"
                  type="button"
                  :aria-label="`锁定${item.label}种子 ${item.snap.seed}`"
                  @click="onApplySeed(item.snap.seed, item.side)"
                >
                  <ArchiveIcon :name="lockedSeedSide === item.side ? 'success' : 'lock'" />
                  <span>{{ lockedSeedSide === item.side ? '已锁种子' : '锁定种子' }}</span>
                </button>
                <button
                  class="btn btn-ghost btn-sm pb-compare-util-btn"
                  type="button"
                  :disabled="downloading[item.side]"
                  :aria-label="`下载${item.label}原图`"
                  @click="onDownload(item.snap, item.side)"
                >
                  <ArchiveIcon :name="downloadedSide === item.side ? 'success' : 'download'" />
                  <span>{{ downloadedSide === item.side ? '已导出' : '下载' }}</span>
                </button>
              </div>
            </div>
          </figcaption>
        </figure>
      </div>

      <!-- 模式二：滑动对比（拖动分割线逐像素比对，底部双侧均可一键入册） -->
      <div v-else class="pb-compare-slider-view">
        <div class="pb-compare-slider-stage">
          <div
            class="pb-compare-slider-frame"
            :style="{
              '--slider-ratio': sliderRatioStyle.ratio,
              '--slider-ratio-num': String(sliderRatioStyle.numeric),
            }"
          >
            <ImageCompareSlider
              :before-src="previous.url"
              :after-src="current.url"
              before-label="上一张"
              after-label="当前"
            />
          </div>
        </div>

        <div class="pb-compare-slider-dock">
          <div
            v-for="item in entries"
            :key="item.side"
            class="pb-compare-dock-item"
            :class="{ 'is-current': item.side === 'current' }"
          >
            <div class="pb-compare-dock-meta">
              <span class="pb-compare-dock-badge" :class="{ current: item.side === 'current' }">
                {{ item.label }}
              </span>
              <span class="pb-compare-dock-seed" :class="{ 'is-diff': diffs.seed }">
                Seed {{ item.snap.seed ?? '随机' }}
              </span>
              <span class="pb-compare-dock-dim">{{ item.snap.size }}</span>
              <span class="pb-compare-time">{{ item.snap.at }}</span>
            </div>
            <div class="pb-compare-dock-actions">
              <span v-if="item.snap.archived" class="pb-compare-saved-state" role="status">
                <ArchiveIcon name="success" />
                <span>已入册</span>
              </span>
              <button
                v-else
                class="btn btn-primary btn-sm pb-compare-save-btn"
                type="button"
                :disabled="isSaving(item.side) || !canArchive(item.snap)"
                :aria-busy="isSaving(item.side)"
                @click="$emit('save', item.side)"
              >
                <ArchiveIcon :name="isSaving(item.side) ? 'refresh' : 'gallery'" />
                <span>{{ isSaving(item.side) ? '入册中…' : '存入作品' }}</span>
              </button>
              <button
                v-if="item.snap.seed !== null"
                class="btn btn-ghost btn-sm pb-compare-util-btn"
                type="button"
                @click="onApplySeed(item.snap.seed, item.side)"
              >
                <ArchiveIcon :name="lockedSeedSide === item.side ? 'success' : 'lock'" />
                <span>{{ lockedSeedSide === item.side ? '已锁种子' : '锁定种子' }}</span>
              </button>
              <button
                class="btn btn-ghost btn-sm pb-compare-util-btn"
                type="button"
                :disabled="downloading[item.side]"
                @click="onDownload(item.snap, item.side)"
              >
                <ArchiveIcon :name="downloadedSide === item.side ? 'success' : 'download'" />
                <span>{{ downloadedSide === item.side ? '已导出' : '下载' }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ImageCompareSlider from '@/components/visual/ImageCompareSlider.vue'
import { useFocusTrap } from '@/composables/useFocusTrap'
import { useRuntimeImage } from '@/composables/useRuntimeImage'
import { runtimeFetch } from '@/platform/runtimeUrl'
import { downloadDrawingPng } from '@/utils/drawingImage'
import { readKreaStyles, describeKreaStyles } from '@/utils/kreaStyleSelection'
import type { CompareSide, ResultSnapshot } from '@/composables/prompt/usePromptResultActions'

const props = defineProps<{
  open: boolean
  previous: ResultSnapshot
  current: ResultSnapshot
  saving?: Record<CompareSide, boolean>
}>()

const emit = defineEmits<{
  close: []
  save: [side: CompareSide]
  applySeed: [seed: number, side: CompareSide]
}>()

const dialog = ref<HTMLElement | null>(null)
const closeButton = ref<HTMLButtonElement | null>(null)
const viewMode = ref<'side' | 'slider'>('side')

const previews = [
  useRuntimeImage(() => props.previous.url),
  useRuntimeImage(() => props.current.url),
]

const naturalSizes = reactive<Record<CompareSide, { w: number; h: number } | null>>({
  previous: null,
  current: null,
})

const downloading = reactive<Record<CompareSide, boolean>>({
  previous: false,
  current: false,
})
const lockedSeedSide = ref<CompareSide | null>(null)
const downloadedSide = ref<CompareSide | null>(null)
let seedTimer: ReturnType<typeof setTimeout> | undefined
let downloadTimer: ReturnType<typeof setTimeout> | undefined

onBeforeUnmount(() => {
  clearTimeout(seedTimer)
  clearTimeout(downloadTimer)
})

function parseDimensions(size: string): { w: number; h: number } | null {
  const match = /^(\d+)\s*[x×]\s*(\d+)$/.exec(size)
  if (!match) return null
  const w = Number(match[1])
  const h = Number(match[2])
  return w > 0 && h > 0 ? { w, h } : null
}

function snapshotRatioStyle(size: string) {
  const dim = parseDimensions(size) ?? { w: 3, h: 4 }
  return { ratio: `${dim.w} / ${dim.h}`, numeric: dim.w / dim.h }
}

function onImageLoad(side: CompareSide, event: Event) {
  const img = event.target
  if (img instanceof HTMLImageElement && img.naturalWidth > 0 && img.naturalHeight > 0) {
    naturalSizes[side] = { w: img.naturalWidth, h: img.naturalHeight }
  }
}

const sliderRatioStyle = computed(() => {
  const dim = naturalSizes.current
    ?? naturalSizes.previous
    ?? parseDimensions(props.current.size)
    ?? parseDimensions(props.previous.size)
    ?? { w: 3, h: 4 }
  return {
    ratio: `${dim.w} / ${dim.h}`,
    numeric: dim.w / dim.h,
  }
})

function styleDescription(snap: ResultSnapshot) {
  return snap.styleLoraId || snap.styleLoras?.length ? describeKreaStyles(readKreaStyles(snap)) : ''
}

const diffs = computed(() => {
  const a = props.previous
  const b = props.current
  return {
    seed: a.seed !== b.seed,
    size: a.size !== b.size,
    sampler: a.sampler !== b.sampler,
    cfg: a.cfg !== b.cfg,
    steps: a.steps !== b.steps,
    hires: a.hires !== b.hires,
    style: styleDescription(a) !== styleDescription(b),
  }
})

const diffSummary = computed(() => {
  const changed: string[] = []
  if (diffs.value.seed) changed.push('Seed')
  if (diffs.value.size) changed.push('尺寸')
  if (diffs.value.sampler) changed.push('采样器')
  if (diffs.value.cfg) changed.push('CFG')
  if (diffs.value.steps) changed.push('步数')
  if (diffs.value.hires) changed.push('高清')
  if (diffs.value.style) changed.push('风格 LoRA')
  if (!changed.length) return `参数一致 · ${props.current.size}`
  if (changed.length === 1 && changed[0] === 'Seed') return `仅 Seed 不同 · ${props.current.size}`
  return `${changed.slice(0, 3).join(' · ')}${changed.length > 3 ? ` 等 ${changed.length} 项` : ''}变化`
})

function buildFacts(snap: ResultSnapshot) {
  const list: Array<{ key: string; text: string; diff: boolean }> = [
    { key: 'seed', text: `Seed ${snap.seed ?? '随机'}`, diff: diffs.value.seed },
    { key: 'size', text: snap.size, diff: diffs.value.size },
    { key: 'sampler', text: snap.sampler, diff: diffs.value.sampler },
    { key: 'cfg', text: `CFG ${snap.cfg}`, diff: diffs.value.cfg },
    { key: 'steps', text: `${snap.steps} 步`, diff: diffs.value.steps },
  ]
  if (diffs.value.hires || (snap.hires && snap.hires !== '关' && snap.hires !== '—')) {
    list.push({ key: 'hires', text: `Hires ${snap.hires}`, diff: diffs.value.hires })
  }
  const styleText = styleDescription(snap)
  if (styleText) {
    list.push({ key: 'style', text: `风格 · ${styleText}`, diff: diffs.value.style })
  }
  return list
}

const entries = computed(() => [
  {
    index: 0,
    side: 'previous' as const,
    label: '上一张',
    snap: props.previous,
    preview: previews[0]!,
    facts: buildFacts(props.previous),
  },
  {
    index: 1,
    side: 'current' as const,
    label: '当前',
    snap: props.current,
    preview: previews[1]!,
    facts: buildFacts(props.current),
  },
])

function isSaving(side: CompareSide) {
  return Boolean(props.saving?.[side])
}

function canArchive(snap: ResultSnapshot) {
  return Boolean(snap.archive || snap.url)
}

function retryImage(index: number, event: MouseEvent) {
  if (document.activeElement === event.currentTarget && event.currentTarget instanceof HTMLElement) {
    event.currentTarget.closest<HTMLElement>('.pb-compare-stage')?.focus({ preventScroll: true })
  }
  previews[index]?.retry()
}

function onApplySeed(seed: number, side: CompareSide) {
  emit('applySeed', seed, side)
  lockedSeedSide.value = side
  clearTimeout(seedTimer)
  seedTimer = setTimeout(() => {
    if (lockedSeedSide.value === side) lockedSeedSide.value = null
  }, 1800)
}

async function onDownload(snap: ResultSnapshot, side: CompareSide) {
  if (downloading[side] || !snap.url) return
  downloading[side] = true
  try {
    const response = await runtimeFetch(snap.url, { cache: 'no-store' })
    if (!response.ok) return
    const blob = await response.blob()
    if (!blob.size) return
    const tag = side === 'previous' ? '上一张' : '当前'
    const suffix = snap.seed !== null ? String(snap.seed) : 'snapshot'
    const saved = await downloadDrawingPng(blob, `绘遇-对比-${tag}-${suffix}.png`)
    if (saved) {
      downloadedSide.value = side
      clearTimeout(downloadTimer)
      downloadTimer = setTimeout(() => {
        if (downloadedSide.value === side) downloadedSide.value = null
      }, 1800)
    }
  } catch (error) {
    console.warn('[compare-download]', error)
  } finally {
    downloading[side] = false
  }
}

useFocusTrap(dialog, () => props.open, {
  onEscape: () => emit('close'),
  initialFocus: closeButton,
})
</script>

<style>
@reference "../../assets/css/tailwind.css";

.pb-compare-overlay {
  @apply tw:fixed;
  inset: var(--desktop-chrome-height, 0px) 0 0;
  z-index: var(--z-overlay);
  @apply tw:grid;
  place-items: center;
  padding: var(--s-4);
  background: color-mix(in srgb, var(--art-backdrop) 74%, transparent);
  -webkit-backdrop-filter: var(--glass-disabled, blur(14px));
  backdrop-filter: var(--glass-disabled, blur(14px));
}

.pb-compare {
  box-sizing: border-box;
  width: min(1380px, calc(100vw - 2 * var(--s-4)));
  height: min(92dvh, calc(100dvh - var(--desktop-chrome-height, 0px) - 2 * var(--s-4)));
  @apply tw:flex tw:flex-col tw:min-h-0 tw:overflow-hidden;
  padding: var(--s-4) var(--s-5) var(--s-4);
  border: 1px solid var(--glass-edge);
  @apply tw:rounded-stage;
  background: var(--bg-surface);
  @apply tw:text-primary;
  box-shadow: var(--shadow-glass-elevated);
  transform-origin: center;
}

.pb-compare-head {
  flex: 0 0 auto;
  @apply tw:flex tw:flex-wrap tw:items-center tw:justify-between tw:gap-s-3;
  padding-bottom: var(--s-3);
  margin-bottom: var(--s-3);
  border-bottom: 1px solid var(--border-soft);
}

.pb-compare-heading {
  @apply tw:flex tw:flex-wrap tw:items-center tw:gap-s-3;
  min-width: 0;
}

.pb-compare-head h3 {
  margin: 0;
  @apply tw:text-title-sm;
  letter-spacing: -0.01em;
}

.pb-compare-summary {
  padding: 2px var(--s-3);
  border: 1px solid var(--border-soft);
  @apply tw:rounded-pill tw:text-secondary;
  background: var(--bg-elevated);
  font: 600 var(--fs-mono-xs) var(--font-mono);
}

.pb-compare-toolbar {
  @apply tw:flex tw:items-center tw:gap-s-3;
  flex-shrink: 0;
}

.pb-compare-modes {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-deep);
}

.pb-compare-mode-btn {
  appearance: none;
  border: 1px solid transparent;
  border-radius: var(--r-pill);
  background: transparent;
  color: var(--text-secondary);
  padding: 4px var(--s-3);
  font: 600 var(--fs-label-sm)/1.2 var(--font-sans);
  cursor: pointer;
  transition: color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out), border-color var(--motion-hover) var(--ease-out);
}

.pb-compare-mode-btn:hover {
  color: var(--text-primary);
}

.pb-compare-mode-btn[aria-pressed='true'] {
  background: var(--bg-elevated);
  border-color: var(--border-strong);
  color: var(--text-primary);
  box-shadow: var(--shadow-sm);
}

.pb-compare-mode-btn:focus-visible {
  outline: none;
  box-shadow: var(--focus-shadow);
}

.pb-compare-head .btn-compare-close {
  @apply tw:inline-flex tw:shrink-0 tw:items-center tw:gap-[4px] tw:rounded-md;
}

/* ── 并排模式 ─────────────────────────────────────────────────────────────── */
.pb-compare-grid {
  flex: 1 1 auto;
  min-height: 0;
  @apply tw:grid tw:gap-s-4;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: stretch;
}

.pb-compare-grid:focus-visible {
  outline: none;
  border-radius: var(--r-lg);
  box-shadow: var(--focus-shadow);
}

.pb-compare-card {
  margin: 0;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-xl);
  background: color-mix(in srgb, var(--bg-elevated) 72%, var(--bg-surface));
  overflow: hidden;
  transition: border-color var(--motion-hover) var(--ease-out);
}

.pb-compare-card.is-current {
  border-color: color-mix(in srgb, var(--accent) 34%, var(--border-soft));
}

.pb-compare-card.is-archived {
  border-color: color-mix(in srgb, var(--success) 38%, var(--border-soft));
}

/* 舞台容器使用 container-type: size，让内部画框严格紧贴图像自然比例，彻底消除黑边/黑圈 */
.pb-compare-stage {
  flex: 1 1 auto;
  min-height: 0;
  position: relative;
  container-type: size;
  display: grid;
  place-items: center;
  margin: var(--s-3) var(--s-3) var(--s-2);
}

.pb-compare-stage:focus-visible {
  outline: none;
  border-radius: var(--r-lg);
  box-shadow: var(--focus-shadow);
}

.pb-compare-frame {
  position: relative;
  display: inline-grid;
  place-items: center;
  max-width: 100cqw;
  max-height: 100cqh;
  border-radius: var(--r-lg);
  overflow: hidden;
  box-shadow: var(--shadow-md);
  line-height: 0;
}

.pb-compare-frame::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  border: 1px solid color-mix(in srgb, var(--on-art-line) 55%, transparent);
  pointer-events: none;
}

.pb-compare-frame.is-placeholder {
  aspect-ratio: var(--snapshot-ratio, 3 / 4);
  width: min(100cqw, calc(100cqh * var(--snapshot-ratio-num, 0.75)));
  max-height: 100cqh;
  background: var(--bg-deep);
}

.pb-compare-img {
  grid-area: 1 / 1;
  display: block;
  width: auto;
  height: auto;
  max-width: 100cqw;
  max-height: 100cqh;
  opacity: 0;
  transition: opacity var(--motion-surface) var(--ease-out);
}

.pb-compare-img.is-ready {
  opacity: 1;
}

.pb-compare-feedback {
  grid-area: 1 / 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--s-3);
  max-width: 100%;
  padding: var(--s-4);
  color: var(--text-secondary);
  font-size: var(--fs-label);
  line-height: var(--lh-body);
  text-align: center;
}

.pb-compare-feedback > .archive-icon {
  width: 28px;
  height: 28px;
  color: var(--accent);
}

.pb-compare-tag {
  position: absolute;
  top: var(--s-3);
  left: var(--s-3);
  z-index: 2;
  display: inline-flex;
  align-items: center;
  padding: 3px var(--s-3);
  border-radius: var(--r-pill);
  border: 1px solid color-mix(in srgb, var(--on-art-line) 70%, transparent);
  background: color-mix(in srgb, var(--art-scrim) 84%, transparent);
  color: var(--on-art-primary);
  font: 700 var(--fs-mono-xs)/1.3 var(--font-mono);
  -webkit-backdrop-filter: var(--glass-disabled, blur(8px));
  backdrop-filter: var(--glass-disabled, blur(8px));
  pointer-events: none;
}

.pb-compare-tag.current {
  border-color: color-mix(in srgb, var(--accent) 80%, transparent);
  background: var(--accent);
  color: var(--text-inverse);
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
}

.pb-compare-corner-saved {
  position: absolute;
  top: var(--s-3);
  right: var(--s-3);
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px var(--s-3);
  border-radius: var(--r-pill);
  border: 1px solid color-mix(in srgb, var(--success) 55%, var(--border-soft));
  background: var(--bg-surface);
  color: var(--success-text);
  font: 600 var(--fs-mono-xs)/1.3 var(--font-sans);
  box-shadow: var(--shadow-sm);
  pointer-events: none;
}

.pb-compare-corner-saved > .archive-icon {
  width: 13px;
  height: 13px;
}

/* ── 卡片底部参数与操作栏 ─────────────────────────────────────────────────── */
.pb-compare-footer {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  padding: var(--s-2) var(--s-3) var(--s-3);
  border-top: 1px solid color-mix(in srgb, var(--border-soft) 70%, transparent);
  background: color-mix(in srgb, var(--bg-surface) 78%, var(--bg-elevated));
}

.pb-compare-facts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.pb-compare-chip {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  padding: 2px var(--s-2);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font: 600 var(--fs-mono-xs)/1.4 var(--font-mono);
}

.pb-compare-chip.is-diff {
  border-color: color-mix(in srgb, var(--accent) 52%, var(--border-soft));
  background: var(--accent-soft);
  color: var(--text-primary);
}

.pb-compare-time {
  margin-left: auto;
  color: var(--text-muted);
  font: 600 var(--fs-mono-xs)/1.4 var(--font-mono);
  white-space: nowrap;
}

.pb-compare-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  padding-top: 2px;
}

.pb-compare-actions-primary,
.pb-compare-actions-secondary {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.pb-compare-save-btn {
  min-inline-size: 7.4em;
  justify-content: center;
}

.pb-compare-util-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.pb-compare-saved-state {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: var(--control-height-sm);
  padding: 0 var(--s-3);
  border: 1px solid color-mix(in srgb, var(--success) 46%, var(--border-soft));
  border-radius: var(--r-md);
  background: color-mix(in srgb, var(--success) 10%, var(--bg-elevated));
  color: var(--success-text);
  font: 600 var(--fs-label-sm)/1 var(--font-sans);
  white-space: nowrap;
}

.pb-compare-saved-state > .archive-icon {
  width: 14px;
  height: 14px;
  flex: none;
}

/* ── 滑动对比模式 ─────────────────────────────────────────────────────────── */
.pb-compare-slider-view {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
}

.pb-compare-slider-stage {
  flex: 1 1 auto;
  min-height: 0;
  position: relative;
  container-type: size;
  display: grid;
  place-items: center;
}

.pb-compare-slider-frame {
  position: relative;
  aspect-ratio: var(--slider-ratio, 3 / 4);
  width: min(100cqw, calc(100cqh * var(--slider-ratio-num, 0.75)));
  max-width: 100cqw;
  max-height: 100cqh;
  border-radius: var(--r-lg);
  overflow: hidden;
  box-shadow: var(--shadow-md);
  border: 1px solid color-mix(in srgb, var(--on-art-line) 45%, transparent);
}

.pb-compare-slider-frame .image-compare-slider {
  border-radius: 0;
  background: transparent;
}

.pb-compare-slider-dock {
  flex: 0 0 auto;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--s-3);
}

.pb-compare-dock-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  padding: var(--s-2) var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-lg);
  background: var(--bg-elevated);
}

.pb-compare-dock-item.is-current {
  border-color: color-mix(in srgb, var(--accent) 34%, var(--border-soft));
}

.pb-compare-dock-meta {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--s-2);
  min-width: 0;
}

.pb-compare-dock-badge {
  padding: 2px var(--s-2);
  border-radius: var(--r-pill);
  background: var(--bg-deep);
  color: var(--text-secondary);
  font: 700 var(--fs-mono-xs) var(--font-mono);
}

.pb-compare-dock-badge.current {
  background: var(--accent);
  color: var(--text-inverse);
}

.pb-compare-dock-seed {
  color: var(--text-primary);
  font: 600 var(--fs-mono-xs) var(--font-mono);
}

.pb-compare-dock-seed.is-diff {
  color: var(--accent);
}

.pb-compare-dock-dim {
  color: var(--text-secondary);
  font: 600 var(--fs-mono-xs) var(--font-mono);
}

.pb-compare-dock-actions {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

@media (max-width: 960px) {
  .pb-compare {
    height: auto;
    max-height: min(92dvh, calc(100dvh - var(--desktop-chrome-height, 0px) - 2 * var(--s-4)));
    padding: var(--s-3) var(--s-4);
  }
  .pb-compare-grid {
    grid-template-columns: 1fr;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .pb-compare-stage {
    min-height: 46vh;
  }
  .pb-compare-slider-stage {
    min-height: 48vh;
  }
  .pb-compare-slider-dock {
    grid-template-columns: 1fr;
  }
}

html[data-reduced-glass='true'] .pb-compare-overlay {
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
  background: var(--art-backdrop);
}

html[data-reduced-glass='true'] .pb-compare-tag,
html[data-reduced-glass='true'] .pb-compare-corner-saved {
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
  background: var(--bg-surface);
  color: var(--text-primary);
  border-color: var(--border-strong);
}

html[data-reduced-glass='true'] .pb-compare-tag.current {
  background: var(--accent);
  color: var(--text-inverse);
}

@media (forced-colors: active) {
  .pb-compare-stage:focus-visible,
  .pb-compare-mode-btn:focus-visible {
    outline: 2px solid Highlight;
    outline-offset: -2px;
  }
  .pb-compare-tag,
  .pb-compare-corner-saved,
  .pb-compare-saved-state {
    background: Canvas;
    color: CanvasText;
    border-color: CanvasText;
  }
}
</style>
