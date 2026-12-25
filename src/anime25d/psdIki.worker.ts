import { tAnime25d } from '../i18n/anime25d'
import { applyUiLocale, preloadLocaleBook } from '../i18n/runtime'
import { buildIkiFromPsdOffscreen } from './ikiLoader'

interface PsdWorkerRequest {
  buffer: ArrayBuffer
  locale?: string
}

self.onmessage = async (event: MessageEvent<PsdWorkerRequest>) => {
  try {
    const { buffer, locale } = event.data
    if (locale) {
      applyUiLocale(locale)
      await preloadLocaleBook(tAnime25d, locale as 'zh-CN' | 'en' | 'ja')
    }
    const result = await buildIkiFromPsdOffscreen(buffer)
    self.postMessage({ ok: true, result })
  } catch (error) {
    self.postMessage({
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    })
  }
}
