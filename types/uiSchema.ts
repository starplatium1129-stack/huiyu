/** Data-only UI contract. It contains no component names, callbacks or markup. */
export type UiScalar = string | number | boolean
export type UiFieldValue = UiScalar | readonly (string | number)[]
export type UiFormValues = Readonly<Record<string, UiFieldValue | undefined>>

export type UiVisibilityCondition =
  | { readonly key: string; readonly equals: UiScalar }
  | { readonly key: string; readonly oneOf: readonly UiScalar[] }

/** Every condition must match. Use oneOf for alternatives to an equality test. */
export type UiVisibility = readonly UiVisibilityCondition[]
export type UiBadge = { readonly kind: 'vram' | 'danger'; readonly label: string }
interface UiFieldBase {
  readonly key: string
  readonly id?: string
  readonly label: string
  readonly description?: string
  readonly badge?: UiBadge
  readonly disabled?: boolean
  readonly visibleWhen?: UiVisibility
}
export interface UiNumberField extends UiFieldBase {
  readonly kind: 'number' | 'slider'
  readonly defaultValue: number
  readonly min: number
  readonly max: number
  readonly step: number
  readonly unit?: string
}
export interface UiTextField extends UiFieldBase {
  readonly kind: 'text' | 'textarea'
  readonly defaultValue: string
  readonly placeholder?: string
  readonly maxLength?: number
}
export interface UiToggleField extends UiFieldBase {
  readonly kind: 'toggle'
  readonly defaultValue: boolean
}
export interface UiOption {
  readonly value: string | number
  readonly label: string
  readonly disabled?: boolean
}
export interface UiChoiceField extends UiFieldBase {
  readonly kind: 'select' | 'segmented'
  readonly defaultValue: UiOption['value']
  readonly options: readonly UiOption[]
}
export interface UiChipsField extends UiFieldBase {
  readonly kind: 'chips'
  readonly defaultValue: readonly UiOption['value'][]
  readonly options: readonly UiOption[]
  readonly maxSelected?: number
}
export type UiField = UiNumberField | UiTextField | UiToggleField | UiChoiceField | UiChipsField

export interface UiFieldGroup {
  readonly kind: 'group'
  readonly key: string
  readonly label: string
  readonly visibleWhen?: UiVisibility
  readonly collapsible?: boolean
  readonly initiallyOpen?: boolean
  readonly fields: readonly UiField[]
}
export type UiFormSchema = readonly (UiField | UiFieldGroup)[]

export interface UiPlanStep {
  readonly key: string
  readonly label: string
  readonly detail?: string
  readonly status?: 'waiting' | 'running' | 'succeeded' | 'failed' | 'cancelled'
}
interface UiReceiptBase {
  readonly title: string
  readonly description?: string
  readonly steps?: readonly UiPlanStep[]
}
interface UiResultLink {
  /** An internal app route. */
  readonly to: string
  readonly label: string
}
export type UiActionReceipt =
  | (UiReceiptBase & { readonly phase: 'confirm'; readonly confirmLabel?: string; readonly cancelLabel?: string })
  | (UiReceiptBase & { readonly phase: 'running'; readonly progress?: number; readonly canCancel?: boolean })
  | (UiReceiptBase & { readonly phase: 'succeeded'; readonly result?: UiResultLink })
  | (UiReceiptBase & { readonly phase: 'failed'; readonly error: { readonly message: string; readonly code?: string; readonly retryable?: boolean } })
