import type { CampBuildingId, CampCharacter } from './terrariaCamp'
import { CAMP_GROUND_Y, CAMP_BUILDING_RECTS, px, type CampActorState, type CampRenderOptions, type CampSimulation } from './campScene/stage.ts'
import { getActorHotspots } from './campScene/simulation.ts'
import { SKY_PALETTES } from './campScene/skyPalette.ts'
import { drawSky, drawHillsAndForest, drawGround } from './campScene/landscape.ts'
import { drawEasel, drawCabin, drawCampfire, drawProjector, drawChest } from './campScene/buildings.ts'

export { CAMP_WIDTH, CAMP_HEIGHT, CAMP_GROUND_Y, CAMP_BUILDING_RECTS } from './campScene/stage.ts'
export type { CampActorState, CampHotspotRect, CampParticle, CampRenderOptions, CampSimulation } from './campScene/stage.ts'
export { createCampSimulation, triggerActorBounce, triggerCampfireStoke, triggerChestCelebration, getActorHotspots, stepCampSimulation } from './campScene/simulation.ts'

function drawActor(ctx: CanvasRenderingContext2D, actor: CampActorState, sim: CampSimulation, options: CampRenderOptions): void {
  const isNene = actor.id === 'nene'
  const jumpOffset = actor.jumpTimer > 0 ? Math.round(Math.sin((actor.jumpTimer / 14) * Math.PI) * 7) : 0
  const breathe = !options.reducedMotion && actor.action === 'idle' && Math.floor(sim.tick / 12) % 2 === 1 ? 1 : 0
  const stride = !options.reducedMotion && actor.action === 'walk' ? Math.floor(actor.walkTick / 3) % 2 : 0
  const x = Math.round(actor.x - 5)
  const y = CAMP_GROUND_Y - 16 - jumpOffset + breathe

  // Ground shadow
  ctx.globalAlpha = 0.3
  px(ctx, Math.round(actor.x - 4), CAMP_GROUND_Y, 8, 2, '#080d18')
  ctx.globalAlpha = 1

  const hairMain = isNene ? '#cbb2f2' : '#3a2d36'
  const hairShade = isNene ? '#9b7ed1' : '#241b22'
  const ribbon = isNene ? '#eba4b8' : '#e8b460'
  const outfit = isNene ? '#f4eef8' : '#434b66'
  const skirt = isNene ? '#524b73' : '#9c4c57'
  const eyeColor = isNene ? '#7e5cb8' : '#d65c6b'

  // Back hair
  px(ctx, x + 1, y + 2, 8, 8, hairShade)
  // Head & skin
  px(ctx, x + 2, y + 2, 6, 6, '#ffe5d4')
  // Top hair & bangs
  px(ctx, x + 1, y, 8, 3, hairMain)
  px(ctx, x + (actor.facing > 0 ? 1 : 7), y + 3, 2, 5, hairMain)
  // Signature ribbon / hairpin
  px(ctx, x + (actor.facing > 0 ? 2 : 6), y + 1, 2, 2, ribbon)
  // Eyes
  const eyeX = actor.facing > 0 ? x + 5 : x + 3
  px(ctx, eyeX, y + 5, 1, 2, eyeColor)
  px(ctx, eyeX + (actor.facing > 0 ? 2 : -2), y + 5, 1, 2, eyeColor)

  // Body / outfit
  px(ctx, x + 2, y + 8, 6, 4, outfit)
  px(ctx, x + 4, y + 8, 2, 2, ribbon)
  px(ctx, x + 1, y + 12, 8, 2, skirt)

  // Working arm / tool animation
  if (actor.action === 'work') {
    const swing = options.reducedMotion ? 0 : Math.floor(sim.tick / 3) % 2
    const armX = actor.facing > 0 ? x + 8 : x - 1
    px(ctx, armX, y + 8 - swing, 2, 3, '#ffe5d4')
    if (isNene && options.activity === 'drawing') {
      px(ctx, armX - 2, y + 7 - swing, 3, 1, '#eba4b8')
    }
  }

  // Legs
  px(ctx, x + 2 + stride, y + 14, 2, 2 - breathe, '#3e3338')
  px(ctx, x + 6 - stride, y + 14, 2, 2 - breathe, '#3e3338')

  // Emote bubble on tap or featured highlight
  if (actor.emoteTimer > 0) {
    const ey = y - 7 - Math.floor((28 - actor.emoteTimer) / 8)
    px(ctx, x + 3, ey, 4, 3, actor.emoteKind === 'heart' ? '#ff7aa2' : '#ffe066')
    px(ctx, x + 4, ey + 3, 2, 1, actor.emoteKind === 'heart' ? '#ff7aa2' : '#ffe066')
  }
}

function drawFireflies(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions): void {
  if (options.phase !== 'night' && options.phase !== 'dusk') return
  const t = options.reducedMotion ? 0 : sim.tick * 0.08
  for (let i = 0; i < 6; i++) {
    const fx = 22 + i * 52 + Math.sin(t + i * 1.7) * 10
    const fy = 62 + Math.cos(t * 1.3 + i * 2.1) * 11
    const pulse = options.reducedMotion ? 0.8 : 0.45 + 0.55 * Math.sin(t * 2.2 + i)
    ctx.globalAlpha = pulse
    px(ctx, fx, fy, 2, 2, '#d9ff85')
  }
  ctx.globalAlpha = 1
}

function drawParticles(ctx: CanvasRenderingContext2D, sim: CampSimulation): void {
  for (const p of sim.particles) {
    const remain = 1 - p.life / p.maxLife
    ctx.globalAlpha = Math.max(0.15, remain)
    px(ctx, p.x, p.y, p.size, p.size, p.color)
  }
  ctx.globalAlpha = 1
}

function drawHoverHighlight(ctx: CanvasRenderingContext2D, sim: CampSimulation, hoveredId: CampBuildingId | CampCharacter | null): void {
  if (!hoveredId) return
  const rect = [...CAMP_BUILDING_RECTS, ...getActorHotspots(sim)].find(item => item.id === hoveredId)
  if (!rect) return
  ctx.strokeStyle = '#fff3b0'
  ctx.lineWidth = 1
  ctx.strokeRect(Math.round(rect.x) + 0.5, Math.round(rect.y) + 0.5, Math.round(rect.w) - 1, Math.round(rect.h) - 1)
}

export function renderCampScene(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions): void {
  ctx.imageSmoothingEnabled = false
  const palette = SKY_PALETTES[options.phase]
  drawSky(ctx, sim, options, palette)
  drawHillsAndForest(ctx, sim, options, palette)
  drawGround(ctx, palette)
  drawEasel(ctx, sim, options)
  drawCabin(ctx, options, palette)
  drawCampfire(ctx, sim, options, palette)
  drawProjector(ctx, sim, options)
  drawChest(ctx, sim, options)
  drawActor(ctx, sim.actors.nene, sim, options)
  drawActor(ctx, sim.actors.natsume, sim, options)
  drawFireflies(ctx, sim, options)
  drawParticles(ctx, sim)
  drawHoverHighlight(ctx, sim, options.hoveredId)
}
