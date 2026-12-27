import type { DesktopBootVisuals } from '../../types/desktop-boot'
import { profileLocalStorage as localStorage, profileWriteStatus, subscribeProfileKey } from '../platform/web/profileStorage.ts'
import { nextTick, readonly, ref, watch } from 'vue'
import type { Router } from 'vue-router'
import { applyTheme, runThemeReveal, useTheme } from './useTheme'
import { installActionPressFeedback } from './usePressRipple'
import { THEME_SETTING } from '@/storage/settingsRepository'
import { createSettingWriter } from '@/storage/settingWrites'
import { terrariaDaylightRefreshMs, terrariaDaylightTheme } from '@/utils/terrariaDaylight'
import { applyUiLocale, preloadLocaleBook, preloadRouteLocales, uiLocale } from '@/i18n/runtime'
import { preloadDataDisplay } from '@/i18n/dataDisplay'
import { shellText } from '@/i18n/shell'
import { isUiLocale, type UiLocale } from '@/i18n/locales'
import { applyThemeTokenPack, parseThemeTokenPack, type ThemeTokenPack } from './themeTokenPack'

type ThemeMode = 'system' | 'dark' | 'light' | 'daylight'
type ThemeStyle = 'atelier' | 'terraria' | 'manga'
function readThemeStyle(value: unknown): ThemeStyle {
  return value === 'terraria' || value === 'manga' ? value : 'atelier'
}
type ThemePalette = 'default' | 'yozakura'
type MotionMode = 'system' | 'full' | 'reduce'
export type GlassMode = 'light' | 'liquid'
export type ReadingFont = 'sans' | 'serif' | 'kai'
export type ReadingDensity = 'compact' | 'comfortable' | 'relaxed'
const KEY = 'atelier-desktop-appearance-v1'
const KNOWN_APPEARANCE_KEYS = new Set([
  'theme', 'style', 'palette', 'motion', 'reducedGlass', 'glass', 'glassTint',
  'atmosphereTint', 'readingFont', 'readingDensity', 'uiLocale',
])
const themeMode = ref<ThemeMode>('system')
const themeStyle = ref<ThemeStyle>('atelier')
const themePalette = ref<ThemePalette>('default')
const motionMode = ref<MotionMode>('system')
const reducedGlass = ref(false)
const glassMode = ref<GlassMode>('light')
const glassTint = ref(35)
const atmosphereTint = ref(35)
const readingFont = ref<ReadingFont>('sans')
const readingDensity = ref<ReadingDensity>('comfortable')
const effectiveGlassMode = ref<GlassMode>('light')
let preservedAppearanceFields: Record<string, unknown> = {}
let customTokenPack: ThemeTokenPack | null = null
let displayedTokenPack: ThemeTokenPack | null = null
let initialized = false
let lastAppearance: string | null | undefined
let storedUiLocale: UiLocale | undefined
let currentRouteName: (() => string | undefined) | undefined

function readReadingFont(value: unknown): ReadingFont {
  return value === 'serif' || value === 'kai' ? value : 'sans'
}
function readReadingDensity(value: unknown): ReadingDensity {
  return value === 'compact' || value === 'relaxed' ? value : 'comfortable'
}
function normalizedTint(value: unknown) { return typeof value === 'number' && Number.isFinite(value) ? Math.round(Math.max(0, Math.min(100, value))) : 35 }

// i18n-ignore: fallback label only; appearance labelKind is translated reactively in settingWrites/UI
export const appearanceWriter = createSettingWriter(KEY, '外观设置', 'appearance')
function save(delay = 0) {
  lastAppearance = JSON.stringify({
    ...preservedAppearanceFields,
    theme: themeMode.value,
    style: themeStyle.value,
    palette: themePalette.value,
    motion: motionMode.value,
    reducedGlass: reducedGlass.value,
    glass: glassMode.value,
    glassTint: glassTint.value,
    atmosphereTint: atmosphereTint.value,
    readingFont: readingFont.value,
    readingDensity: readingDensity.value,
    uiLocale: storedUiLocale,
  })
  appearanceWriter.save(lastAppearance, delay)
}
function normalizedGlassTint(value: unknown) { return normalizedTint(value) }

function syncThemeTokenPack(root: HTMLElement) {
  if (!customTokenPack && !displayedTokenPack) return
  applyThemeTokenPack(root, customTokenPack, {
    allowDecoration: root.dataset.themeStyle === 'atelier' && root.dataset.reducedGlass !== 'true',
    reducedMotion: root.dataset.reducedMotion === 'true',
  })
  displayedTokenPack = customTokenPack
}

