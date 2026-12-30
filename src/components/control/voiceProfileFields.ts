import { voiceProfileFieldsText } from '@/i18n/voiceProfileFields'
import type { UiFormSchema } from '../../../types/uiSchema.ts'

/** Existing per-character keys still bind to the control service's voice refs. */
export function voiceProfileFieldSchema(character: 'nene' | 'natsume'): UiFormSchema {
  const prefix = character === 'nene' ? 'v-nene' : 'v-nat'
  const name = character === 'nene' ? voiceProfileFieldsText('nene') : voiceProfileFieldsText('natsume')
  return [
    { key: 'reference', id: `${prefix}-ref`, kind: 'text', label: voiceProfileFieldsText('reference', { name }), defaultValue: '', placeholder: voiceProfileFieldsText('referenceHint') },
    { key: 'prompt', id: `${prefix}-prompt`, kind: 'text', label: voiceProfileFieldsText('prompt', { name }), defaultValue: '', placeholder: voiceProfileFieldsText('promptHint') },
    {
      key: 'weights', kind: 'group', label: voiceProfileFieldsText('weights'), collapsible: true,
      visibleWhen: [{ key: 'engine', equals: 'voxcpm2' }],
      fields: [
        {
          key: 'lora', id: `${prefix}-lora`, kind: 'text', label: voiceProfileFieldsText('lora', { name }), defaultValue: '',
          placeholder: voiceProfileFieldsText('loraHint'), visibleWhen: [{ key: 'engine', equals: 'voxcpm2' }],
        },
      ],
    },
  ]
}
