import type { TerrariaSkyPhase } from './terrariaDaylight'
import type { CampActivityKind, CampBuildingId, CampCharacter, CampUnlocks } from './terrariaCamp'

export const CAMP_WIDTH = 320
export const CAMP_HEIGHT = 112
export const CAMP_GROUND_Y = 88

export interface CampHotspotRect {
  id: CampBuildingId | CampCharacter
  kind: 'building' | 'character'
  x: number
  y: number
  w: number
  h: number
}

export interface CampActorState {
  id: CampCharacter
  x: number
  targetX: number
  facing: 1 | -1
  walkTick: number
  pauseTicks: number
  jumpTimer: number
  emoteTimer: number
  emoteKind: 'heart' | 'spark'
  action: 'walk' | 'idle' | 'work' | 'cheer'
}

export interface CampParticle {
  x: number
  y: number
  vx: number
  vy: number
  life: number
  maxLife: number
  color: string
  size: 1 | 2
}

export interface CampSimulation {
  tick: number
  stokeTimer: number
  actors: Record<CampCharacter, CampActorState>
  particles: CampParticle[]
  meteor: { active: boolean; x: number; y: number; life: number }
}

export interface CampRenderOptions {
  phase: TerrariaSkyPhase
  activity: CampActivityKind
  unlocks: CampUnlocks
  featured: CampCharacter | null
  hoveredId: CampBuildingId | CampCharacter | null
  artworkCount: number
  reducedMotion: boolean
}

export const CAMP_BUILDING_RECTS: ReadonlyArray<CampHotspotRect> = [
  { id: 'easel', kind: 'building', x: 20, y: 52, w: 46, h: 38 },
  { id: 'cabin', kind: 'building', x: 82, y: 36, w: 78, h: 54 },
  { id: 'campfire', kind: 'building', x: 168, y: 66, w: 30, h: 24 },
  { id: 'projector', kind: 'building', x: 208, y: 48, w: 58, h: 42 },
  { id: 'chest', kind: 'building', x: 274, y: 68, w: 32, h: 22 },
]

interface SkyPalette {
  bands: readonly [string, string, string, string, string, string]
  farHill: string
  midHill: string
  treeDark: string
  treeMid: string
  treeLight: string
  trunk: string
  grassTop: string
  grassMid: string
  grassDark: string
  dirtA: string
  dirtB: string
  dirtStone: string
  pathLight: string
  pathDark: string
  cloudMain: string
  cloudShadow: string
  windowGlow: boolean
  ambientFire: boolean
}

const SKY_PALETTES: Readonly<Record<TerrariaSkyPhase, SkyPalette>> = {
  dawn: {
    bands: ['#384878', '#5e6292', '#95779c', '#cf939a', '#f2bd98', '#fce1b6'],
    farHill: '#4c577b',
    midHill: '#395567',
    treeDark: '#264446',
    treeMid: '#376152',
    treeLight: '#5a8b65',
    trunk: '#5e3c2b',
    grassTop: '#7cb556',
    grassMid: '#5c9142',
    grassDark: '#3f6a34',
    dirtA: '#7a5238',
    dirtB: '#66432d',
    dirtStone: '#8c8376',
    pathLight: '#b79e7c',
    pathDark: '#8f775b',
    cloudMain: '#ffe7d4',
    cloudShadow: '#d9a8a8',
    windowGlow: true,
    ambientFire: false,
  },
  day: {
    bands: ['#4a90d9', '#63a7e4', '#7dbce9', '#99d0ef', '#b8e0f4', '#d8f0f9'],
    farHill: '#6393b2',
    midHill: '#4d877a',
    treeDark: '#2d5c3b',
    treeMid: '#437c46',
    treeLight: '#6ba555',
    trunk: '#6e452c',
    grassTop: '#7ec24d',
    grassMid: '#5a9b3a',
    grassDark: '#3c712d',
    dirtA: '#85583a',
    dirtB: '#6d472e',
    dirtStone: '#999287',
    pathLight: '#cbb38a',
    pathDark: '#a08762',
    cloudMain: '#ffffff',
    cloudShadow: '#c7dff0',
    windowGlow: false,
    ambientFire: false,
  },
  dusk: {
    bands: ['#29224a', '#4f2c5c', '#8b3e63', '#c85f5e', '#eb8d57', '#f7be6d'],
    farHill: '#452b4f',
    midHill: '#392f4a',
    treeDark: '#202636',
    treeMid: '#304044',
    treeLight: '#4f644d',
    trunk: '#4b2d22',
    grassTop: '#6a8e43',
    grassMid: '#4b6c34',
    grassDark: '#314b28',
    dirtA: '#68432e',
    dirtB: '#533524',
    dirtStone: '#79716b',
    pathLight: '#a68262',
    pathDark: '#7c5d45',
    cloudMain: '#ffba82',
    cloudShadow: '#a75365',
    windowGlow: true,
    ambientFire: true,
  },
  night: {
    bands: ['#080d1d', '#0d152d', '#121f3f', '#182952', '#1f3564', '#274072'],
    farHill: '#13203d',
    midHill: '#152942',
    treeDark: '#0e1f2d',
    treeMid: '#17323d',
    treeLight: '#234a4c',
    trunk: '#38251e',
    grassTop: '#3e6e48',
    grassMid: '#2b5239',
    grassDark: '#1c382a',
    dirtA: '#4d3528',
    dirtB: '#3c281e',
    dirtStone: '#616670',
    pathLight: '#736c62',
    pathDark: '#554f48',
    cloudMain: '#384c78',
    cloudShadow: '#233154',
    windowGlow: true,
    ambientFire: true,
  },
}

