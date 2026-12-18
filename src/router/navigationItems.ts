import type { ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'

import type { ShellMessageKey } from '@/i18n/shell'

export interface NavItem {
  id: string
  labelKey: ShellMessageKey
  to: string
  icon: ArchiveIconName
}

export const primaryNav: NavItem[] = [
  { id: 'home', labelKey: 'navHome', to: '/', icon: 'gallery' },
  { id: 'director', labelKey: 'navDraw', to: '/prompt-builder', icon: 'spark' },
  { id: 'character', labelKey: 'navCharacters', to: '/character', icon: 'character' },
  { id: 'scene',    labelKey: 'navScenes',   to: '/scene-explorer', icon: 'scene' },
  { id: 'showcase', labelKey: 'navLookbook', to: '/showcase', icon: 'image' },
  { id: 'gallery', labelKey: 'navWorks', to: '/gallery', icon: 'gallery' },
  { id: 'chat', labelKey: 'navRoom', to: '/chat', icon: 'chat' },
]
export interface ArchiveGroup { headingKey: ShellMessageKey; items: readonly NavItem[] }
export const archiveGroups: ArchiveGroup[] = [
  {
    headingKey: 'creationTools',
    items: [
      { id: 'studio-projects', labelKey: 'projects', to: '/studio-projects', icon: 'folder' },
      { id: 'video', labelKey: 'video', to: '/video-studio', icon: 'play' },
    ],
  },
  {
    headingKey: 'resources',
    items: [
      { id: 'popular-scenes', labelKey: 'characterScenes', to: '/popular-scenes', icon: 'character' },
      { id: 'lora', labelKey: 'models', to: '/lora', icon: 'model' },
    ],
  },
  {
    headingKey: 'studio',
    items: [
      { id: 'manager',   labelKey: 'manager', to: '/scene-manager', icon: 'manager' },
      { id: 'control',   labelKey: 'control', to: '/control',       icon: 'gear' },
      { id: 'guide', labelKey: 'guide', to: '/guide', icon: 'book' },
    ],
  },
]
export const secondaryNav: NavItem[] = archiveGroups.flatMap(g => g.items)

const primaryPaths = new Set(primaryNav.map(item => item.to))
const pageOrder = [...primaryNav, ...secondaryNav].map(item => item.to)

export interface NavigationRelation {
  axis: 'horizontal' | 'vertical' | 'depth'
  direction: -1 | 0 | 1
}

function navigationDirection(from: string, to: string): number {
  const previous = pageOrder.indexOf(from)
  const next = pageOrder.indexOf(to)
  return previous < 0 || next < 0 ? 0 : Math.sign(next - previous)
}

export function navigationRelation(from: string, to: string): NavigationRelation {
  if (!from || !to || from === to) return { axis: 'vertical', direction: 0 }
  if (from === '/control' || to === '/control') {
    return { axis: 'depth', direction: to === '/control' ? 1 : -1 }
  }
  const direction = navigationDirection(from, to) as -1 | 0 | 1
  if (primaryPaths.has(from) && primaryPaths.has(to) && direction !== 0) {
    return { axis: 'horizontal', direction }
  }
  return { axis: 'vertical', direction }
}
