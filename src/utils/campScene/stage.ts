import type { TerrariaSkyPhase } from '../terrariaDaylight'
import type { CampActivityKind, CampBuildingId, CampCharacter, CampUnlocks } from '../terrariaCamp'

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

export function px(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, color: string): void {
  ctx.fillStyle = color
  ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h))
}
