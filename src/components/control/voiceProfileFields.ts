import type { UiFormSchema } from '../../../types/uiSchema.ts'

/** Existing per-character keys still bind to the control service's voice refs. */
export function voiceProfileFieldSchema(character: 'nene' | 'natsume'): UiFormSchema {
  const prefix = character === 'nene' ? 'v-nene' : 'v-nat'
  const name = character === 'nene' ? '宁宁' : '夏目'
  return [
    { key: 'reference', id: `${prefix}-ref`, kind: 'text', label: `${name}参考音频路径`, defaultValue: '', placeholder: '参考音频路径' },
    { key: 'prompt', id: `${prefix}-prompt`, kind: 'text', label: `${name}提示文本（日文）`, defaultValue: '', placeholder: '提示文本（日文）' },
    {
      key: 'weights', kind: 'group', label: '模型权重路径（.ckpt / .pth / .safetensors）', collapsible: true,
      visibleWhen: [{ key: 'engine', oneOf: ['voxcpm2', 'gpt-sovits-native'] }],
      fields: [
        {
          key: 'lora', id: `${prefix}-lora`, kind: 'text', label: `${name} LoRA 权重路径`, defaultValue: '',
          placeholder: 'lora_weights.safetensors 路径', visibleWhen: [{ key: 'engine', equals: 'voxcpm2' }],
        },
        {
          key: 'gpt', id: `${prefix}-gpt`, kind: 'text', label: `${name} GPT 权重路径`, defaultValue: '',
          placeholder: '.ckpt 路径', visibleWhen: [{ key: 'engine', equals: 'gpt-sovits-native' }],
        },
        {
          key: 'sovits', id: `${prefix}-sovits`, kind: 'text', label: `${name} SoVITS 权重路径`, defaultValue: '',
          placeholder: '.pth 路径', visibleWhen: [{ key: 'engine', equals: 'gpt-sovits-native' }],
        },
      ],
    },
  ]
}
