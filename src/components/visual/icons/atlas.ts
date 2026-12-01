import type { ArchiveIconDef } from './types'

// Original HUIYU line emblems for the relationship atlas; not official franchise logos.
export const atlasDefs = {
  'atlas-dragon': { paths: ['M4 4 8 8 5 10 9 12 7 15 12 21 17 15 15 12 19 10 16 8 20 4', 'M8 3 10 7 12 9 14 7 16 3', 'M10 14 12 16 14 14 M12 16V20'] },
  'atlas-sun': { paths: ['M12 2V5 M4 5 6 7 M20 5 18 7 M2 12H5 M19 12H22', 'M7 14A6 6 0 1 1 17 14', 'M4 18Q8 14 12 18T20 18 M6 21H18'] },
  'atlas-halo': { paths: ['M5 5C5 1 19 1 19 5S5 9 5 5Z', 'M12 9V22 M8 13H16', 'M4 10 7 14V19 M20 10 17 14V19 M7 19 12 22 17 19'] },
  'atlas-lyre': { paths: ['M5 3Q12 7 19 3L17 15Q12 23 7 15Z', 'M8 6 9 17 M12 7V19 M16 6 15 17', 'M7 21H17 M4 3Q2 6 6 8 M20 3Q22 6 18 8'] },
  'atlas-wolf': { paths: ['M3 3 10 8H14L21 3 19 15 12 22 5 15Z', 'M6 11 10 14 M18 11 14 14 M10 17 12 19 14 17', 'M8 6 6 3 M16 6 18 3'] },
  'atlas-leaf': { paths: ['M12 22V11 M12 17C2 18 2 8 3 4 10 6 13 9 12 17Z', 'M12 13C11 6 16 2 21 2 22 8 19 13 12 13Z', 'M6 9 12 17 M17 6 12 13'] },
  'atlas-pine': { paths: ['M12 2.2 5.2 9.6H9L3.4 16H9L5.2 19.8H18.8L15 16H20.6L15 9.6H18.8Z', 'M12 16V21.8'] },
  'atlas-city': { paths: ['M3 21H21 M4 21V10H9V21 M9 21V5H15V21 M15 21V10H20V21', 'M12 2V5 M7 13V15 M12 9V11 M12 15V17 M17 13V15'] },
  'atlas-gate': { paths: ['M2 4Q12 7 22 4 M3 9H21 M7 6 6 22 M17 6 18 22', 'M12 6V9 M8 14H16'] },
  'atlas-bird': { paths: ['M12 19C9.2 14.4 2.6 13.4 2.6 5.6L9.1 11.4 8.2 3.8 12 8.6 15.8 3.8 14.9 11.4 21.4 5.6C21.4 13.4 14.8 14.4 12 19Z', 'M10.1 19 12 21.8 13.9 19'] },
  'atlas-tower': { paths: ['M3 21 12 2 21 21Z', 'M8 18V10H10V12H14V10H16V18 M6 21V18H18V21', 'M11 18V15H13V18'] },
  'atlas-crown': { paths: ['M3 6 7 12 12 3 17 12 21 6 19 18H5Z', 'M6 22H18 M8 16H16 M12 10V13'] },
  'atlas-wave': { paths: ['M12 3C16 8 19 9 19 14A7 7 0 0 1 5 14C5 9 8 8 12 3Z', 'M4 14Q8 10 12 14T20 14 M6 18Q9 15 12 18T18 18'] },
  'atlas-spire': { paths: ['M12 2 15 13 21 8 18 21H6L3 8 9 13Z', 'M12 9V21 M7 17 12 21 17 17'] },
  'atlas-orbit': { paths: ['M6 3H18L12 21Z', 'M3 15C-1 9 22 3 22 9S5 21 3 15Z', 'M10 2H14 M11 22H13'] },
  'atlas-lily': { paths: ['M12 2C6 8 8 12 12 16 16 12 18 8 12 2Z', 'M12 16C12 7 2 6 3 11S9 18 12 16C15 18 20 15 21 11S12 7 12 16Z', 'M7 18H17 M12 16V22 M9 22H15'] },
  'atlas-wings': { paths: ['M12 17.6 8.3 8.2 4 3 4.8 10.2 2.4 7.6 4.8 15 9.2 18.6', 'M12 17.6 15.7 8.2 20 3 19.2 10.2 21.6 7.6 19.2 15 14.8 18.6', 'M9.2 4.5 12 9.2 14.8 4.5 M10.2 19.4 12 21.8 13.8 19.4'] },
  'atlas-cat': { paths: ['M4.5 3.5 10 7.2H14L19.5 3.5 18.6 16 12 20.8 5.4 16Z', 'M7.2 12H9.2 M14.8 12H16.8 M10 16 12 18 14 16', 'M2.4 14 5.4 15 M18.6 15 21.6 14'] },
  'atlas-horns': { paths: ['M9.2 11C0.4 12.8 2.4 1.2 6.6 3.6 3.4 6.2 6.6 9 10.2 8.2 M14.8 11C23.6 12.8 21.6 1.2 17.4 3.6 20.6 6.2 17.4 9 13.8 8.2', 'M8.2 10.2 9.2 17.8 12 21.6 14.8 17.8 15.8 10.2 M10 15H14'] },
} satisfies Record<string, ArchiveIconDef>
export type AtlasEmblemName = keyof typeof atlasDefs