const STARS: ReadonlyArray<{ x: number; y: number; phase: number; big?: boolean }> = [
  { x: 18, y: 10, phase: 0, big: true }, { x: 38, y: 20, phase: 4 }, { x: 56, y: 9, phase: 9 },
  { x: 74, y: 24, phase: 2 }, { x: 92, y: 12, phase: 11, big: true }, { x: 112, y: 18, phase: 6 },
  { x: 132, y: 8, phase: 14 }, { x: 150, y: 22, phase: 1 }, { x: 168, y: 11, phase: 8 },
  { x: 186, y: 17, phase: 13, big: true }, { x: 204, y: 9, phase: 5 }, { x: 224, y: 23, phase: 10 },
  { x: 246, y: 14, phase: 3 }, { x: 266, y: 8, phase: 12, big: true }, { x: 286, y: 21, phase: 7 },
  { x: 304, y: 12, phase: 15 }, { x: 28, y: 31, phase: 6 }, { x: 144, y: 31, phase: 12 },
  { x: 214, y: 30, phase: 2 }, { x: 294, y: 32, phase: 9 },
]

const FLOWERS: ReadonlyArray<{ x: number; color: string }> = [
  { x: 12, color: '#ff8da8' }, { x: 70, color: '#ffe066' }, { x: 77, color: '#8ad8ff' },
  { x: 164, color: '#ff8da8' }, { x: 203, color: '#ffe066' }, { x: 270, color: '#c59df8' },
  { x: 311, color: '#ffe066' },
]

const BUNTING_COLORS = ['#f06c8e', '#ffd166', '#69d2c7', '#c59df8', '#ff9b6a'] as const

const IDLE_SPOTS: Readonly<Record<CampCharacter, readonly number[]>> = {
  nene: [56, 76, 134, 162, 204],
  natsume: [122, 160, 198, 224, 266],
}

export function createCampSimulation(): CampSimulation {
  return {
    tick: 0,
    stokeTimer: 0,
    actors: {
      nene: {
        id: 'nene',
        x: 68,
        targetX: 68,
        facing: 1,
        walkTick: 0,
        pauseTicks: 24,
        jumpTimer: 0,
        emoteTimer: 0,
        emoteKind: 'heart',
        action: 'idle',
      },
      natsume: {
        id: 'natsume',
        x: 198,
        targetX: 198,
        facing: -1,
        walkTick: 0,
        pauseTicks: 36,
        jumpTimer: 0,
        emoteTimer: 0,
        emoteKind: 'spark',
        action: 'idle',
      },
    },
    particles: [],
    meteor: { active: false, x: 0, y: 0, life: 0 },
  }
}

export function triggerActorBounce(sim: CampSimulation, character: CampCharacter): void {
  const actor = sim.actors[character]
  actor.jumpTimer = 14
  actor.emoteTimer = 28
  actor.emoteKind = character === 'nene' ? 'heart' : 'spark'
  const color = character === 'nene' ? '#eba4b8' : '#f4d486'
  for (let i = 0; i < 6; i++) {
    sim.particles.push({
      x: actor.x + (i - 2.5) * 2.2,
      y: CAMP_GROUND_Y - 16,
      vx: (i - 2.5) * 0.28,
      vy: -0.9 - (i % 3) * 0.25,
      life: 0,
      maxLife: 18 + (i % 4) * 3,
      color: i % 2 === 0 ? color : '#fff6d6',
      size: 1,
    })
  }
}

