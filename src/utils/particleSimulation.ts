import { particleNeedsOutline } from './particlePortrait'
import type { ParticlePoint } from './particleField'

export interface PortraitReferenceSize { width: number; height: number }

function portraitAreaMultiplier(aspect: number, width: number, height: number, reference: PortraitReferenceSize): number {
  if (![aspect, width, height, reference.width, reference.height].every(n => Number.isFinite(n) && n > 0)) return 1
  const fittedHeight = Math.min(height, width / aspect)
  const referenceHeight = Math.min(reference.height, reference.width / aspect)
  return (fittedHeight / referenceHeight) ** 2
}

export function preferredParticleCount(options: {
  density: 'backdrop' | 'ambient' | 'hero'; compact: boolean; lowMemory: boolean
  reduceMotion: boolean; lowEffects: boolean; quality: number
  portraitAspect?: number; width: number; height: number; reference?: PortraitReferenceSize
}): number {
  const { density, compact, lowMemory, reduceMotion, lowEffects, quality, portraitAspect, reference } = options
  let count = density === 'backdrop' ? (compact ? 220 : 380) : compact || lowMemory ? 520 : density === 'ambient' ? 780 : 1380
  if (portraitAspect) count = Math.max(count, reference ? 6000 : compact ? 2400 : density === 'hero' ? 8000 : 6000)
  if (reduceMotion) count = 420
  if (portraitAspect && reference) count *= portraitAreaMultiplier(portraitAspect, options.width, options.height, reference)
  count = Math.min(48000, count)
  return Math.round(count * (reduceMotion && !reference ? 1 : (reference ? 1 : quality) * (lowEffects ? 0.65 : 1)))
}

export const LIGHT_PARTICLE_SCALE = 1.06
export const PARTICLE_EDGE_SCALE = 1.08
export const LIGHT_PARTICLE_EDGE_ALPHA = .24
export const LIGHT_PARTICLE_TAIL_ALPHA = .16
export const PARTICLE_INTERACTION_RADIUS = 105
export const PARTICLE_REPULSION_FORCE = 1.8
export const PARTICLE_SPRING = 0.01
export const PARTICLE_DAMPING = 0.85

export interface ParticleBodyPoint {
  x: number; y: number; prevX: number; prevY: number; targetX: number; targetY: number
  tone: 0 | 1 | 2; paint: number; size: number
}

export interface ParticleBodyStyle {
  paints: string[] | null; radii: number[]; darkTheme: boolean; energyScale: number
  surface: string; outline: string
  palette: { primary: string; secondary: string; accent: string }
}

export function drawParticleBody(ctx: CanvasRenderingContext2D, particles: readonly ParticleBodyPoint[], style: ParticleBodyStyle) {
  const { paints, radii, darkTheme, energyScale, surface, outline, palette } = style
  const paths = paints ? paints.map(() => new Path2D()) : [new Path2D(), new Path2D(), new Path2D()]
  const tailPaths = paths.map(() => new Path2D())
  const shadowFlags = paints && !darkTheme ? paints.map(color => particleNeedsOutline(color, surface)) : null
  const shadowPaths = shadowFlags?.some(Boolean) ? shadowFlags.map(need => need ? new Path2D() : null) : null
  const underColor = outline

  for (const particle of particles) {
    const pathIndex = paints ? Math.min(paths.length - 1, Math.max(0, particle.paint)) : particle.tone
    const path = paths[pathIndex]
    const baseRadius = paints ? (radii[pathIndex] || 1) : particle.tone === 2 ? 1.55 : particle.tone === 1 ? 1.05 : 0.78
    const radius = baseRadius * (paints && !darkTheme ? LIGHT_PARTICLE_SCALE : 1) * energyScale * particle.size
    const dx = particle.x - particle.prevX
    const dy = particle.y - particle.prevY
    if (dx * dx + dy * dy > 0.12) {
      tailPaths[pathIndex].moveTo(particle.prevX, particle.prevY)
      tailPaths[pathIndex].lineTo(particle.x, particle.y)
    }
    if (shadowPaths) {
      const shadow = shadowPaths[pathIndex]
      if (shadow) {
        shadow.moveTo(particle.x + radius * PARTICLE_EDGE_SCALE, particle.y)
        shadow.arc(particle.x, particle.y, radius * PARTICLE_EDGE_SCALE, 0, Math.PI * 2)
      }
    }
    path.moveTo(particle.x + radius, particle.y)
    path.arc(particle.x, particle.y, radius, 0, Math.PI * 2)
  }
  ctx.lineCap = 'round'
  if (paints) {
    ctx.globalCompositeOperation = 'source-over'
    if (shadowPaths) {
      ctx.globalAlpha = LIGHT_PARTICLE_EDGE_ALPHA
      ctx.fillStyle = underColor
      shadowPaths.forEach((path) => { if (path) ctx.fill(path) })
    }
    if (!darkTheme) {
      ctx.globalAlpha = LIGHT_PARTICLE_TAIL_ALPHA
      ctx.strokeStyle = underColor
      ctx.lineWidth = 2.4
      tailPaths.forEach((path) => ctx.stroke(path))
    }
    paints.forEach((color, index) => {
      ctx.globalAlpha = .34
      ctx.strokeStyle = color
      ctx.lineWidth = 1.4
      ctx.stroke(tailPaths[index])
    })
    ctx.globalAlpha = darkTheme ? .96 : 1
    paints.forEach((color, index) => {
      ctx.fillStyle = color
      ctx.fill(paths[index])
    })
  } else {
    ctx.globalAlpha = .28
    ctx.strokeStyle = palette.primary
    ctx.lineWidth = 1.2
    ctx.stroke(tailPaths[0])
    ctx.strokeStyle = palette.secondary
    ctx.stroke(tailPaths[1])
    ctx.strokeStyle = palette.accent
    ctx.stroke(tailPaths[2])
    ctx.globalAlpha = darkTheme ? .72 : 1
    ctx.fillStyle = palette.primary
    ctx.fill(paths[0])
    ctx.globalAlpha = darkTheme ? .46 : .9
    ctx.fillStyle = palette.secondary
    ctx.fill(paths[1])
    ctx.globalAlpha = .9
    ctx.fillStyle = palette.accent
    ctx.fill(paths[2])
  }
  ctx.globalAlpha = 1
}

