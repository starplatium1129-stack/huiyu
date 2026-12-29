import { readFileSync } from 'node:fs'
import type { Plugin } from 'vite'
import { videoPromptModes, type VideoPromptMode } from '../../types/videoPrompt.ts'

interface PromptModeScope { modes?: readonly VideoPromptMode[] }
const allowsMode = (scope: PromptModeScope, mode: VideoPromptMode) => !scope.modes || scope.modes.includes(mode)

/** Keep one authoritative JSON on disk. Only the browser build/dev server
 * sees this presentation subset; the runtime, compiler and import tools do not. */
export function studioBrowserCatalogs(): Plugin {
  return {
    name: 'studio-browser-catalogs',
    enforce: 'pre',
    transform: {
      filter: { id: /\/(?:video\/prompt-library|contracts\/video-prompts)\.json\?slot-modes$/ },
      handler(source, id) {
        if (!id.endsWith('prompt-library.json?slot-modes') && !id.endsWith('video-prompts.json?slot-modes')) return
        const { slots } = JSON.parse(source) as { slots: Record<string, PromptModeScope & { options: Record<string, PromptModeScope> }> }
        const masks = Object.fromEntries(Object.entries(slots).map(([name, slot]) => [name,
          Object.fromEntries(Object.entries(slot.options).map(([key, option]) => [key,
            videoPromptModes.reduce((bits, mode, i) =>
              allowsMode(slot, mode) && allowsMode(option, mode) ? bits | (1 << i) : bits, 0),
          ])),
        ]))
        return { code: `export default ${JSON.stringify(masks)}`, moduleType: 'js', map: null }
      },
    },
    load: {
      filter: { id: /\/(?:control\/setup-models|contracts\/setup-models|video\/prompt-library|contracts\/video-prompts|data\/popular-onboarding)\.json$/ },
      handler(id) {
        this.addWatchFile(id)
        const raw = readFileSync(id, 'utf8')
        if (id.endsWith('/control/setup-models.json') || id.endsWith('/contracts/setup-models.json')) {
          const { files } = JSON.parse(raw) as { files: { id: string; kind: string; label?: string }[] }
          return JSON.stringify({ files: files.map(({ id, kind, label }) => ({ id, kind, label })) })
        }
        if (id.endsWith('/data/popular-onboarding.json')) {
          const { characters } = JSON.parse(raw) as { characters: { id: string; portraitPending: boolean; portraitPlaceholder?: boolean }[] }
          return JSON.stringify({ characters: characters.filter(c => c.portraitPending)
            .map(({ id, portraitPending, portraitPlaceholder }) => ({ id, portraitPending, portraitPlaceholder })) })
        }
        // The UI displays Chinese sentences. English model prompts are compiled by Rust.
        const library = JSON.parse(raw)
        const choices = (values: Record<string, { en?: string }>) =>
          Object.fromEntries(Object.entries(values).map(([id, { en: _en, ...shown }]) => [id, shown]))
        for (const slot of Object.values<{ options: Record<string, { en?: string }> }>(library.slots)) slot.options = choices(slot.options)
        library.music = choices(library.music)
        library.sounds = choices(library.sounds)
        return JSON.stringify(library)
      },
    },
  }
}
