import { buildStoreZipFromBlobs } from '../utils/zipStore.ts'

export interface GalleryExportZipRequest {
  id: number
  entries: Array<{ name: string; blob: Blob; mtimeMs: number }>
}

export type GalleryExportZipReply =
  | { id: number; blob: Blob }
  | { id: number; error: string }

const endpoint = self as unknown as {
  onmessage: (event: MessageEvent<GalleryExportZipRequest>) => void
  postMessage: (reply: GalleryExportZipReply) => void
}

endpoint.onmessage = async ({ data }) => {
  try {
    const blob = await buildStoreZipFromBlobs(
      data.entries.map(entry => ({
        name: entry.name,
        blob: entry.blob,
        mtime: new Date(entry.mtimeMs),
      })),
    )
    endpoint.postMessage({ id: data.id, blob })
  } catch (error) {
    endpoint.postMessage({
      id: data.id,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