export function triggerCampfireStoke(sim: CampSimulation): void {
  sim.stokeTimer = 36
  for (let i = 0; i < 12; i++) {
    sim.particles.push({
      x: 182 + ((i * 7) % 11) - 5,
      y: CAMP_GROUND_Y - 6,
      vx: (((i * 13) % 9) - 4) * 0.16,
      vy: -0.9 - (i % 4) * 0.28,
      life: 0,
      maxLife: 20 + (i % 5) * 4,
      color: i % 3 === 0 ? '#fff2a6' : i % 3 === 1 ? '#ff9f43' : '#ff5e57',
      size: i % 4 === 0 ? 2 : 1,
    })
  }
}

export function triggerChestCelebration(sim: CampSimulation): void {
  for (let i = 0; i < 14; i++) {
    sim.particles.push({
      x: 289 + ((i * 5) % 13) - 6,
      y: CAMP_GROUND_Y - 12,
      vx: (((i * 11) % 9) - 4) * 0.22,
      vy: -1.1 - (i % 4) * 0.25,
      life: 0,
      maxLife: 24 + (i % 5) * 4,
      color: i % 3 === 0 ? '#fff6bd' : i % 3 === 1 ? '#f4d486' : '#eba4b8',
      size: i % 3 === 0 ? 2 : 1,
    })
  }
  sim.actors.nene.jumpTimer = 14
  sim.actors.natsume.jumpTimer = 12
}

export function getActorHotspots(sim: CampSimulation): CampHotspotRect[] {
  return (['nene', 'natsume'] as const).map(id => {
    const actor = sim.actors[id]
    return {
      id,
      kind: 'character' as const,
      x: Math.round(actor.x - 9),
      y: CAMP_GROUND_Y - 22,
      w: 18,
      h: 24,
    }
  })
}

function stepActor(actor: CampActorState, activity: CampActivityKind, tick: number): void {
  if (actor.jumpTimer > 0) actor.jumpTimer--
  if (actor.emoteTimer > 0) actor.emoteTimer--

  if (activity === 'drawing') {
    actor.targetX = actor.id === 'nene' ? 62 : 76
    const dx = actor.targetX - actor.x
    if (Math.abs(dx) > 1.2) {
      actor.x += Math.sign(dx) * 1.15
      actor.facing = dx > 0 ? 1 : -1
      actor.walkTick++
      actor.action = 'walk'
    } else {
      actor.x = actor.targetX
      actor.facing = -1
      actor.action = actor.id === 'nene' ? 'work' : 'idle'
    }
    return
  }

  if (activity === 'video') {
    actor.targetX = actor.id === 'natsume' ? 210 : 264
    const dx = actor.targetX - actor.x
    if (Math.abs(dx) > 1.2) {
      actor.x += Math.sign(dx) * 1.15
      actor.facing = dx > 0 ? 1 : -1
      actor.walkTick++
      actor.action = 'walk'
    } else {
      actor.x = actor.targetX
      actor.facing = actor.id === 'natsume' ? 1 : -1
      actor.action = 'work'
    }
    return
  }

  if (activity === 'celebrating') {
    actor.targetX = actor.id === 'nene' ? 264 : 250
    const dx = actor.targetX - actor.x
    if (Math.abs(dx) > 1.2) {
      actor.x += Math.sign(dx) * 1.2
      actor.facing = dx > 0 ? 1 : -1
      actor.walkTick++
      actor.action = 'walk'
    } else {
      actor.x = actor.targetX
      actor.facing = 1
      actor.action = 'cheer'
      if (actor.jumpTimer === 0 && (tick + (actor.id === 'nene' ? 0 : 7)) % 18 === 0) {
        actor.jumpTimer = 10
      }
    }
    return
  }

  const dx = actor.targetX - actor.x
  if (Math.abs(dx) > 0.8) {
    actor.x += Math.sign(dx) * 0.72
    actor.facing = dx > 0 ? 1 : -1
    actor.walkTick++
    actor.action = 'walk'
  } else {
    actor.x = actor.targetX
    actor.action = 'idle'
    if (actor.pauseTicks > 0) {
      actor.pauseTicks--
      if (Math.abs(actor.x - 162) < 12) actor.facing = 1
      else if (Math.abs(actor.x - 198) < 12) actor.facing = -1
    } else {
      const spots = IDLE_SPOTS[actor.id]
      const nextIndex = (tick + (actor.id === 'nene' ? 1 : 3)) % spots.length
      actor.targetX = spots[nextIndex]!
      actor.pauseTicks = 28 + ((tick * 7) % 30)
    }
  }
}

