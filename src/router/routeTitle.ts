import type { RouteLocationNormalized } from 'vue-router'
import { shellText, type ShellMessageKey } from '@/i18n/shell'

declare module 'vue-router' {
  interface RouteMeta {
    titleKey?: ShellMessageKey
  }
}

export function routeTitle(route?: Pick<RouteLocationNormalized, 'meta'> | null, fallback: ShellMessageKey = 'page'): string {
  return shellText(route?.meta.titleKey ?? fallback)
}