interface DirtyRect { x: number; y: number; width: number; height: number }

function paintMargin(point: ParticleBodyPoint, style: ParticleBodyStyle, dpr: number): number {
  const index = style.paints ? Math.min(style.paints.length - 1, Math.max(0, point.paint)) : point.tone
  const base = style.paints ? (style.radii[index] || 1) : point.tone === 2 ? 1.55 : point.tone === 1 ? 1.05 : .78
  const radius = base * (style.paints && !style.darkTheme ? LIGHT_PARTICLE_SCALE : 1) * style.energyScale * point.size
  return Math.max(radius * PARTICLE_EDGE_SCALE, 1.2) + 1 / dpr
}

function particleDirtyRect(points: readonly ParticleBodyPoint[], style: ParticleBodyStyle, width: number, height: number, dpr: number): DirtyRect | null {
  let left = width, top = height, right = 0, bottom = 0
  for (const point of points) {
    if (Math.abs(point.x - point.targetX) <= .001 && Math.abs(point.y - point.targetY) <= .001
      && Math.abs(point.prevX - point.targetX) <= .001 && Math.abs(point.prevY - point.targetY) <= .001) continue
    const margin = paintMargin(point, style, dpr)
    left = Math.min(left, point.targetX - margin, point.x - margin, point.prevX - margin)
    top = Math.min(top, point.targetY - margin, point.y - margin, point.prevY - margin)
    right = Math.max(right, point.targetX + margin, point.x + margin, point.prevX + margin)
    bottom = Math.max(bottom, point.targetY + margin, point.y + margin, point.prevY + margin)
  }
  left = Math.max(0, Math.floor(left * dpr)) / dpr
  top = Math.max(0, Math.floor(top * dpr)) / dpr
  right = Math.min(Math.round(width * dpr), Math.ceil(right * dpr)) / dpr
  bottom = Math.min(Math.round(height * dpr), Math.ceil(bottom * dpr)) / dpr
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null
}