export function stepCampSimulation(sim: CampSimulation, options: CampRenderOptions): void {
  sim.tick++
  if (sim.stokeTimer > 0) sim.stokeTimer--

  stepActor(sim.actors.nene, options.activity, sim.tick)
  stepActor(sim.actors.natsume, options.activity, sim.tick)

  const fireLit = options.unlocks.campfireLit || SKY_PALETTES[options.phase].ambientFire || sim.stokeTimer > 0
  if (fireLit && sim.tick % 4 === 0) {
    sim.particles.push({
      x: 180 + ((sim.tick * 5) % 7),
      y: CAMP_GROUND_Y - 7,
      vx: (((sim.tick * 3) % 5) - 2) * 0.1,
      vy: -0.45 - (sim.tick % 3) * 0.12,
      life: 0,
      maxLife: 18 + (sim.tick % 10),
      color: sim.tick % 8 === 0 ? '#fff099' : '#ff9843',
      size: 1,
    })
  }

  if ((options.phase === 'night' || options.phase === 'dusk' || options.activity !== 'idle') && sim.tick % 8 === 0) {
    sim.particles.push({
      x: 141 + (sim.tick % 3),
      y: 38,
      vx: 0.14,
      vy: -0.26,
      life: 0,
      maxLife: 24,
      color: options.phase === 'night' ? '#8ea0bc' : '#efe7da',
      size: 2,
    })
  }

  if (options.activity === 'drawing' && sim.tick % 5 === 0) {
    sim.particles.push({
      x: 42 + ((sim.tick * 3) % 14),
      y: 62 + ((sim.tick * 7) % 12),
      vx: (((sim.tick * 5) % 5) - 2) * 0.12,
      vy: -0.32,
      life: 0,
      maxLife: 14,
      color: sim.tick % 10 === 0 ? '#eba4b8' : '#ffe082',
      size: 1,
    })
  }

  if (options.phase === 'night') {
    if (!sim.meteor.active && sim.tick % 145 === 42) {
      sim.meteor = { active: true, x: 256, y: 10, life: 14 }
    } else if (sim.meteor.active) {
      sim.meteor.x -= 4.5
      sim.meteor.y += 1.6
      sim.meteor.life--
      if (sim.meteor.life <= 0) sim.meteor.active = false
    }
  } else {
    sim.meteor.active = false
  }

  for (let i = sim.particles.length - 1; i >= 0; i--) {
    const p = sim.particles[i]!
    p.x += p.vx
    p.y += p.vy
    p.life++
    if (p.life >= p.maxLife) sim.particles.splice(i, 1)
  }
  if (sim.particles.length > 64) sim.particles.splice(0, sim.particles.length - 64)
}

function px(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, color: string): void {
  ctx.fillStyle = color
  ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h))
}

