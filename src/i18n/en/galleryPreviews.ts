import type { GalleryPreviewsMessageKey } from '../galleryPreviews'

export default {
  batchPreview: "Batch artwork preview",
  artworkInfo: "Artwork details",
  batchWorks: "Batch artwork",
  closeInfo: "Close details",
  candidate: "Candidate",
  random: "Random",
  recentPreview: "Recent works preview",
  untitled: "Untitled work",
  gestureView: "Gesture viewer",
  zoomArtwork: "Zoom artwork",
  zoom: "Zoom",
  zoomHint: "Pinch or scroll to zoom · Swipe to change images",
  works: "Works",
  viewerError: "Image unavailable. Return to the original viewer to try again.",
  originalReadTimeout: "Reading the original image timed out. Try again.",
  originalReadFailed: "Could not read the original image. Try again.",
  originalSourceChanged: "The image connection changed. Load the original again.",
} satisfies Readonly<Record<GalleryPreviewsMessageKey, string>>
