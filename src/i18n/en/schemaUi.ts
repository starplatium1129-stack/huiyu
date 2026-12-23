import type { SchemaUiMessageKey } from '../schemaUi'

export default {
  stepWaiting: 'Pending',
  stepRunning: 'Running',
  stepSucceeded: 'Done',
  stepFailed: 'Failed',
  stepCancelled: 'Cancelled',
  confirmAction: 'Confirm',
  cancel: 'Cancel',
  progressAria: 'Execution progress',
  running: 'Running…',
  stopAction: 'Stop',
  retry: 'Retry',
  invalidSchema: 'Invalid form schema. Current settings were not changed.',

  errInvalidNumber: 'Enter a valid number.',
  errNumberRange: 'Enter a number between {min} and {max}.',
  errNumberStep: 'Use a step increment of {step}.',
  errInvalidBoolean: 'Select on or off.',
  errInvalidText: 'Enter text.',
  errMaxLength: 'Enter at most {maxLength} characters.',
  errInvalidOption: 'Select an available option.',
  errInvalidChips: 'Select unique available options.',
  errMaxSelected: 'Select at most {maxSelected} items.',
} satisfies Readonly<Record<SchemaUiMessageKey, string>>
