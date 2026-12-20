import { shotVideoLabelsText as t } from '@/i18n/shotVideoLabels'
import type * as Contract from '@/api/studioVideoApi'

// Option values and receipt fields remain protocol IDs; only the labels follow UI language.
export const videoModes = {
  get 'first-last'() { return t('modeFirstLast') },
  get 'first'() { return t('modeFirst') },
  get 'dialogue'() { return t('modeDialogue') },
} satisfies Record<keyof typeof Contract.videoModes, string>
export const videoCameras = {
  get 'fixed'() { return t('cameraFixed') },
  get 'push'() { return t('cameraPush') },
  get 'pull'() { return t('cameraPull') },
  get 'pan'() { return t('cameraPan') },
  get 'track'() { return t('cameraTrack') },
} satisfies Record<keyof typeof Contract.videoCameras, string>
export const videoMotions = {
  get 'low'() { return t('motionLow') },
  get 'medium'() { return t('motionMedium') },
  get 'high'() { return t('motionHigh') },
} satisfies Record<keyof typeof Contract.videoMotions, string>
export const videoQualities = {
  get 'fast'() { return t('qualityFast') },
  get 'standard'() { return t('qualityStandard') },
  get 'quality'() { return t('qualityQuality') },
} satisfies Record<keyof typeof Contract.videoQualities, string>
export const runStatuses = {
  get 'queued'() { return t('statusQueued') },
  get 'running'() { return t('statusRunning') },
  get 'succeeded'() { return t('statusSucceeded') },
  get 'failed'() { return t('statusFailed') },
  get 'cancelled'() { return t('statusCancelled') },
  get 'interrupted'() { return t('statusInterrupted') },
} satisfies Record<keyof typeof Contract.runStatuses, string>
