import { glossaryMeaning, type TagMeaningResult } from './tagGlossary.mts'
import { suppliedTagMeaning } from './tagMeaningLabel.ts'

export type { TagMeaningResult } from './tagGlossary.mts'

/** Synchronous API for the offline coverage tools and callers that have a label.
 * The UI already checks its catalogue labels before loading the glossary. */
export function resolveTagMeaning(tag: string, catalogLabel = ''): TagMeaningResult {
  const supplied = suppliedTagMeaning(catalogLabel)
  return supplied ? { meaning: supplied, coverage: /[\u4e00-\u9fa5]/.test(supplied) ? 'full' : 'english' }
    : glossaryMeaning(tag)
}

export function tagMeaning(tag: string, catalogLabel = ''): string {
  return resolveTagMeaning(tag, catalogLabel).meaning
}
