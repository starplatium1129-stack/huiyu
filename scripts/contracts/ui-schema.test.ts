import assert from 'node:assert/strict'
import test from 'node:test'
import { fillUiFormDefaults, isUiFieldVisible, isUiFormSchema, uiFieldError } from '../../src/components/schema-ui/schemaForm.ts'
import { voiceProfileFieldSchema } from '../../src/components/control/voiceProfileFields.ts'
import type { UiField, UiFormSchema } from '../../types/uiSchema.ts'

const schema = [
  { kind: 'number', key: 'seed', label: '种子', min: 0, max: 8, step: 1, defaultValue: 1 },
  { kind: 'group', key: 'extras', label: '高级选项', collapsible: true, fields: [
    { kind: 'slider', key: 'strength', label: '力度', min: 0.1, max: 1, step: 0.1, defaultValue: 0.3 },
    { kind: 'toggle', key: 'safe', label: '安全', defaultValue: true },
    { kind: 'select', key: 'size', label: '尺寸', defaultValue: 512, options: [{ value: 512, label: '512' }, { value: 1024, label: '1024' }] },
    { kind: 'textarea', key: 'prompt', label: '提示词', defaultValue: '', maxLength: 20 },
    { kind: 'text', key: 'title', label: '名称', defaultValue: '', visibleWhen: [{ key: 'safe', equals: true }] },
    { kind: 'segmented', key: 'mode', label: '模式', defaultValue: '', options: [{ value: '', label: '自动' }] },
    { kind: 'chips', key: 'styles', label: '风格', defaultValue: ['wash'], maxSelected: 1,
      options: [{ value: 'wash', label: '水洗' }, { value: 'ink', label: '水墨' }, { value: 'sketch', label: '草稿', disabled: true }] },
  ] },
] as const satisfies UiFormSchema

test('schema admits all supported field kinds and rejects malformed ranges, references and duplicate keys', () => {
  assert.equal(isUiFormSchema(schema), true)
  assert.equal(isUiFormSchema([{ ...schema[0], max: Number.POSITIVE_INFINITY }]), false)
  assert.equal(isUiFormSchema([{ ...schema[0], step: 0 }]), false)
  assert.equal(isUiFormSchema([{ ...schema[0], defaultValue: 9 }]), false)
  assert.equal(isUiFormSchema([schema[0], { ...schema[1], fields: [schema[0]] }]), false)
  assert.equal(isUiFormSchema([{ ...schema[0], key: 'constructor' }]), false)
  assert.equal(isUiFormSchema([{ ...schema[0], visibleWhen: [{ key: 'mode', oneOf: [] }] }]), false)
  const sizeField = schema[1].fields[2]
  assert.equal(isUiFormSchema([{ ...sizeField, options: [...sizeField.options, { value: '512', label: '重复' }] }]), false)
})

test('visibleWhen uses strict equality, supports alternatives, and requires every rule', () => {
  const conditions = [{ key: 'enabled', equals: true }, { key: 'engine', oneOf: ['local', 'remote'] }] as const
  assert.equal(isUiFieldVisible(conditions, { enabled: true, engine: 'local' }), true)
  assert.equal(isUiFieldVisible(conditions, { enabled: true, engine: 'remote' }), true)
  assert.equal(isUiFieldVisible(conditions, { enabled: 'true', engine: 'local' }), false)
  assert.equal(isUiFieldVisible(conditions, { enabled: true }), false)
  assert.equal(isUiFieldVisible(conditions, { enabled: true, engine: 'other' }), false)
  assert.equal(isUiFieldVisible(conditions, Object.create({ enabled: true, engine: 'local' })), false)
})

test('missing model values are filled without erasing explicit edits or mutating defaults', () => {
  const given = { seed: 0, safe: false, prompt: '', other: 'preserve' }
  const values = fillUiFormDefaults(schema, given)
  assert.equal(values.seed, 0)
  assert.equal(values.safe, false)
  assert.equal(values.prompt, '')
  assert.equal(values.size, 512)
  assert.equal(values.other, 'preserve')
  assert.deepEqual(values.styles, ['wash'])
  assert.equal('styles' in given, false)
  assert.notEqual(values.styles, schema[1].fields[6].defaultValue)
  // Fallback rendering does not silently overwrite an invalid user payload.
  assert.equal(fillUiFormDefaults(schema, { seed: 9 }).seed, 9)
})

test('field edits reject NaN, overflow, off-step values, disabled options and excess chips', () => {
  const [strength, , size, prompt, , , styles] = schema[1].fields as readonly UiField[]
  assert.equal(uiFieldError(strength, 0.3), undefined)
  assert.equal(uiFieldError(strength, 0.1 + 0.2), undefined)
  assert.ok(uiFieldError(strength, 0.31))
  assert.ok(uiFieldError(strength, 1.1))
  assert.ok(uiFieldError(strength, NaN))
  assert.ok(uiFieldError(schema[0], '5'))
  assert.ok(uiFieldError(size, '512'))
  assert.equal(uiFieldError(size, 512), undefined)
  assert.ok(uiFieldError(prompt, 'x'.repeat(21)))
  assert.ok(uiFieldError(styles, ['wash', 'ink']))
  assert.ok(uiFieldError(styles, ['wash', 'wash']))
  assert.ok(uiFieldError(styles, ['sketch']))
  assert.equal(uiFieldError(styles, []), undefined)
})

test('both control voice cards retain their field IDs and show only active engine weights', () => {
  for (const [character, prefix] of [['nene', 'v-nene'], ['natsume', 'v-nat']] as const) {
    const rows = voiceProfileFieldSchema(character)
    assert.ok(isUiFormSchema(rows))
    assert.deepEqual(rows.slice(0, 2).map(row => row.kind !== 'group' && row.id), [`${prefix}-ref`, `${prefix}-prompt`])
    const group = rows[2]
    if (group.kind !== 'group') throw new Error('voice weights group missing')
    assert.ok(group.collapsible)
    assert.equal(isUiFieldVisible(group.visibleWhen, { engine: 'system' }), false)
    const weightIds = (engine: string) => group.fields.filter(field => isUiFieldVisible(field.visibleWhen, { engine })).map(field => field.id)
    assert.deepEqual(weightIds('voxcpm2'), [`${prefix}-lora`])
    assert.deepEqual(weightIds('gpt-sovits-native'), [`${prefix}-gpt`, `${prefix}-sovits`])
    assert.equal(fillUiFormDefaults(rows, { gpt: 'retained' }).gpt, 'retained')
  }
})
