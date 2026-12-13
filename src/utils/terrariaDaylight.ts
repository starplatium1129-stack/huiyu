/** Boundaries use the machine's local wall clock, not UTC. */
export const TERRARIA_DAY_START_MINUTES = 6 * 60
export const TERRARIA_MORNING_END_MINUTES = 8 * 60
export const TERRARIA_DUSK_START_MINUTES = 17 * 60
export const TERRARIA_NIGHT_START_MINUTES = 18 * 60 + 30

export type TerrariaSkyPhase = 'dawn' | 'day' | 'dusk' | 'night'

export function terrariaDaylightTheme(now: Date): 'light' | 'dark' {
  const minute = now.getHours() * 60 + now.getMinutes()
  return minute >= TERRARIA_DAY_START_MINUTES && minute < TERRARIA_NIGHT_START_MINUTES ? 'light' : 'dark'
}

/** Resolve four-part sky mood while staying aligned with the active light/dark palette. */
export function terrariaSkyPhase(now: Date, theme?: 'light' | 'dark'): TerrariaSkyPhase {
  const minute = now.getHours() * 60 + now.getMinutes()
  const clockPhase: TerrariaSkyPhase =
    minute >= TERRARIA_DAY_START_MINUTES && minute < TERRARIA_MORNING_END_MINUTES ? 'dawn'
    : minute >= TERRARIA_MORNING_END_MINUTES && minute < TERRARIA_DUSK_START_MINUTES ? 'day'
    : minute >= TERRARIA_DUSK_START_MINUTES && minute < TERRARIA_NIGHT_START_MINUTES ? 'dusk'
    : 'night'
  if (!theme) return clockPhase
  if (theme === 'light' && clockPhase === 'night') return minute < TERRARIA_DAY_START_MINUTES ? 'dawn' : 'day'
  if (theme === 'dark' && clockPhase !== 'night') return clockPhase === 'dusk' ? 'dusk' : 'night'
  return clockPhase
}

/** Wake at the next boundary, also re-checking a changed system clock within a minute. */
export function terrariaDaylightRefreshMs(now: Date): number {
  const next = new Date(now)
  const minute = now.getHours() * 60 + now.getMinutes()
  if (minute >= TERRARIA_NIGHT_START_MINUTES) next.setDate(next.getDate() + 1)
  const boundary = terrariaDaylightTheme(now) === 'light' ? TERRARIA_NIGHT_START_MINUTES : TERRARIA_DAY_START_MINUTES
  next.setHours(Math.floor(boundary / 60), boundary % 60, 0, 0)
  return Math.max(1, Math.min(60_000, next.getTime() - now.getTime()))
}
