import { CAMP_WIDTH, CAMP_HEIGHT, CAMP_GROUND_Y, px, type CampRenderOptions, type CampSimulation } from './stage.ts'
import type { SkyPalette } from './skyPalette.ts'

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

export function drawSky(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions, palette: SkyPalette): void {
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

export function drawHillsAndForest(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions, palette: SkyPalette): void {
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

export function drawGround(ctx: CanvasRenderingContext2D, palette: SkyPalette): void {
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
