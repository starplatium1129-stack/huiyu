import type { CampActivityKind, CampCharacter } from '../terrariaCamp'
import { CAMP_GROUND_Y, type CampActorState, type CampHotspotRect, type CampRenderOptions, type CampSimulation } from './stage.ts'
import { SKY_PALETTES } from './skyPalette.ts'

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
