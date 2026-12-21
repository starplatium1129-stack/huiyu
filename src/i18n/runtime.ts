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