function loadThemeStyle() {
  if (themeStyle.value === 'manga') return import('@/assets/css/manga-theme.css')
    .catch(error => console.warn('漫绘主题样式加载失败，可刷新后重试', error))
  if (themeStyle.value === 'terraria') return Promise.all([
    import('@/assets/css/terraria-theme.css'),
    import('@/assets/css/terraria-surfaces.css'),
  ]).catch(error => console.warn('像素主题样式加载失败，可刷新后重试', error))
}

export function initializeDesktopPreferences(preview?: DesktopBootVisuals['appearance']) {
  if (initialized) return loadThemeStyle()
  initialized = true
  const dark = matchMedia('(prefers-color-scheme: dark)')
  const reduce = matchMedia('(prefers-reduced-motion: reduce)')
  const contrast = matchMedia('(prefers-contrast: more)')
  const transparency = matchMedia('(prefers-reduced-transparency: reduce)')
  const forcedColors = matchMedia('(forced-colors: active)')
  const { theme } = useTheme()
  let applyingTheme = false
  let reading = false
  let lastLegacy: string | null | undefined
  let tintFrame = 0
  let atmosphereFrame = 0
  let daylightTimer: ReturnType<typeof setTimeout> | undefined
  function read(firstPaint?: DesktopBootVisuals['appearance']) {
    let locale: unknown
    reading = true
    try {
      const raw = firstPaint ? undefined : localStorage.getItem(KEY)
      const legacy = firstPaint ? undefined : localStorage.getItem(THEME_SETTING.key)
      if (!firstPaint && raw === lastAppearance && legacy === lastLegacy) return false
      lastAppearance = raw
      lastLegacy = legacy
      const saved = firstPaint ?? JSON.parse(raw || 'null')
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        preservedAppearanceFields = Object.fromEntries(
          Object.entries(saved as Record<string, unknown>).filter(([key]) => !KNOWN_APPEARANCE_KEYS.has(key)),
        )
      } else {
        preservedAppearanceFields = {}
      }
      locale = saved?.uiLocale
      themeMode.value = ['system', 'dark', 'light', 'daylight'].includes(saved?.theme) ? saved.theme : legacy === 'dark' || legacy === 'light' ? legacy : 'system'
      themeStyle.value = readThemeStyle(saved?.style)
      themePalette.value = saved?.palette === 'yozakura' ? 'yozakura' : 'default'
      motionMode.value = ['system', 'full', 'reduce'].includes(saved?.motion) ? saved.motion : 'system'
      reducedGlass.value = saved?.reducedGlass === true
      glassMode.value = saved?.glass === 'liquid' ? 'liquid' : 'light'
      glassTint.value = normalizedGlassTint(saved?.glassTint)
      atmosphereTint.value = normalizedTint(saved?.atmosphereTint)
      readingFont.value = readReadingFont(saved?.readingFont)
      readingDensity.value = readReadingDensity(saved?.readingDensity)
    } catch { preservedAppearanceFields = {}; themeMode.value = theme.value; themeStyle.value = 'atelier'; themePalette.value = 'default'; motionMode.value = 'system'; reducedGlass.value = false; glassMode.value = 'light'; glassTint.value = 35; atmosphereTint.value = 35; readingFont.value = 'sans'; readingDensity.value = 'comfortable' }
    finally { reading = false }
    storedUiLocale = isUiLocale(locale) ? locale : undefined
    applyUiLocale(storedUiLocale)
    return true
  }
  function apply() {
    clearTimeout(daylightTimer)
    daylightTimer = undefined
    const followsDaylight = themeMode.value === 'daylight' && themeStyle.value === 'terraria'
    const selected = themeMode.value
    const now = new Date()
    const palette = followsDaylight ? terrariaDaylightTheme(now)
      : selected === 'dark' || selected === 'light' ? selected : dark.matches ? 'dark' : 'light'
    if (followsDaylight) {
      daylightTimer = setTimeout(apply, terrariaDaylightRefreshMs(now))
    }
    applyingTheme = true
    if (theme.value !== palette) applyTheme(palette)
    applyingTheme = false
    const root = document.documentElement
    const reduced = String(motionMode.value === 'reduce' || motionMode.value === 'system' && reduce.matches)
    const motionChanged = root.dataset.motion !== motionMode.value || root.dataset.reducedMotion !== reduced
    if (root.dataset.themeStyle !== themeStyle.value) root.dataset.themeStyle = themeStyle.value
    const nextPalette = themeStyle.value === 'atelier' && themePalette.value === 'yozakura' ? 'yozakura' : ''
    if ((root.dataset.themePalette || '') !== nextPalette) {
      if (nextPalette) root.dataset.themePalette = nextPalette
      else delete root.dataset.themePalette
    }
    if (motionChanged) {
      root.dataset.motion = motionMode.value
      root.dataset.reducedMotion = reduced
    }
    const userLowEffects = reducedGlass.value || contrast.matches || transparency.matches || forcedColors.matches
    const lowGlass = themeStyle.value !== 'atelier' || userLowEffects
    if (root.dataset.reducedGlass !== String(lowGlass)) root.dataset.reducedGlass = String(lowGlass)
    const effects = userLowEffects ? 'low' : 'full'
    if (root.dataset.fluidEffects !== effects) root.dataset.fluidEffects = effects
    effectiveGlassMode.value = lowGlass ? 'light' : glassMode.value
    if (root.dataset.glassMaterial !== effectiveGlassMode.value) root.dataset.glassMaterial = effectiveGlassMode.value
    root.style.setProperty('--glass-tint', String(glassTint.value / 100))
    root.style.setProperty('--atmosphere-tint', String(atmosphereTint.value / 100))
    if (readingFont.value === 'sans') delete root.dataset.readingFont
    else if (root.dataset.readingFont !== readingFont.value) root.dataset.readingFont = readingFont.value
    if (readingDensity.value === 'comfortable') delete root.dataset.readingDensity
    else if (root.dataset.readingDensity !== readingDensity.value) root.dataset.readingDensity = readingDensity.value
    syncThemeTokenPack(root)
    if (motionChanged) window.dispatchEvent(new Event('atelier:motion-preference'))
    return loadThemeStyle()
  }
  read(preview)
  const appearanceReady = apply()
  watch([themeMode, themeStyle, themePalette, motionMode, reducedGlass, glassMode, readingFont, readingDensity], () => { if (!reading) { save(); apply() } }, { flush: 'sync' })
  // Tint previews coalesce CSS updates per frame and debounce storage writes to keep slider dragging lockstep smooth.
  watch(glassTint, () => {
    if (reading) return
    if (!tintFrame) tintFrame = requestAnimationFrame(() => {
      tintFrame = 0
      document.documentElement.style.setProperty('--glass-tint', String(glassTint.value / 100))
    })
    save(180)
  }, { flush: 'sync' })
  watch(atmosphereTint, () => {
    if (reading) return
    if (!atmosphereFrame) atmosphereFrame = requestAnimationFrame(() => {
      atmosphereFrame = 0
      document.documentElement.style.setProperty('--atmosphere-tint', String(atmosphereTint.value / 100))
    })
    save(180)
  }, { flush: 'sync' })
  // Existing sun/moon controls are an explicit choice and cancel system-following.
  watch(theme, value => { if (!applyingTheme) themeMode.value = value }, { flush: 'sync' })
  for (const query of [dark, reduce, contrast, transparency, forcedColors]) query.addEventListener('change', apply)
  function syncAppearance() {
    // Optimistic cache notifications and an older acknowledgement must not
    // displace a more recent preview. Re-read merged fields once it settles.
    if (preview && profileWriteStatus().blocked) return
    preview = undefined
    if (!appearanceWriter.holdsPreview() && read()) apply()
  }
  watch(appearanceWriter.state, state => {
    if (state === 'idle') lastAppearance = undefined
    if (state === 'idle' || state === 'saved') syncAppearance()
  })
  function resumeDaylight() {
    if (!document.hidden && themeStyle.value === 'terraria' && themeMode.value === 'daylight') apply()
  }
  document.addEventListener('visibilitychange', resumeDaylight)
  window.addEventListener('focus', resumeDaylight)
  subscribeProfileKey(KEY, syncAppearance)
  subscribeProfileKey(THEME_SETTING.key, syncAppearance)
  window.addEventListener('huiyu:profile-sync-complete', syncAppearance)
  return appearanceReady
}

