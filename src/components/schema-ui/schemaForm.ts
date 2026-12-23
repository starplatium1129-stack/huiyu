import type { UiField, UiFieldValue, UiFormSchema, UiFormValues, UiOption, UiScalar, UiVisibility } from '../../../types/uiSchema.ts'
import { tSchemaUi } from '../../i18n/schemaUi.ts'

const KINDS = new Set(['number', 'slider', 'select', 'toggle', 'text', 'textarea', 'segmented', 'chips'])
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/
function key(value: unknown): value is string {
  return typeof value === 'string' && SAFE_KEY.test(value) && !Object.hasOwn(Object.prototype, value)
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function scalar(value: unknown): value is UiScalar {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}
function label(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}
function optional(value: unknown, accept: (v: unknown) => boolean): boolean {
  return value === undefined || accept(value)
}
function validVisibility(value: unknown): boolean {
  return value === undefined || Array.isArray(value) && value.every(rule => object(rule) && key(rule.key)
    && (Object.hasOwn(rule, 'equals') ? scalar(rule.equals) && !Object.hasOwn(rule, 'oneOf')
      : Array.isArray(rule.oneOf) && rule.oneOf.length > 0 && rule.oneOf.every(scalar)))
}
function validOptions(value: unknown): value is readonly UiOption[] {
  if (!Array.isArray(value) || !value.length) return false
  // StudioSelect transports a number as a string key; disallow collisions.
  const seen = new Set<string>(['__studio-select-empty__'])
  return value.every(option => {
    if (!object(option) || !scalar(option.value) || typeof option.value === 'boolean'
      || !label(option.label) || !optional(option.disabled, v => typeof v === 'boolean')) return false
    const id = String(option.value)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}
function validBound(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function readFormValue(values: UiFormValues, key: string): UiFieldValue | undefined {
  return Object.hasOwn(values, key) ? values[key] : undefined
}

export function isUiFieldVisible(rules: UiVisibility | undefined, values: UiFormValues): boolean {
  return !rules || rules.every(rule => {
    const value = readFormValue(values, rule.key)
    return 'equals' in rule ? value === rule.equals : rule.oneOf.some(candidate => candidate === value)
  })
}

/** Return a display-safe error; reject instead of rounding or clamping user input. */
export function uiFieldError(field: UiField, value: unknown): string | undefined {
  switch (field.kind) {
    case 'number': case 'slider': {
      if (!validBound(value)) return tSchemaUi('errInvalidNumber')
      if (value < field.min || value > field.max) return tSchemaUi('errNumberRange', { min: field.min, max: field.max })
      const steps = (value - field.min) / field.step
      const tolerance = Math.min(1e-6, Number.EPSILON * Math.max(1, Math.abs(steps)) * 8)
      if (!Number.isFinite(steps) || Math.abs(steps - Math.round(steps)) > tolerance) return tSchemaUi('errNumberStep', { step: field.step })
      return undefined
    }
    case 'toggle':
      return typeof value === 'boolean' ? undefined : tSchemaUi('errInvalidBoolean')
    case 'text': case 'textarea':
      if (typeof value !== 'string') return tSchemaUi('errInvalidText')
      return field.maxLength !== undefined && value.length > field.maxLength ? tSchemaUi('errMaxLength', { maxLength: field.maxLength }) : undefined
    case 'segmented': case 'select':
      return field.options.some(option => option.value === value && !option.disabled) ? undefined : tSchemaUi('errInvalidOption')
    case 'chips':
      if (!Array.isArray(value) || new Set(value).size !== value.length ||
        !value.every(item => field.options.some(option => option.value === item && !option.disabled))) return tSchemaUi('errInvalidChips')
      return field.maxSelected !== undefined && value.length > field.maxSelected ? tSchemaUi('errMaxSelected', { maxSelected: field.maxSelected }) : undefined
  }
}

export function isUiFormSchema(value: unknown): value is UiFormSchema {
  if (!Array.isArray(value)) return false
  const keys = new Set<string>()
  const ids = new Set<string>()
  function base(item: unknown): item is Record<string, unknown> & { key: string } {
    if (!object(item) || !key(item.key) || keys.has(item.key) || !label(item.label) || !validVisibility(item.visibleWhen)) return false
    keys.add(item.key)
    return true
  }
  function field(item: unknown): boolean {
    if (!base(item) || typeof item.kind !== 'string' || !KINDS.has(item.kind)
      || !optional(item.id, key) || !optional(item.description, label) || !optional(item.disabled, v => typeof v === 'boolean')
      || !optional(item.badge, v => object(v) && (v.kind === 'vram' || v.kind === 'danger') && label(v.label))) return false
    if (typeof item.id === 'string') {
      if (ids.has(item.id)) return false
      ids.add(item.id)
    }
    switch (item.kind) {
      case 'number': case 'slider':
        if (!validBound(item.min) || !validBound(item.max) || item.min >= item.max
          || !validBound(item.step) || item.step <= 0 || item.step > item.max - item.min
          || !Number.isFinite((item.max - item.min) / item.step)
          || !optional(item.unit, v => typeof v === 'string')) return false
        break
      case 'text': case 'textarea':
        if (!optional(item.maxLength, nonNegativeInteger) || !optional(item.placeholder, v => typeof v === 'string')) return false
        break
      case 'select': case 'segmented': case 'chips':
        if (!validOptions(item.options) || item.kind === 'chips' && !optional(item.maxSelected, nonNegativeInteger)) return false
        break
    }
    return uiFieldError(item as unknown as UiField, item.defaultValue) === undefined
  }
  return value.every(item => {
    if (!object(item) || item.kind !== 'group') return field(item)
    return base(item) && optional(item.collapsible, v => typeof v === 'boolean')
      && optional(item.initiallyOpen, v => typeof v === 'boolean') && Array.isArray(item.fields) && item.fields.every(field)
  })
}

/** Fill missing fields only; keep disabled/hidden and future keys in the same snapshot. */
export function fillUiFormDefaults(schema: UiFormSchema, model: UiFormValues): Record<string, UiFieldValue | undefined> {
  const result = { ...model }
  for (const row of schema) {
    for (const field of row.kind === 'group' ? row.fields : [row]) {
      if (readFormValue(result, field.key) === undefined) result[field.key] = field.kind === 'chips' ? [...field.defaultValue] : field.defaultValue
    }
  }
  return result
}
