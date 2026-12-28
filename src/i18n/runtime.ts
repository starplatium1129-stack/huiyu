import { readonly, shallowRef } from 'vue'
import { DEFAULT_UI_LOCALE, isUiLocale, type UiLocale } from './locales.ts'

const initialLocale = typeof document !== 'undefined' ? document.documentElement.lang : undefined
const currentLocale = shallowRef(isUiLocale(initialLocale) ? initialLocale : DEFAULT_UI_LOCALE)
export const uiLocale = readonly(currentLocale)
// An unavailable chunk should not be fetched on every render. A fresh selection can retry it.
let selection = 0

/** Apply the appearance setting (or its safe fallback) without writing storage. */
export function applyUiLocale(value: unknown): void {
  const locale = isUiLocale(value) ? value : DEFAULT_UI_LOCALE
  if (currentLocale.value !== locale) selection++
  currentLocale.value = locale
  if (typeof document !== 'undefined' && document.documentElement.lang !== locale) document.documentElement.lang = locale
  if (typeof window !== 'undefined') {
    const tauri = (window as { __TAURI__?: { core?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } } }).__TAURI__
    if (tauri?.core?.invoke) {
      void tauri.core.invoke('set_ui_locale', { locale }).catch(() => {})
    } else {
      const blood = (window as { __HUIYU_BLOOD_SHELL__?: { invoke?: (cmd: string, extra?: Record<string, unknown>) => Promise<unknown> } }).__HUIYU_BLOOD_SHELL__
      if (blood?.invoke) {
        void blood.invoke('set_ui_locale', { locale }).catch(() => {})
      }
    }
  }
}

type Message = readonly [zhCN: string, en?: string, ja?: string]
type Values = Readonly<Record<string, string | number>>
const messageIndex = { 'zh-CN': 0, en: 1, ja: 2 } as const

function format(message: string, values?: Values): string {
  return values ? message.replace(/\{(\w+)\}/g, (match, name: string) => Object.hasOwn(values, name) ? String(values[name]) : match) : message
}

/** Existing three-language books remain synchronous and keep their semantic key union. */
export function createTranslator<const Book extends Record<string, Message>>(book: Book) {
  return (key: keyof Book, values?: Values): string => {
    const entry = book[key]
    return format(entry[messageIndex[currentLocale.value]] || entry[0], values)
  }
}

type LazyLocale = Exclude<UiLocale, 'zh-CN'>
type Messages<Key extends string> = Readonly<Record<Key, string>>
type LoadedModule<Key extends string> = { default: Messages<Key> } | { default: { default: Messages<Key> } }
type Loaders<Key extends string> = Readonly<Record<LazyLocale, () => Promise<LoadedModule<Key>>>>
type Loaded<Key extends string> = { messages: Messages<Key> } | { failedSelection: number }
type LocalePreloader = (locale?: UiLocale) => Promise<void>
const preloaders = new WeakMap<object, LocalePreloader>()

export function preloadLocaleBook(book: object, locale?: UiLocale): Promise<void> {
  return preloaders.get(book)?.(locale) ?? Promise.resolve()
}

export function preloadLocaleBooks(books: readonly object[], locale: UiLocale = currentLocale.value): Promise<void> {
  if (locale === 'zh-CN' || !books.length) return Promise.resolve()
  return Promise.allSettled(books.map(book => preloadLocaleBook(book, locale))).then(() => undefined)
}

type RouteLocalePreloader = (locale: UiLocale) => Promise<void>
const routePreloaders = new Map<string, RouteLocalePreloader[]>()

/** Register lazy locale book preloading for a route name/key without bundling catalogs eagerly. */
export function registerRouteLocalePreloader(routeKey: string, loader: RouteLocalePreloader): () => void {
  const list = routePreloaders.get(routeKey)
  if (list) list.push(loader)
  else routePreloaders.set(routeKey, [loader])
  return () => {
    const active = routePreloaders.get(routeKey)
    if (!active) return
    const idx = active.indexOf(loader)
    if (idx >= 0) active.splice(idx, 1)
    if (!active.length) routePreloaders.delete(routeKey)
  }
}

/** Fire registered locale preloaders for a route; safe no-op for zh-CN or unregistered routes. */
export function preloadRouteLocales(routeKey: string, locale: UiLocale = currentLocale.value): Promise<void> {
  if (locale === 'zh-CN') return Promise.resolve()
  const list = routePreloaders.get(routeKey)
  if (!list?.length) return Promise.resolve()
  return Promise.allSettled(list.map(loader => loader(locale))).then(() => undefined)
}

