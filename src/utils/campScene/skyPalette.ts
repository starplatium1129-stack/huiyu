import type { TerrariaSkyPhase } from '../terrariaDaylight'

export interface SkyPalette {
  bands: readonly [string, string, string, string, string, string]
  farHill: string
  midHill: string
  treeDark: string
  treeMid: string
  treeLight: string
  trunk: string
  grassTop: string
  grassMid: string
  grassDark: string
  dirtA: string
  dirtB: string
  dirtStone: string
  pathLight: string
  pathDark: string
  cloudMain: string
  cloudShadow: string
  windowGlow: boolean
  ambientFire: boolean
}

export const SKY_PALETTES: Readonly<Record<TerrariaSkyPhase, SkyPalette>> = {
  dawn: {
    bands: ['#384878', '#5e6292', '#95779c', '#cf939a', '#f2bd98', '#fce1b6'],
    farHill: '#4c577b',
    midHill: '#395567',
    treeDark: '#264446',
    treeMid: '#376152',
    treeLight: '#5a8b65',
    trunk: '#5e3c2b',
    grassTop: '#7cb556',
    grassMid: '#5c9142',
    grassDark: '#3f6a34',
    dirtA: '#7a5238',
    dirtB: '#66432d',
    dirtStone: '#8c8376',
    pathLight: '#b79e7c',
    pathDark: '#8f775b',
    cloudMain: '#ffe7d4',
    cloudShadow: '#d9a8a8',
    windowGlow: true,
    ambientFire: false,
  },
  day: {
    bands: ['#4a90d9', '#63a7e4', '#7dbce9', '#99d0ef', '#b8e0f4', '#d8f0f9'],
    farHill: '#6393b2',
    midHill: '#4d877a',
    treeDark: '#2d5c3b',
    treeMid: '#437c46',
    treeLight: '#6ba555',
    trunk: '#6e452c',
    grassTop: '#7ec24d',
    grassMid: '#5a9b3a',
    grassDark: '#3c712d',
    dirtA: '#85583a',
    dirtB: '#6d472e',
    dirtStone: '#999287',
    pathLight: '#cbb38a',
    pathDark: '#a08762',
    cloudMain: '#ffffff',
    cloudShadow: '#c7dff0',
    windowGlow: false,
    ambientFire: false,
  },
  dusk: {
    bands: ['#29224a', '#4f2c5c', '#8b3e63', '#c85f5e', '#eb8d57', '#f7be6d'],
    farHill: '#452b4f',
    midHill: '#392f4a',
    treeDark: '#202636',
    treeMid: '#304044',
    treeLight: '#4f644d',
    trunk: '#4b2d22',
    grassTop: '#6a8e43',
    grassMid: '#4b6c34',
    grassDark: '#314b28',
    dirtA: '#68432e',
    dirtB: '#533524',
    dirtStone: '#79716b',
    pathLight: '#a68262',
    pathDark: '#7c5d45',
    cloudMain: '#ffba82',
    cloudShadow: '#a75365',
    windowGlow: true,
    ambientFire: true,
  },
  night: {
    bands: ['#080d1d', '#0d152d', '#121f3f', '#182952', '#1f3564', '#274072'],
    farHill: '#13203d',
    midHill: '#152942',
    treeDark: '#0e1f2d',
    treeMid: '#17323d',
    treeLight: '#234a4c',
    trunk: '#38251e',
    grassTop: '#3e6e48',
    grassMid: '#2b5239',
    grassDark: '#1c382a',
    dirtA: '#4d3528',
    dirtB: '#3c281e',
    dirtStone: '#616670',
    pathLight: '#736c62',
    pathDark: '#554f48',
    cloudMain: '#384c78',
    cloudShadow: '#233154',
    windowGlow: true,
    ambientFire: true,
  },
}
