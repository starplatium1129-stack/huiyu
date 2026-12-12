/** Boundaries use the machine's local wall clock, not UTC. */
export const TERRARIA_DAY_START_MINUTES = 6 * 60
export const TERRARIA_NIGHT_START_MINUTES = 18 * 60 + 30

export function terrariaDaylightTheme(now: Date): 'light' | 'dark' {
  const minute = now.getHours() * 60 + now.getMinutes()
  return minute >= TERRARIA_DAY_START_MINUTES && minute < TERRARIA_NIGHT_START_MINUTES ? 'light' : 'dark'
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