function particleDirtyRegions(points: readonly ParticleBodyPoint[], style: ParticleBodyStyle, width: number, height: number, dpr: number): DirtyRect[] {
  const tile = Math.ceil(64 * dpr), w = Math.round(width * dpr), h = Math.round(height * dpr)
  const cols = Math.ceil(w / tile), rows = Math.ceil(h / tile)
  const dirty = new Uint8Array(cols * rows)
  for (const point of points) {
    if (Math.abs(point.x - point.targetX) <= .001 && Math.abs(point.y - point.targetY) <= .001
      && Math.abs(point.prevX - point.targetX) <= .001 && Math.abs(point.prevY - point.targetY) <= .001) continue
    const margin = paintMargin(point, style, dpr)
    const left = Math.max(0, Math.floor((Math.min(point.x, point.prevX, point.targetX) - margin) * dpr / tile))
    const right = Math.min(cols - 1, Math.floor((Math.max(point.x, point.prevX, point.targetX) + margin) * dpr / tile))
    const top = Math.max(0, Math.floor((Math.min(point.y, point.prevY, point.targetY) - margin) * dpr / tile))
    const bottom = Math.min(rows - 1, Math.floor((Math.max(point.y, point.prevY, point.targetY) + margin) * dpr / tile))
    if (left > right || top > bottom) continue
    for (let y = top; y <= bottom; y++) dirty.fill(1, y * cols + left, y * cols + right + 1)
  }
  const regions: DirtyRect[] = []
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (!dirty[y * cols + x]) continue
      const start = x
      while (x + 1 < cols && dirty[y * cols + x + 1]) x++
      regions.push({ x: start * tile / dpr, y: y * tile / dpr,
        width: (Math.min(w, (x + 1) * tile) - start * tile) / dpr,
        height: (Math.min(h, (y + 1) * tile) - y * tile) / dpr })
    }
  }
  return regions
}

export function createParticleSnapshot() {
  let image: HTMLCanvasElement | null = null
  let valid = false
  return {
    invalidate() { valid = false },
    draw(context: CanvasRenderingContext2D, width: number, height: number, dpr: number,
      points: readonly ParticleBodyPoint[], style: ParticleBodyStyle): number {
      image ??= document.createElement('canvas')
      if (image.width !== Math.round(width * dpr) || image.height !== Math.round(height * dpr)) {
        image.width = Math.round(width * dpr); image.height = Math.round(height * dpr); valid = false
      }
      if (!valid) {
        const body = image.getContext('2d', context.getContextAttributes())
        if (!body) { drawParticleBody(context, points, style); return points.length }
        body.setTransform(dpr, 0, 0, dpr, 0, 0)
        body.clearRect(0, 0, width, height)
        drawParticleBody(body, points.map(point => ({ ...point,
          x: point.targetX, y: point.targetY, prevX: point.targetX, prevY: point.targetY })), style)
        valid = true
      }
      const rect = particleDirtyRect(points, style, width, height, dpr)
      let regions = rect ? [rect] : []
      if (rect && !style.darkTheme) {
        const tiles = particleDirtyRegions(points, style, width, height, dpr).map(tile => {
          const x = Math.max(rect.x, tile.x), y = Math.max(rect.y, tile.y)
          return { x, y, width: Math.min(rect.x + rect.width, tile.x + tile.width) - x,
            height: Math.min(rect.y + rect.height, tile.y + tile.height) - y }
        }).filter(tile => tile.width > 0 && tile.height > 0)
        if (tiles.reduce((area, tile) => area + tile.width * tile.height, 0) < rect.width * rect.height * .85) regions = tiles
      }
      if (regions.reduce((area, region) => area + region.width * region.height, 0) > width * height * .65) {
        drawParticleBody(context, points, style)
        return points.length
      }
      context.save()
      context.setTransform(1, 0, 0, 1, 0, 0)
      context.globalAlpha = 1
      context.globalCompositeOperation = 'source-over'
      context.drawImage(image, 0, 0)
      context.restore()
      if (!rect) return 0
      const affected = points.filter(point => {
        const margin = paintMargin(point, style, dpr)
        return regions.some(region => Math.max(point.x, point.prevX) + margin >= region.x
          && Math.min(point.x, point.prevX) - margin <= region.x + region.width
          && Math.max(point.y, point.prevY) + margin >= region.y
          && Math.min(point.y, point.prevY) - margin <= region.y + region.height)
      })
      context.save()
      context.beginPath()
      for (const region of regions) context.rect(region.x, region.y, region.width, region.height)
      context.clip()
      context.clearRect(0, 0, width, height)
      drawParticleBody(context, affected, style)
      context.restore()
      return affected.length
    },
    release() { if (image) { image.width = 0; image.height = 0 }; image = null; valid = false },
  }
}

export interface RuntimeParticle {
  x: number
  y: number
  /** 上一帧位置：运动拖尾线段（对齐参考实现的残影流光；静止时无拖尾）。 */
  prevX: number
  prevY: number
  velocityX: number
  velocityY: number
  targetX: number
  targetY: number
  tone: 0 | 1 | 2
  paint: number
  phase: number
  depth: number
  size: number
}