function drawSky(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions, palette: SkyPalette): void {
  const bandHeight = Math.ceil(CAMP_GROUND_Y / palette.bands.length)
  palette.bands.forEach((color, idx) => {
    px(ctx, 0, idx * bandHeight, CAMP_WIDTH, bandHeight + 1, color)
  })

  if (options.phase === 'night') {
    for (const star of STARS) {
      const blink = options.reducedMotion ? 1 : (sim.tick + star.phase * 3) % 24
      const alpha = blink < 4 ? 0.35 : blink > 20 ? 1 : 0.78
      ctx.globalAlpha = alpha
      px(ctx, star.x, star.y, 1, 1, '#fff6d6')
      if (star.big && blink > 14) {
        ctx.globalAlpha = 0.45
        px(ctx, star.x - 1, star.y, 3, 1, '#c8dfff')
        px(ctx, star.x, star.y - 1, 1, 3, '#c8dfff')
      }
    }
    ctx.globalAlpha = 1
    // Pixel crescent moon
    px(ctx, 276, 12, 8, 8, '#fff2bc')
    px(ctx, 277, 11, 6, 10, '#fff2bc')
    px(ctx, 275, 13, 10, 6, '#fff2bc')
    px(ctx, 279, 11, 6, 8, palette.bands[1])
    px(ctx, 280, 12, 6, 6, palette.bands[1])

    if (sim.meteor.active) {
      for (let i = 0; i < 6; i++) {
        ctx.globalAlpha = (6 - i) / 6
        px(ctx, sim.meteor.x + i * 3, sim.meteor.y - i, 2, 1, i === 0 ? '#ffffff' : '#ffe799')
      }
      ctx.globalAlpha = 1
    }
  } else {
    // Pixel sun for dawn / day / dusk
    const sunX = options.phase === 'dawn' ? 42 : options.phase === 'day' ? 270 : 254
    const sunY = options.phase === 'dawn' ? 46 : options.phase === 'day' ? 14 : 44
    const halo = options.phase === 'dusk' ? '#ff9d5c' : '#fff0aa'
    const core = options.phase === 'dusk' ? '#ffd07b' : '#fffbe0'
    ctx.globalAlpha = 0.32
    px(ctx, sunX - 2, sunY - 2, 14, 14, halo)
    ctx.globalAlpha = 1
    px(ctx, sunX + 1, sunY, 8, 10, core)
    px(ctx, sunX, sunY + 1, 10, 8, core)
  }

  // Drifting pixel clouds
  const drift = options.reducedMotion ? 0 : Math.floor(sim.tick * 0.25)
  const clouds = [
    { x: 24, y: 16, w: 26 },
    { x: 136, y: 12, w: 34 },
    { x: 228, y: 22, w: 24 },
  ]
  for (const c of clouds) {
    const cx = ((c.x + drift) % (CAMP_WIDTH + 48)) - 36
    px(ctx, cx + 4, c.y, c.w - 8, 5, palette.cloudMain)
    px(ctx, cx, c.y + 3, c.w, 4, palette.cloudMain)
    px(ctx, cx + 2, c.y + 6, c.w - 4, 2, palette.cloudShadow)
  }

  // Daytime / dusk gliding birds
  if (options.phase === 'day' || options.phase === 'dusk') {
    const birdX = ((sim.tick * 0.7 + 40) % (CAMP_WIDTH + 30)) - 15
    const flap = Math.floor(sim.tick / 5) % 2 === 0
    const birdColor = options.phase === 'dusk' ? '#3f2447' : '#3a5d7c'
    for (const offset of [0, 12]) {
      const bx = Math.round(birdX + offset)
      const by = 28 + (offset ? 5 : 0)
      px(ctx, bx, by, 2, 1, birdColor)
      px(ctx, bx - 2, by + (flap ? -1 : 1), 2, 1, birdColor)
      px(ctx, bx + 2, by + (flap ? -1 : 1), 2, 1, birdColor)
    }
  }
}

function drawHillsAndForest(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions, palette: SkyPalette): void {
  // Distant hills
  for (let x = 0; x < CAMP_WIDTH; x += 4) {
    const h1 = 18 + Math.round(Math.sin(x * 0.025) * 9 + Math.cos(x * 0.06) * 4)
    px(ctx, x, CAMP_GROUND_Y - h1, 4, h1, palette.farHill)
  }
  for (let x = 0; x < CAMP_WIDTH; x += 4) {
    const h2 = 11 + Math.round(Math.sin(x * 0.04 + 1.4) * 5 + Math.cos(x * 0.09) * 3)
    px(ctx, x, CAMP_GROUND_Y - h2, 4, h2, palette.midHill)
  }

  const sway = options.reducedMotion ? 0 : Math.floor(sim.tick / 16) % 2
  const trees = [
    { x: 6, h: 38, pine: true },
    { x: 68, h: 32, pine: true },
    { x: 162, h: 34, pine: false },
    { x: 204, h: 36, pine: true },
    { x: 306, h: 40, pine: false },
  ]
  for (const tree of trees) {
    px(ctx, tree.x + 5, CAMP_GROUND_Y - 18, 4, 18, palette.trunk)
    if (tree.pine) {
      px(ctx, tree.x + 6 + sway, CAMP_GROUND_Y - tree.h, 2, 4, palette.treeLight)
      px(ctx, tree.x + 4 + sway, CAMP_GROUND_Y - tree.h + 4, 6, 5, palette.treeLight)
      px(ctx, tree.x + 2, CAMP_GROUND_Y - tree.h + 9, 10, 6, palette.treeMid)
      px(ctx, tree.x, CAMP_GROUND_Y - tree.h + 15, 14, 7, palette.treeDark)
      px(ctx, tree.x + 2, CAMP_GROUND_Y - tree.h + 15, 9, 3, palette.treeMid)
    } else {
      px(ctx, tree.x + 1 + sway, CAMP_GROUND_Y - tree.h + 2, 12, 8, palette.treeLight)
      px(ctx, tree.x - 2, CAMP_GROUND_Y - tree.h + 8, 18, 10, palette.treeMid)
      px(ctx, tree.x - 1, CAMP_GROUND_Y - tree.h + 14, 16, 6, palette.treeDark)
    }
  }

  // Unlocked "满墙画作": colorful pixel bunting strung between forest canopy & cabin roof
  if (options.unlocks.galleryBunting) {
    const startX = 16
    const endX = 96
    for (let x = startX; x <= endX; x += 2) {
      const t = (x - startX) / (endX - startX)
      const sag = Math.round(Math.sin(t * Math.PI) * 7)
      px(ctx, x, 46 + sag, 2, 1, '#3b2c25')
    }
    for (let i = 0; i < 8; i++) {
      const t = (i + 0.5) / 8
      const fx = Math.round(startX + t * (endX - startX))
      const fy = 47 + Math.round(Math.sin(t * Math.PI) * 7)
      const flutter = options.reducedMotion ? 0 : (Math.floor((sim.tick + i * 3) / 10) % 2)
      const flagColor = BUNTING_COLORS[i % BUNTING_COLORS.length]!
      px(ctx, fx - 2, fy, 5, 2, flagColor)
      px(ctx, fx - 1 + flutter, fy + 2, 3, 2, flagColor)
      px(ctx, fx + flutter, fy + 4, 1, 1, flagColor)
    }
  }
}