const INTL_CACHE_LIMIT = 24
function cachedIntl<T>(cache: Map<string, T>, key: string, create: () => T): T {
  const existing = cache.get(key)
  if (existing) return existing
  const value = create()
  if (cache.size >= INTL_CACHE_LIMIT) cache.delete(cache.keys().next().value!)
  cache.set(key, value)
  return value
}
const pluralRulesCache = new Map<string, Intl.PluralRules>()
const numberFormatCache = new Map<string, Intl.NumberFormat>()
const dateFormatCache = new Map<string, Intl.DateTimeFormat>()

export type PluralForms = { other: string } & Partial<Record<Exclude<Intl.LDMLPluralRule, 'other'>, string>>

/** Reactive number formatting bound to the active UI locale. */
export function formatNumber(value: number, options?: Intl.NumberFormatOptions, locale: UiLocale = currentLocale.value): string {
  if (!Number.isFinite(value)) return ''
  const key = options ? `${locale}:${JSON.stringify(options)}` : locale
  return cachedIntl(numberFormatCache, key, () => new Intl.NumberFormat(locale, options)).format(value)
}

/** Reactive plural message selector using Intl.PluralRules; replaces `{count}` with localized number. */
export function formatPlural(count: number, forms: PluralForms, locale: UiLocale = currentLocale.value, values?: Values): string {
  const rule = count === 0 && forms.zero !== undefined
    ? 'zero'
    : cachedIntl(pluralRulesCache, locale, () => new Intl.PluralRules(locale)).select(count)
  const template = forms[rule] ?? forms.other
  return format(template, { ...values, count: values && Object.hasOwn(values, 'count') ? values.count : formatNumber(count, undefined, locale) })
}

/** Reactive date/time formatting; returns empty string for invalid inputs. */
export function formatDate(value: Date | number | string, options?: Intl.DateTimeFormatOptions, locale: UiLocale = currentLocale.value): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const key = options ? `${locale}:${JSON.stringify(options)}` : locale
  return cachedIntl(dateFormatCache, key, () => new Intl.DateTimeFormat(locale, options)).format(date)
}

/**
 * The Chinese source and its keys belong to the calling domain. Reading a phrase (not merely
 * importing/prefetching its component) starts the selected locale's import, at most once in
 * flight. Keep the reactive slots separate: a late EN result must never replace or invalidate JA.
 */
export function createLocaleBook<const Key extends string>(domain: string, zh: Messages<Key>, loaders: Loaders<NoInfer<Key>>) {
  const pages = { en: shallowRef<Loaded<Key>>(), ja: shallowRef<Loaded<Key>>() }
  const pending = new Map<LazyLocale, Promise<void>>()

  function load(locale: LazyLocale): Promise<void> {
    const existing = pending.get(locale)
    if (existing) return existing
    const attempt = selection
    const task = (async () => {
      let page: Loaded<Key>
      try {
        const loaded = await loaders[locale]()
        const candidate = loaded && typeof loaded === 'object' ? loaded.default : undefined
        const messages = (candidate && typeof candidate === 'object' && 'default' in candidate
          && candidate.default && typeof candidate.default === 'object'
          ? candidate.default
          : candidate) as Messages<Key> | undefined
        if (!messages || typeof messages !== 'object') throw new TypeError('Invalid locale module')
        page = { messages }
      } catch (error) {
        page = { failedSelection: attempt }
        console.warn(`[i18n] ${domain}/${locale} unavailable; using zh-CN.`, error)
      } finally {
        pending.delete(locale)
      }
      pages[locale].value = page
    })()
    pending.set(locale, task)
    return task
  }

  function preload(locale: UiLocale = currentLocale.value): Promise<void> {
    if (locale === 'zh-CN') return Promise.resolve()
    const page = pages[locale].value
    if (page && ('messages' in page || page.failedSelection === selection)) return Promise.resolve()
    return load(locale)
  }

  const translate = (key: Key, values?: Values): string => {
    const locale = currentLocale.value
    if (locale !== 'zh-CN') {
      // Access the slot even on a cold read so computed/template consumers subscribe to completion.
      const page = pages[locale].value
      if (page && 'messages' in page) {
        const text = page.messages[key]
        return format(typeof text === 'string' && text ? text : zh[key], values)
      }
      if (page?.failedSelection !== selection && !pending.has(locale)) void load(locale)
    }
    return format(zh[key], values)
  }

  preloaders.set(translate, preload)
  return translate
}
