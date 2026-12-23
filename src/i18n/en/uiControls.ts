import type { UiControlsMessageKey } from '../uiControls'

export default {
  copying: 'Copying',
  copied: 'Copied',
  retryCopy: 'Retry copy',
  copyIncomplete: 'Copy failed. Please retry.',
  copyAria: '{feedback}: {label}',

  closeDialog: 'Close dialog',

  saving: 'Saving',
  saved: 'Saved',

  dlPhaseDefault: 'In progress',
  dlActionDefault: 'Download',
  dlRetryDefault: 'Retry download',
  dlCancelHintDefault: 'Click to cancel',
  dlCompleteDefault: 'Saved & verified',
  dlCompleteActionDefault: 'Download again',
  dlSizeSuffix: ' ({size})',
  dlAriaCancel: 'Cancel {label}; {phase}, {percent}%',
  dlAriaProgress: '{label}: {phase}',

  sendMessage: 'Send message',
  stopReplyOrVoice: 'Stop reply or voice',

  compareBeforeDefault: 'Original',
  compareAfterDefault: 'Upscaled',
  compareGroupAria: 'Compare {before} and {after}',
  compareValueText: 'Split at {value}%: {before} vs. {after}',
  compareSliderAria: 'Image comparison slider. Use arrow keys to adjust, Home and End to view one side.',
  compareRetry: 'Reload {label}',
  compareLoadFailed: 'Unable to load {label}',
  compareLoading: 'Loading {label}…',
  compareNoImage: 'No image available for {label}',

  previewUnavailable: 'Preview unavailable',
} satisfies Readonly<Record<UiControlsMessageKey, string>>