function drawGround(ctx: CanvasRenderingContext2D, palette: SkyPalette): void {
  // Base dirt block
  px(ctx, 0, CAMP_GROUND_Y + 3, CAMP_WIDTH, CAMP_HEIGHT - CAMP_GROUND_Y - 3, palette.dirtA)
  for (let y = CAMP_GROUND_Y + 6; y < CAMP_HEIGHT; y += 6) {
    for (let x = (y % 12 === 0 ? 4 : 10); x < CAMP_WIDTH; x += 18) {
      px(ctx, x, y, 6, 3, palette.dirtB)
      if ((x + y) % 5 === 0) px(ctx, x + 2, y + 1, 2, 2, palette.dirtStone)
    }
  }
  // Grass layers
  px(ctx, 0, CAMP_GROUND_Y, CAMP_WIDTH, 2, palette.grassTop)
  px(ctx, 0, CAMP_GROUND_Y + 2, CAMP_WIDTH, 2, palette.grassMid)
  for (let x = 0; x < CAMP_WIDTH; x += 8) {
    px(ctx, x + 2, CAMP_GROUND_Y + 4, 4, 2, palette.grassDark)
    if (x % 16 === 0) px(ctx, x, CAMP_GROUND_Y - 1, 2, 1, palette.grassTop)
  }
  // Stone camp walkway
  for (let x = 34; x <= 292; x += 12) {
    px(ctx, x, CAMP_GROUND_Y, 8, 2, palette.pathLight)
    px(ctx, x + 1, CAMP_GROUND_Y + 2, 6, 1, palette.pathDark)
  }
  // Small flowers
  for (const flower of FLOWERS) {
    px(ctx, flower.x, CAMP_GROUND_Y - 2, 1, 2, palette.grassDark)
    px(ctx, flower.x, CAMP_GROUND_Y - 3, 2, 2, flower.color)
  }
}

function drawEasel(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions): void {
  const active = options.activity === 'drawing'
  // Wooden lamp post beside easel
  px(ctx, 25, 58, 2, 30, '#5a3a26')
  px(ctx, 25, 58, 8, 2, '#5a3a26')
  px(ctx, 31, 60, 3, 4, active || options.phase !== 'day' ? '#ffe082' : '#9ca8b0')
  if (active || options.phase === 'night' || options.phase === 'dusk') {
    ctx.globalAlpha = active ? 0.34 : 0.2
    px(ctx, 26, 58, 13, 12, '#ffd470')
    ctx.globalAlpha = 1
  }

  // Easel legs
  px(ctx, 41, 61, 2, 27, '#795033')
  px(ctx, 56, 61, 2, 27, '#795033')
  px(ctx, 48, 56, 3, 30, '#623f27')
  // Canvas frame
  px(ctx, 38, 60, 23, 18, '#533522')
  px(ctx, 40, 62, 19, 14, '#f7f1df')
  // Miniature painting on easel
  px(ctx, 41, 63, 17, 5, '#8bc8f0')
  px(ctx, 41, 68, 17, 4, '#eba4b8')
  px(ctx, 41, 72, 17, 3, '#639b4f')
  px(ctx, 52, 64, 3, 3, '#ffe48a')
  // Scanline shimmer while actively drawing
  if (active && !options.reducedMotion) {
    const scanY = 62 + (sim.tick % 14)
    ctx.globalAlpha = 0.7
    px(ctx, 40, scanY, 19, 2, '#fff9d6')
    ctx.globalAlpha = 1
  }
  // Easel ledge & palette
  px(ctx, 37, 78, 25, 2, '#8b5e3c')
  px(ctx, 55, 76, 6, 2, '#c89b6e')
  px(ctx, 56, 76, 1, 1, '#f06c8e')
  px(ctx, 58, 76, 1, 1, '#60a5fa')
  px(ctx, 60, 76, 1, 1, '#ffd166')
}

