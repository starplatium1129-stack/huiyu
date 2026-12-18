import { readonly, shallowRef } from 'vue'
import { DEFAULT_UI_LOCALE, isUiLocale } from './locales'

const initialLocale = typeof document !== 'undefined' ? document.documentElement.lang : undefined
const currentLocale = shallowRef(isUiLocale(initialLocale) ? initialLocale : DEFAULT_UI_LOCALE)
export const uiLocale = readonly(currentLocale)

/** Apply the appearance setting (or its safe fallback) without writing storage. */
export function applyUiLocale(value: unknown): void {
  const locale = isUiLocale(value) ? value : DEFAULT_UI_LOCALE
  currentLocale.value = locale
  if (typeof document !== 'undefined' && document.documentElement.lang !== locale) document.documentElement.lang = locale
}

type Message = readonly [zhCN: string, en?: string, ja?: string]
const messageIndex = { 'zh-CN': 0, en: 1, ja: 2 } as const

/** Typed semantic keys. Missing translations use the original Chinese copy. */
export function createTranslator<const Book extends Record<string, Message>>(book: Book) {
  return (key: keyof Book, values?: Readonly<Record<string, string | number>>): string => {
    const entry = book[key]
    const message = entry[messageIndex[currentLocale.value]] || entry[0]
    return values ? message.replace(/\{(\w+)\}/g, (match, name: string) => Object.hasOwn(values, name) ? String(values[name]) : match) : message
  }
}
