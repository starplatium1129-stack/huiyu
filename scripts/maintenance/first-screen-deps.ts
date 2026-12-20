export type ChunkHeavyPackages = Record<string, string[]>

// These three are imported by main.ts unconditionally. Vue route matching alone
// does not include App or either early navigation import.
export const commonBootSources = ['src/App.vue', 'src/router/index.ts', 'src/router/workspaceNavigation.ts'] as const

const heavyPackages = /(?:^|\/)(?:node_modules|vendor)\/((?:@ikijs\/[^/?]+)|(?:@pixi\/[^/?]+)|@vue-flow\/core|pixi\.js|pixi-live2d-display|wl-live2d|photoswipe|ag-psd)(?=[/?]|$)/g

/** Use bundled module provenance, never filenames/minified symbol guesses. */
export function heavyPackagesInModules(ids: Iterable<string>): string[] {
  const found = new Set<string>()
  for (const id of ids) {
    for (const match of id.replaceAll('\\', '/').matchAll(heavyPackages)) found.add(match[1]!)
  }
  return [...found].sort()
}

export function firstScreenDependencyViolations(files: readonly string[], inventory: ChunkHeavyPackages): string[] {
  return files.flatMap(file => {
    if (!Object.hasOwn(inventory, file) || !Array.isArray(inventory[file])) return [`${file}: missing bundled-module inventory`]
    return inventory[file].map(name => `${file}: ${name} must remain behind a lazy boundary`)
  })
}
