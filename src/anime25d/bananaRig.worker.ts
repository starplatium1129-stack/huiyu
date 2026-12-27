import { tAnime25d } from '../i18n/anime25d'
import { applyUiLocale, preloadLocaleBook } from '../i18n/runtime'
import { importBananaRigEntries, type BananaRigFileEntry } from './bananaRigImport'

interface BananaRigWorkerRequest {
  entries: BananaRigFileEntry[]
  locale?: string
}

self.onmessage = async (event: MessageEvent<BananaRigWorkerRequest>) => {
  try {
    const { entries, locale } = event.data
    if (locale) {
      applyUiLocale(locale)
      await preloadLocaleBook(tAnime25d, locale as 'zh-CN' | 'en' | 'ja')
    }
    const result = await importBananaRigEntries(entries)
    self.postMessage({ ok: true, result })
  } catch (error) {
    self.postMessage({
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    })
  }
}
