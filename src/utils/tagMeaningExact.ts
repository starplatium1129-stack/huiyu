import {
  tagGlossaryExactZh,
  tTagGlossaryExact,
  type TagGlossaryExactKey,
} from '../i18n/tagGlossaryExact.ts'

export function lookupExactTagMeaning(key: string): string | undefined {
  if (!Object.hasOwn(tagGlossaryExactZh, key)) return undefined
  return tTagGlossaryExact(key as TagGlossaryExactKey)
}