export function setUiLocale(value: unknown): void {
  if (!isUiLocale(value)) return
  const previous = uiLocale.value
  if (value === previous && value === storedUiLocale) return
  storedUiLocale = value
  save()
  if (value === previous) {
    applyUiLocale(value)
    return
  }
  const routeKey = currentRouteName?.()
  const commit = async () => {
    if (value !== 'zh-CN') {
      await Promise.race([
        Promise.allSettled([
          preloadLocaleBook(shellText, value),
          preloadDataDisplay(value),
          routeKey ? preloadRouteLocales(routeKey, value) : Promise.resolve(),
        ]),
        new Promise<void>(resolve => setTimeout(resolve, 140)),
      ])
    }
    applyUiLocale(value)
  }
  void import('./useLocaleTravel')
    .then(({ runLocaleTravel }) => runLocaleTravel(previous, value, commit))
    .catch(() => { void commit() })
}

export function useDesktopPreferences() {
  return {
    themeMode: readonly(themeMode), themeStyle: readonly(themeStyle), themePalette: readonly(themePalette), motionMode: readonly(motionMode), reducedGlass: readonly(reducedGlass),
    glassMode: readonly(glassMode), effectiveGlassMode: readonly(effectiveGlassMode), glassTint: readonly(glassTint),
    atmosphereTint: readonly(atmosphereTint), readingFont: readonly(readingFont), readingDensity: readonly(readingDensity),
    setGlassMode(value: GlassMode) { glassMode.value = value === 'liquid' ? 'liquid' : 'light' },
    setGlassTint(value: number) { glassTint.value = normalizedGlassTint(value) },
    setAtmosphereTint(value: number) { atmosphereTint.value = normalizedTint(value) },
    setReadingFont(value: ReadingFont) { readingFont.value = readReadingFont(value) },
    setReadingDensity(value: ReadingDensity) { readingDensity.value = readReadingDensity(value) },
    resetReadingTypography() {
      readingFont.value = 'sans'
      readingDensity.value = 'comfortable'
    },
    /** Preview a validated, optional JSON pack. No implicit persistence or import. */
    setThemeTokenPack(input: unknown) {
      customTokenPack = input === null ? null : parseThemeTokenPack(input)
      if (initialized) syncThemeTokenPack(document.documentElement)
    },
    setThemeMode(value: ThemeMode) { themeMode.value = value },
    setThemeStyle(value: ThemeStyle, origin?: HTMLElement | null) {
      const next = readThemeStyle(value)
      if (themeStyle.value === next) return
      runThemeReveal(origin, async () => {
        themeStyle.value = next
        await loadThemeStyle()
      })
    },
    setThemePalette(value: ThemePalette, origin?: HTMLElement | null) {
      const next: ThemePalette = value === 'yozakura' ? 'yozakura' : 'default'
      if (themePalette.value === next) return
      runThemeReveal(origin, () => { themePalette.value = next })
    },
    setMotionMode(value: MotionMode) { motionMode.value = value },
    setReducedGlass(value: boolean) { reducedGlass.value = value },
  }
}