function drawCabin(ctx: CanvasRenderingContext2D, options: CampRenderOptions, palette: SkyPalette): void {
  // Unlocked "三位访客": wooden trail signpost left of cabin
  if (options.unlocks.visitorSign) {
    px(ctx, 74, 72, 2, 16, '#5c3c27')
    px(ctx, 69, 74, 11, 4, '#a67a50')
    px(ctx, 71, 75, 7, 1, '#4a2e1b')
    px(ctx, 71, 79, 10, 3, '#8f6540')
  }

  // Chimney
  px(ctx, 139, 41, 7, 16, '#6e6b73')
  px(ctx, 138, 40, 9, 2, '#535159')

  // Cabin wooden walls
  px(ctx, 90, 56, 64, 32, '#8d5d3c')
  for (let y = 59; y < 88; y += 4) {
    px(ctx, 90, y, 64, 1, '#71482c')
  }
  // Timber corner beams
  px(ctx, 89, 56, 3, 32, '#5a3822')
  px(ctx, 152, 56, 3, 32, '#5a3822')
  // Stone foundation
  px(ctx, 88, 85, 68, 3, '#6f737a')

  // Terraria pitched pixel roof
  for (let step = 0; step < 12; step++) {
    const rx = 84 + step * 2
    const rw = 76 - step * 4
    const ry = 56 - step
    px(ctx, rx, ry, rw, 2, step % 2 === 0 ? '#7c3638' : '#944342')
  }
  px(ctx, 84, 56, 76, 2, '#4d2023')

  // Door
  px(ctx, 98, 69, 13, 19, '#5b3722')
  px(ctx, 100, 71, 9, 16, '#74482d')
  px(ctx, 107, 79, 2, 2, '#f2c86b')
  // Porch lantern
  px(ctx, 94, 69, 3, 4, palette.windowGlow ? '#ffe285' : '#8a99a6')

  // Cabin window
  const lit = palette.windowGlow || options.activity !== 'idle'
  px(ctx, 117, 65, 14, 11, '#4c2f1d')
  px(ctx, 119, 67, 10, 7, lit ? '#ffcf6e' : '#79aac9')
  if (lit) {
    px(ctx, 120, 68, 8, 5, '#ffe89c')
    ctx.globalAlpha = 0.22
    px(ctx, 115, 63, 18, 15, '#ffca66')
    ctx.globalAlpha = 1
  }
  // Window mullions
  px(ctx, 123, 67, 2, 7, '#4c2f1d')
  px(ctx, 119, 70, 10, 1, '#4c2f1d')

  // Exterior mini artwork showcase board on cabin right wall
  const frames = Math.min(3, Math.max(0, options.artworkCount))
  if (frames > 0) {
    px(ctx, 135, 65, 15, 12, '#533522')
    const colors = ['#eba4b8', '#c59df8', '#60a5fa']
    for (let i = 0; i < frames; i++) {
      const fx = 136 + i * 5
      px(ctx, fx, 67, 4, 8, '#f5ecd4')
      px(ctx, fx + 1, 68, 2, 6, colors[i % colors.length]!)
    }
  }

  // Unlocked "篝火知己": cozy two-seat wooden bench with warm lamp near fire
  if (options.unlocks.cozyBench) {
    px(ctx, 157, 81, 12, 2, '#8b5e3c')
    px(ctx, 157, 78, 12, 2, '#734b2e')
    px(ctx, 158, 83, 2, 5, '#593722')
    px(ctx, 166, 83, 2, 5, '#593722')
    px(ctx, 156, 75, 2, 3, '#ffe082')
  }
}

