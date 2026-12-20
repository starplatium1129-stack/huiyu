// Keep immutable event parameters while translating at render time, including after a locale chunk loads.
// Backend error strings remain opaque; they are never interpreted as translation keys.
import { computed, shallowRef } from 'vue'

export type ChatUiFeedback = string | (() => string)

export function deferredChatText<Key extends string>(translate: (key: Key, values?: Readonly<Record<string, string | number>>) => string) {
  return (key: Key, values?: Readonly<Record<string, string | number>>): (() => string) => () => translate(key, values)
}

export function useChatUiFeedback(initial: ChatUiFeedback = '') {
  const source = shallowRef<ChatUiFeedback>(initial)
  const text = computed({
    get: (): string => typeof source.value === 'function' ? source.value() : source.value,
    set: (value: ChatUiFeedback) => { source.value = value },
  })
  return text
}