function targetPosition(point: ParticlePoint, width: number, height: number, portrait: boolean): { x: number; y: number } {
  // 剪影模式边距收窄（4%）：配合点云内容盒 1.02，人物实际占屏约 94%，
  // 消除「人物显小、留白过多」；抽象形状维持 8% 经典边距。
  const paddingX = portrait ? Math.max(10, width * 0.04) : Math.max(22, width * 0.08)
  const paddingY = portrait ? Math.max(10, height * 0.04) : Math.max(20, height * 0.08)
  return {
    x: paddingX + point.x * Math.max(1, width - paddingX * 2),
    y: paddingY + point.y * Math.max(1, height - paddingY * 2),
  }
}

export function retargetParticles(particles: RuntimeParticle[], shape: ParticlePoint[], width: number, height: number, animate: boolean, portrait: boolean): RuntimeParticle[] {
  const previous = particles.toSorted((a, b) => {
    const rowA = Math.round(a.y / Math.max(1, height) * 18)
    const rowB = Math.round(b.y / Math.max(1, height) * 18)
    return rowA === rowB ? a.x - b.x : rowA - rowB
  })

  return shape.map((point, index) => {
    const target = targetPosition(point, width, height, portrait)
    const current = previous[index]
    const x = current?.x ?? (animate ? Math.random() * width : target.x)
    const y = current?.y ?? (animate ? Math.random() * height : target.y)
    return {
      x,
      y,
      prevX: current?.prevX ?? x,
      prevY: current?.prevY ?? y,
      velocityX: current?.velocityX ?? 0,
      velocityY: current?.velocityY ?? 0,
      targetX: target.x,
      targetY: target.y,
      tone: point.tone,
      paint: point.paint ?? point.tone,
      phase: current?.phase ?? Math.random() * Math.PI * 2,
      depth: current?.depth ?? 0.55 + Math.random() * 0.45,
      // 剪影模式粒子尺寸恒定（参考实现 particleSize 恒定，无抖动）：
      // 点阵更均匀，成像更「实」；抽象形状保留尺寸层次。
      size: current?.size ?? (portrait ? 1 : 0.88 + Math.random() * 0.24),
    }
  })
}

/**
 * 物理模型逐项对标 Arknights-FlowingPoints 的 CONFIG（2026-08-16 起全站统一，
 * 不再区分剪影/抽象形状）：斥力半径 105px 固定、平方衰减力 1.8、恒定回位
 * 弹簧 0.01（慢回流=流动感）、摩擦 0.15/帧；无待机漂移、无点击脉冲、无指针
 * 高光——参考实现均没有这些。step 按帧时长归一（高刷屏不变速）。
 */
export function simulateParticles(particles: RuntimeParticle[], elapsed: number, interactive: boolean,
  pointerActive: boolean, pointerX: number, pointerY: number): boolean {
  const step = elapsed / 16.67
  const interactionRadius = PARTICLE_INTERACTION_RADIUS
  const interactionRadiusSquared = interactionRadius * interactionRadius
  const damping = Math.pow(PARTICLE_DAMPING, step)
  let moving = pointerActive

  for (const particle of particles) {
    particle.prevX = particle.x
    particle.prevY = particle.y
    particle.velocityX += (particle.targetX - particle.x) * PARTICLE_SPRING * step
    particle.velocityY += (particle.targetY - particle.y) * PARTICLE_SPRING * step

    if (interactive && pointerActive) {
      const dx = particle.x - pointerX
      const dy = particle.y - pointerY
      const distanceSquared = dx * dx + dy * dy
      if (distanceSquared < interactionRadiusSquared) {
        const distance = Math.sqrt(distanceSquared)
        const directionX = distance > 0.1 ? dx / distance : Math.cos(particle.phase)
        const directionY = distance > 0.1 ? dy / distance : Math.sin(particle.phase)
        const force = (1 - distance / interactionRadius) ** 2 * PARTICLE_REPULSION_FORCE
        particle.velocityX += directionX * force * step
        particle.velocityY += directionY * force * step
      }
    }

    particle.velocityX *= damping
    particle.velocityY *= damping
    particle.x += particle.velocityX * step
    particle.y += particle.velocityY * step

    if (Math.abs(particle.velocityX) > 0.012 || Math.abs(particle.velocityY) > 0.012
      || Math.abs(particle.targetX - particle.x) > 0.12 || Math.abs(particle.targetY - particle.y) > 0.12) {
      moving = true
    }
  }

  return moving
}
