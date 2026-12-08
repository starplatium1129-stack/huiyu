import { runtimeFetch, runtimeResourceIdentity } from '../platform/runtimeUrl.ts'
import { characterArtEntry, characterArtRevision } from '../platform/characterArtState.ts'
import type { ParticlePoint } from './particleField.ts'
import { isPopularPortraitPending } from './popularPortraitSource.ts'

/** Fit the source tones to the stage while preserving dynamic range and vivid hues. */
export function portraitParticleColor(hex: string, theme: 'dark' | 'light'): string {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!match) return hex
  const [r, g, b] = [0, 2, 4].map(offset => parseInt(match[1].slice(offset, offset + 2), 16) / 255)
  const tone = r * .2126 + g * .7152 + b * .0722
  // Keep full tonal contrast so eyes, hair shadows, and ribbons stay legible on both stages:
  // dark lifts only deep shadows slightly above the backdrop; light gently trims pure white
  // so highlights read on paper without muddying pastel hues.
  const target = theme === 'dark'
    ? .18 + .80 * (tone ** .90)
    : .08 + .76 * (tone ** 1.08)
  // Compensate for the background gap between discrete dots by boosting chroma before gamut fit.
  const chromaBoost = theme === 'dark' ? 1.24 : 1.28
  const chroma = [(r - tone) * chromaBoost, (g - tone) * chromaBoost, (b - tone) * chromaBoost]
  let saturation = 1
  for (const delta of chroma) {
    if (delta > 0) saturation = Math.min(saturation, (1 - target) / delta)
    else if (delta < 0) saturation = Math.min(saturation, -target / delta)
  }
  return `#${chroma.map(delta => Math.round(255 * Math.min(1, Math.max(0, target + delta * saturation)))
    .toString(16).padStart(2, '0')).join('')}`
}

/**
 * 角色形象粒子（2026-08-16）：粒子直接重组为「这个角色的剪影」，形状与
 * 配色都来自立绘本身。离线脚本（scripts/maintenance/build-particle-portraits.py，
 * 整图量化 + 原图透明度）预生成覆盖网格到 `assets/particles/p_<角色id>.json`。
 *
 * 前端在运行时按场域实际尺寸把覆盖网格重建成**等距点阵**（明日方舟官网式
 * 点阵成像）：点距恒定均匀、人物明暗由网点大小/颜色表达——非均匀的加权
 * 采样会产生疏密空洞，已废弃。
 */
export interface PortraitCloud {
  id: string
  /** Hash of the portrait used by the offline point-cloud build. */
  sourceSha256?: string
  /** 图片宽高比（w/h）。 */
  aspect: number
  /** k-means 主色（按占比降序，最多 36 色支持 base36 索引）。 */
  palette: string[]
  /** 覆盖网格：'.'=透明，其余为 base36 调色板序号（0-9a-v），按行拼接。 */
  grid: {
    w: number
    h: number
    cells: string
  }
}

/** 点阵采样结果：粒子目标点 + 内容盒尺寸 + 网点间距（像素）。 */
export interface PortraitSample {
  points: ParticlePoint[]
  /** 内容盒在场域归一化坐标中的宽/高（0..1）。 */
  boxW: number
  boxH: number
  /** 点阵间距（场域 CSS 像素）——网点半径按它与明暗调制。 */
  spacing: number
}

const cloudCache = new Map<string, PortraitCloud | null>()
export type PortraitCloudResult = Readonly<
  { status: 'ready'; cloud: PortraitCloud } | { status: 'missing' | 'failed'; cloud: null }
>
const pendingLoads = new Map<string, Promise<PortraitCloudResult>>()
const failedCloud: PortraitCloudResult = { status: 'failed', cloud: null }

function portraitCloudUrl(id: string): string {
  return characterArtEntry(id)?.particleUrl || `/assets/particles/p_${encodeURIComponent(id)}.json`
}
export function portraitCloudIdentity(id: string): string { return `${runtimeResourceIdentity()}:${id}:${characterArtRevision(id)}` }

/** Share reads, retaining only valid clouds and confirmed missing resources. */
export function loadPortraitCloudResult(id: string): Promise<PortraitCloudResult> {
  if (!id || isPopularPortraitPending(id)) return Promise.resolve({ status: 'missing', cloud: null })
  const key = portraitCloudIdentity(id)
  const cached = cloudCache.get(key)
  if (cached !== undefined) return Promise.resolve(cached ? { status: 'ready', cloud: cached } : { status: 'missing', cloud: null })
  const pending = pendingLoads.get(key)
  if (pending) return pending
  const task = runtimeFetch(portraitCloudUrl(id), { signal: AbortSignal.timeout(10_000) })
    .then(async (res): Promise<PortraitCloudResult> => {
      const missing = res.status === 404 || res.status === 410
      if (!res.ok && !missing) return failedCloud
      const cloud = res.ok ? await res.json() as PortraitCloud : null
      const usable = cloud
        && Array.isArray(cloud.palette) && cloud.palette.length > 0
        && cloud.grid && cloud.grid.w > 4 && cloud.grid.h > 4
        && typeof cloud.grid.cells === 'string'
        && cloud.grid.cells.length >= cloud.grid.w * cloud.grid.h * 0.9
      if (key !== portraitCloudIdentity(id) || (!missing && !usable)) return failedCloud
      if (cloudCache.size >= 80) cloudCache.delete(cloudCache.keys().next().value!)
      cloudCache.set(key, cloud)
      return cloud ? { status: 'ready', cloud } : { status: 'missing', cloud: null }
    })
    .catch(() => failedCloud)
    .finally(() => { pendingLoads.delete(key) })
  pendingLoads.set(key, task)
  return task
}

