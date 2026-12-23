import { tShellUtils } from '@/i18n/shellUtils'

/** V1 is deliberately decorative: packs cannot replace contrast-critical
 * colors, disable focus cues, load assets or re-enable a material filter. */
const tokenRules = {
  '--accent-glow': /^#[\da-f]{6}(?:[\da-f]{2})?$/i,
  '--glass-specular': /^#[\da-f]{6}(?:[\da-f]{2})?$/i,
  '--frame-status-dot-radius': /^(?:0|[0-9]%|[1-4][0-9]%|50%|[0-3]px)$/,
  '--border-frame-lining': /^(?:dashed|solid|dotted)$/,
  '--glass-atmosphere-aura': /^(?:0|[1-9]|[1-3]\d|40)%$/,
  '--glass-atmosphere-aura-secondary': /^(?:0|[1-9]|[1-2]\d|30)%$/,
  '--motion-atmosphere': /^(?:0|[1-9]\d{0,2})ms$/,
} as const
type ThemeToken = keyof typeof tokenRules
type TokenValues = Readonly<Partial<Record<ThemeToken, string>>>
export type ThemeTokenPack = Readonly<{ version: 1; tokens: TokenValues }>

const tokenNames = Object.keys(tokenRules) as ThemeToken[]
const activeInlineTokens = new WeakMap<HTMLElement, Map<ThemeToken, { previous: string; priority: string; applied: string }>>()
const plainRecord = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function parseThemeTokenPack(input: unknown): ThemeTokenPack {
  if (typeof input === 'string' && input.length > 8192) throw new Error(tShellUtils('ttpTooLarge'))
  const data: unknown = typeof input === 'string' ? JSON.parse(input) : input
  if (!plainRecord(data) || data.version !== 1 || !plainRecord(data.tokens)
    || Object.keys(data).some(key => key !== 'version' && key !== 'tokens')) {
    throw new Error(tShellUtils('ttpUnsupportedFormat'))
  }
  const tokens: Partial<Record<ThemeToken, string>> = Object.create(null)
  for (const [name, value] of Object.entries(data.tokens)) {
    if (!Object.hasOwn(tokenRules, name)) throw new Error(tShellUtils('ttpUnsupportedToken', { name }))
    const rule = tokenRules[name as ThemeToken]
    if (typeof value !== 'string' || value.length > 16 || !rule.test(value)
      || (name === '--motion-atmosphere' && Number.parseInt(value) > 620)) {
      throw new Error(tShellUtils('ttpInvalidValue', { name }))
    }
    tokens[name as ThemeToken] = value
  }
  return Object.freeze({ version: 1, tokens: Object.freeze(tokens) })
}

/** Release only the previous pack's inline declarations. Built-in palettes,
 * reduced-motion/forced-colors, and Terraria's pixel chrome remain authoritative. */
export function applyThemeTokenPack(
  root: HTMLElement,
  pack: ThemeTokenPack | null,
  options: { allowDecoration: boolean; reducedMotion: boolean },
): void {
  const active = activeInlineTokens.get(root) ?? new Map()
  for (const name of tokenNames) {
    const value = options.allowDecoration && !(options.reducedMotion && name.startsWith('--motion-')) ? pack?.tokens[name] : undefined
    const prior = active.get(name), current = root.style.getPropertyValue(name)
    if (value === undefined) {
      if (prior && current === prior.applied && !root.style.getPropertyPriority(name)) {
        if (prior.previous) root.style.setProperty(name, prior.previous, prior.priority)
        else root.style.removeProperty(name)
      }
      active.delete(name)
      continue
    }
    if (prior?.applied === value && current === value) continue
    const original = prior?.applied === current ? prior : { previous: current, priority: root.style.getPropertyPriority(name) }
    active.set(name, { ...original, applied: value })
    root.style.setProperty(name, value)
  }
  if (active.size) activeInlineTokens.set(root, active)
  else activeInlineTokens.delete(root)
}
