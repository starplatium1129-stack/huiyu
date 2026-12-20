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
      visibleWhen: [{ key: 'engine', oneOf: ['voxcpm2', 'gpt-sovits-native'] }],
      fields: [
        {
          key: 'lora', id: `${prefix}-lora`, kind: 'text', label: voiceProfileFieldsText('lora', { name }), defaultValue: '',
          placeholder: voiceProfileFieldsText('loraHint'), visibleWhen: [{ key: 'engine', equals: 'voxcpm2' }],
        },
        {
          key: 'gpt', id: `${prefix}-gpt`, kind: 'text', label: voiceProfileFieldsText('gpt', { name }), defaultValue: '',
          placeholder: voiceProfileFieldsText('gptHint'), visibleWhen: [{ key: 'engine', equals: 'gpt-sovits-native' }],
        },
        {
          key: 'sovits', id: `${prefix}-sovits`, kind: 'text', label: voiceProfileFieldsText('sovits', { name }), defaultValue: '',
          placeholder: voiceProfileFieldsText('sovitsHint'), visibleWhen: [{ key: 'engine', equals: 'gpt-sovits-native' }],
        },
      ],
    },
  ]
}
