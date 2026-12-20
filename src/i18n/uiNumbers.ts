import { computed } from 'vue'
import { uiLocale } from './runtime'

// Format quantities only. IDs, version numbers and protocol fields remain verbatim.
const numberFormat = computed(() => new Intl.NumberFormat(uiLocale.value))
export const uiNumber = (value: number): string => numberFormat.value.format(value)
