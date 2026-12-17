import { px, type CampRenderOptions, type CampSimulation } from './stage.ts'
import type { SkyPalette } from './skyPalette.ts'

export function drawEasel(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions): void {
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

export function drawCabin(ctx: CanvasRenderingContext2D, options: CampRenderOptions, palette: SkyPalette): void {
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

export function drawCampfire(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions, palette: SkyPalette): void {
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

export function drawProjector(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions): void {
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

export function drawChest(ctx: CanvasRenderingContext2D, sim: CampSimulation, options: CampRenderOptions): void {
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
