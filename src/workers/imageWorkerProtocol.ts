export interface CardPreviewImage { blob: Blob; width: number; height: number }
export type ImageOperation =
  | { kind: 'thumbnail'; blob: Blob; width: number; quality: number; format: 'image/jpeg' | 'image/webp'; resizeDecode?: boolean }
  | { kind: 'line-preview'; blob: Blob; width: number; height: number; inverted: boolean }
  | { kind: 'resize-drawing'; blob: Blob; width: number; height: number }

export interface ImageJob { id: number; operation: ImageOperation }
export type ImageReply = { id: number; result: CardPreviewImage | null }