function drawCampfire(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions, palette: SkyPalette): void {
  const lit = options.unlocks.campfireLit || palette.ambientFire || sim.stokeTimer > 0
  // Stones & crossed logs
  px(ctx, 174, 85, 18, 3, '#696e75')
  px(ctx, 177, 83, 12, 3, '#69432a')
  px(ctx, 179, 82, 8, 2, '#845435')
  px(ctx, 175, 86, 3, 2, '#888f96')
  px(ctx, 188, 86, 3, 2, '#888f96')

  if (!lit) return
  const flicker = options.reducedMotion ? 0 : Math.floor(sim.tick / 3) % 4
  const stoked = sim.stokeTimer > 0 ? 3 : 0
  // Warm ground glow
  ctx.globalAlpha = options.phase === 'night' ? 0.24 : 0.14
  px(ctx, 166, 79, 34, 11, '#ff9c3b')
  ctx.globalAlpha = 1
  // Pixel flame layers
  const fh = 7 + (flicker % 2) + stoked
  px(ctx, 178, 83 - fh, 10, fh, '#e85d35')
  px(ctx, 180 + (flicker === 1 ? 1 : 0), 82 - fh - 2, 6, 4, '#ff9f43')
  px(ctx, 181, 83 - Math.max(4, fh - 2), 4, Math.max(4, fh - 2), '#ffd966')
  px(ctx, 182, 81, 2, 2, '#fff9d6')
}

function drawProjector(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions): void {
  const active = options.activity === 'video'
  const golden = options.unlocks.goldenProjector
  const bodyColor = golden ? '#d9a441' : '#586475'
  const trimColor = golden ? '#fff0a8' : '#8f9eb0'

  // Tripod
  px(ctx, 218, 76, 2, 12, '#454e5c')
  px(ctx, 224, 76, 2, 12, '#454e5c')
  px(ctx, 221, 76, 2, 11, '#313945')
  // Projector housing
  px(ctx, 215, 68, 13, 8, bodyColor)
  px(ctx, 228, 70, 4, 4, trimColor)
  // Twin film reels
  const spin = active && !options.reducedMotion ? sim.tick % 4 : 0
  for (const rx of [217, 224]) {
    px(ctx, rx - 2, 63, 5, 5, trimColor)
    px(ctx, rx - 1, 64, 3, 3, '#2c3440')
    px(ctx, rx + (spin < 2 ? 0 : -1), 65, 1, 1, '#fff3c4')
  }
  if (golden) {
    px(ctx, 220, 71, 3, 2, '#fff8cf')
  }

  // Screen (stands upright when unlocked or when video task is running)
  if (options.unlocks.cinemaScreen || active) {
    px(ctx, 240, 54, 2, 34, '#6e492e')
    px(ctx, 260, 54, 2, 34, '#6e492e')
    px(ctx, 239, 53, 24, 2, '#8b5e3c')
    px(ctx, 242, 56, 18, 16, active ? '#fff8e1' : '#dcd6c6')
    if (active) {
      // Soft projection cone
      ctx.globalAlpha = 0.22
      for (let i = 0; i < 10; i++) {
        px(ctx, 232 + i, 70 - i, 1, 4 + i * 2, '#fff0b3')
      }
      ctx.globalAlpha = 1
      // Animated mini film frame on screen
      const frameShift = options.reducedMotion ? 0 : Math.floor(sim.tick / 4) % 6
      px(ctx, 243, 57, 16, 6, '#7cbcf0')
      px(ctx, 243, 63, 16, 8, '#6ca357')
      px(ctx, 245 + frameShift, 60, 4, 4, '#eba4b8')
    }
  } else {
    // Folded compact screen stand waiting for first clip
    px(ctx, 247, 74, 3, 14, '#6e492e')
    px(ctx, 245, 72, 7, 3, '#c8c0ae')
  }
}

function drawChest(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions): void {
  const open = options.activity === 'celebrating' || options.hoveredId === 'chest'
  const bob = options.activity === 'celebrating' && !options.reducedMotion && sim.tick % 8 < 4 ? -1 : 0
  const x = 280
  const y = 76 + bob

  if (open) {
    ctx.globalAlpha = 0.32
    px(ctx, x - 3, y - 6, 24, 16, '#ffe680')
    ctx.globalAlpha = 1
    // Open lid tilted up
    px(ctx, x, y - 4, 18, 4, '#8b5630')
    px(ctx, x, y - 4, 18, 1, '#e8bc58')
    px(ctx, x + 2, y, 14, 3, '#fff0a6')
  } else {
    // Closed lid
    px(ctx, x, y, 18, 4, '#8b5630')
    px(ctx, x, y, 18, 1, '#e8bc58')
  }
  // Chest body
  px(ctx, x, y + 4, 18, 8, '#734526')
  px(ctx, x, y + 4, 18, 1, '#d9a441')
  px(ctx, x, y + 11, 18, 1, '#d9a441')
  px(ctx, x, y + 4, 2, 8, '#d9a441')
  px(ctx, x + 16, y + 4, 2, 8, '#d9a441')
  // Lock clasp
  px(ctx, x + 7, y + 3, 4, 4, '#fff0a6')
  px(ctx, x + 8, y + 4, 2, 2, '#5a3922')
}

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
