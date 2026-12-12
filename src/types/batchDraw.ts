import type { ArtworkCommitIdentity } from '../application/artwork/artworkSaveInput'
import type { TempResultOwner } from '../utils/tempResult'

export interface BatchDrawPlan {
  version: 1
  createdAt: number
  engine: 'sd' | 'anima'
  runtimeOwned: boolean
  backendId?: string
  owner?: TempResultOwner
  targets: BatchTargetItem[]
  jobs: BatchDrawJob[]
}

export interface BatchTargetItem {
  id: string
  title: string
  prose?: string
  subtitle?: string
  avatarUrl?: string
  kind?: 'scene' | 'character'
  characterId?: string
}

export interface BatchDrawJob {
  id: string
  requestKey: string
  taskId?: string
  sceneId: string
  sceneTitle: string
  subtitle?: string
  avatarUrl?: string
  kind?: 'scene' | 'character'
  seed: number
  variant: number
  status: 'pending' | 'running' | 'accepted' | 'unknown' | 'succeeded' | 'failed' | 'cancelled'
  error?: string
  message?: string
  historyId?: string | number
  imageId?: string
  pendingImage?: boolean
  snapshot?: Record<string, unknown>
  submitted?: boolean
  pendingCommit?: ArtworkCommitIdentity
}