function usableFocus(element: HTMLElement | null): element is HTMLElement {
  return !!element?.isConnected && !element.closest('[inert], [hidden], [aria-hidden="true"], [data-hidden="true"]')
    && !element.matches(':disabled') && element.getClientRects().length > 0
    && getComputedStyle(element).visibility !== 'hidden'
}

/** A menu entry may unmount while the appearance panel loads or closes. */
export function appearanceFocusOrigin(trigger: HTMLElement | null) {
  // F1 can start with body focused. It has a box, but cannot receive return focus.
  return trigger !== document.body && trigger !== document.documentElement && usableFocus(trigger) ? trigger : [...document.querySelectorAll<HTMLElement>(
    '.nav-more-trigger, .nav-menu-toggle, .companion-settings-btn, .orbit-settings-trigger, .appearance-button',
  )].find(usableFocus) ?? null
}

export function desktopShortcutAllowed(event: KeyboardEvent) {
  return !event.defaultPrevented && !event.isComposing && event.keyCode !== 229 && !event.altKey && !event.metaKey
}

/** Installs local document shortcuts; never registers operating-system hotkeys. */
export function installDesktopInteraction(router: Router, actionFeedback = false) {
  currentRouteName = () => typeof router.currentRoute.value.name === 'string' ? router.currentRoute.value.name : undefined
  const remembered = new Map<string, { element: WeakRef<HTMLElement>; id: string }>()
  const stopFeedback = actionFeedback ? installActionPressFeedback() : undefined
  let keyboardNavigation = false, disposed = false, focusRevision = 0
  let focusFrame: number | undefined
  function cancelPendingFocus() {
    focusRevision++
    if (focusFrame !== undefined) cancelAnimationFrame(focusFrame)
    focusFrame = undefined
  }
  const main = () => document.getElementById('main') ?? document.querySelector<HTMLElement>('.companion-chat-body,.companion-conversation') ?? document.querySelector<HTMLElement>('main')
  const nav = () => document.querySelector<HTMLElement>('.companion-orbit') || [...document.querySelectorAll<HTMLElement>('nav[data-main-navigation], .control-rail, .control-mobile-nav, .companion-toolbar, .companion-chat-titlebar, .companion-desktop-float')].find(usableFocus)
  const modalOpen = () => [...document.querySelectorAll<HTMLElement>('dialog[open], [aria-modal="true"]')].some(usableFocus)
  function remember(event: FocusEvent) {
    const element = event.target
    if (element instanceof HTMLElement && main()?.contains(element)) remembered.set(router.currentRoute.value.path, { element: new WeakRef(element), id: element.id })
  }
  function visibleFocusBox(element: HTMLElement) {
    const box = element.getBoundingClientRect()
    const x = box.left + box.width / 2, y = box.top + box.height / 2
    if (!box.width || !box.height || x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) return
    if (element.contains(document.elementFromPoint(x, y)) && element.checkVisibility?.({ checkOpacity: true }) !== false) return box
  }
  // Only F6 returns to the viewport the user is reading. After a long scroll,
  // focusing an offscreen heading with preventScroll sends the next Tab to the top.
  function readingTarget(content: HTMLElement, saved: HTMLElement) {
    if (saved !== content && visibleFocusBox(saved)) return saved
    const headings = 'h1,h2,h3,[role="heading"]'
    let oversized: HTMLElement | undefined
    for (const item of content.querySelectorAll<HTMLElement>(`${headings},a[href],button,input,select,textarea,summary,[tabindex="0"]`)) {
      const box = visibleFocusBox(item)
      if (!box || !usableFocus(item) || (item.tabIndex < 0 && !item.matches(headings))) continue
      if (box.width <= innerWidth && box.height <= innerHeight) return item
      oversized ??= item
    }
    return oversized ?? saved
  }
  function contentFocus(fromNav = false) {
    const content = main()
    if (!content) return
    const saved = remembered.get(router.currentRoute.value.path)
    const previous = saved?.element.deref() ?? null
    const candidate = usableFocus(previous) ? previous : saved?.id ? document.getElementById(saved.id) : null
    const heading = [...content.querySelectorAll<HTMLElement>('h1')].reverse().find(usableFocus)
    const preferred = candidate && content.contains(candidate) && usableFocus(candidate) ? candidate : heading || content
    const target = fromNav && content.id === 'main' ? readingTarget(content, preferred) : preferred
    if (!target.matches('a[href],button,input,select,textarea,summary,[tabindex]')) target.tabIndex = -1
    target.focus({ preventScroll: true })
  }
  function keydown(event: KeyboardEvent) {
    // Ordinary typing and local navigation do not need a document-wide modal scan.
    if (event.key !== 'F1' && event.key !== 'F6' && event.key !== 'Enter') return
    if (event.ctrlKey || !desktopShortcutAllowed(event) || modalOpen()) return
    if (event.key === 'F1' && !event.shiftKey) {
      if (!nav()) return
      event.preventDefault(); window.dispatchEvent(new Event('atelier:keyboard-help')); return
    }
    if (event.key === 'F6') {
      const navigation = nav()
      if (!navigation || !main()) return
      event.preventDefault()
      if (navigation.contains(document.activeElement) || document.activeElement?.closest('.nav-more-menu')) contentFocus(true)
      else {
        const active = navigation.querySelector<HTMLElement>('[aria-current]')
        const toggle = navigation.querySelector<HTMLElement>('.nav-menu-toggle')
        const brand = [...navigation.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), [tabindex="0"]')].find(usableFocus)
        ;(usableFocus(active) ? active : usableFocus(toggle) ? toggle : brand)?.focus({ preventScroll: true })
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && event.target instanceof Element) {
      const anchor = event.target.closest('a[href]')
      keyboardNavigation = !!(anchor && (nav()?.contains(anchor) || anchor.closest('.nav-more-menu,[data-route-focus]')))
    }
  }
  function pointerdown() { keyboardNavigation = false; cancelPendingFocus() }
  const removeAfter = router.afterEach(async (to, from, failure) => {
    const restore = keyboardNavigation; keyboardNavigation = false
    cancelPendingFocus()
    const revision = focusRevision
    // Same-page anchors and selection changes keep their local focus owner.
    if (disposed || failure || !restore || to.path === from.path) return
    await nextTick()
    if (disposed || revision !== focusRevision) return
    focusFrame = requestAnimationFrame(() => {
      if (disposed || revision !== focusRevision) return
      focusFrame = undefined
      if (!modalOpen()) contentFocus()
    })
  })
  document.addEventListener('focusin', remember)
  document.addEventListener('keydown', keydown)
  document.addEventListener('pointerdown', pointerdown)
  return () => {
    disposed = true
    cancelPendingFocus()
    remembered.clear()
    removeAfter()
    document.removeEventListener('focusin', remember)
    document.removeEventListener('keydown', keydown)
    document.removeEventListener('pointerdown', pointerdown)
    stopFeedback?.()
  }
}