export async function loadPortraitCloud(id: string): Promise<PortraitCloud | null> {
  return (await loadPortraitCloudResult(id)).cloud
}

/**
 * 在场域内重建等距点阵：
 * 1. 内容盒——人物按宽高比等比放进场域（最长边 0.96，居中，不变形）；
 * 2. 网格——以「boxW·width × boxH·height 像素 / 目标粒子数」求正方形单元边长，
 *    得到 cols×rows 的均匀点阵（屏幕上点距处处相等，无各向异性）；
 * 3. 采样——每个点阵单元中心映射到覆盖网格最近格，仅 '.' 透明格跳过、数字取色调；
 * 4. 输出按行带排序（形变动画按行过渡更稳）。
 */
export function samplePortraitPoints(
  cloud: PortraitCloud,
  count: number,
  fieldWidth: number,
  fieldHeight: number,
): PortraitSample {
  if (!cloud.grid || count < 8 || fieldWidth < 2 || fieldHeight < 2) {
    return { points: [], boxW: 1, boxH: 1, spacing: 1 }
  }
  const fieldAspect = fieldWidth / fieldHeight
  const charAspect = cloud.aspect > 0 ? cloud.aspect : 1
  // 2026-08-16：内容盒 0.96 → 1.02（配合前端剪影模式 4% 边距，实际占屏约 94%，
  // 比原来的 80% 大 ~16%）——角色页留白过多、人物显小的问题来自双 8% 边距叠乘。
  let boxW: number
  let boxH: number
  if (charAspect >= fieldAspect) {
    boxW = 1.02
    boxH = 1.02 * (fieldAspect / charAspect)
  } else {
    boxH = 1.02
    boxW = 1.02 * (charAspect / fieldAspect)
  }

  const boxPxW = Math.max(8, boxW * fieldWidth)
  const boxPxH = Math.max(8, boxH * fieldHeight)
  const { w: gw, h: gh, cells } = cloud.grid
  // Only explicit transparency removes cells. Border colors can also occur on faces or clothing.
  const coverage = estimateCoverage(cloud)
  const spacing = Math.sqrt(boxPxW * boxPxH * coverage / count)
  const cols = Math.max(2, Math.round(boxPxW / spacing))
  const rows = Math.max(2, Math.round(boxPxH / spacing))

  const points: ParticlePoint[] = []
  for (let row = 0; row < rows; row += 1) {
    const yNorm = (row + 0.5) / rows
    const gy = Math.min(gh - 1, Math.floor(yNorm * gh))
    const rowBase = gy * gw
    for (let col = 0; col < cols; col += 1) {
      const xNorm = (col + 0.5) / cols
      const gx = Math.min(gw - 1, Math.floor(xNorm * gw))
      const cell = cells[rowBase + gx]
      if (cell === '.') continue
      const paint = parseInt(cell, 36)
      if (Number.isNaN(paint) || paint >= cloud.palette.length) continue
      points.push({
        x: 0.5 + (xNorm - 0.5) * boxW,
        y: 0.5 + (yNorm - 0.5) * boxH,
        tone: 0,
        paint,
      })
    }
  }

  points.sort((a, b) => {
    const rowA = Math.round(a.y * 18)
    const rowB = Math.round(b.y * 18)
    return rowA === rowB ? a.x - b.x : rowA - rowB
  })
  return { points, boxW, boxH, spacing }
}

function estimateCoverage(cloud: PortraitCloud): number {
  const { cells } = cloud.grid
  let filled = 0
  for (let index = 0; index < cells.length; index += 1) {
    if (cells[index] === '.') continue
    filled += 1
  }
  const ratio = filled / Math.max(1, cells.length)
  return Math.min(0.98, Math.max(0.25, ratio))
}

/** WCAG luminance comparison for the actual point color and its local canvas surface. */
export function particleNeedsOutline(color: string, surface: string): boolean {
  const luminance = (hex: string) => {
    const match = /^#([0-9a-f]{6})$/i.exec(hex.trim())
    if (!match) return null
    const values = [0, 2, 4].map(offset => parseInt(match[1].slice(offset, offset + 2), 16) / 255)
      .map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4)
    return values[0] * .2126 + values[1] * .7152 + values[2] * .0722
  }
  const a = luminance(color), b = luminance(surface)
  if (a === null || b === null) return true
  return (Math.max(a, b) + .05) / (Math.min(a, b) + .05) < 3
}
