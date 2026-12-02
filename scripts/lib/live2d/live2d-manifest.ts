import fs from 'node:fs';
import path from 'node:path';

export type ModelManifest = Record<string, any>

/** Author paths are data: reject URLs, encoded separators, traversal and junction escapes. */
export function modelFile(directory: string, reference: string): string {
  if (typeof reference !== 'string' || !reference || /[:%?#\0]/.test(reference)
    || path.isAbsolute(reference) || reference.replace(/\\/g, '/').split('/').includes('..')) throw new Error('Invalid model reference')
  const root = fs.realpathSync(directory)
  const file = fs.realpathSync(path.resolve(directory, reference))
  if (!file.startsWith(root + path.sep) || !fs.statSync(file).isFile()) throw new Error('Invalid model file')
  return file
}

export function modelFormat(model: ModelManifest): 'cubism2' | 'cubism3' {
  if (model.Version === 3 && typeof model.FileReferences?.Moc === 'string'
    && Array.isArray(model.FileReferences.Textures) && model.FileReferences.Textures.length) return 'cubism3'
  if (typeof model.model === 'string' && Array.isArray(model.textures) && model.textures.length) return 'cubism2'
  throw new Error('Model requires a core and at least one texture')
}

/** Mutates only the caller's parsed copy. Both runtimes share reference validation/URL rewriting. */
export function mapModelReferences(model: ModelManifest, map: (file: string) => string): void {
  const modern = modelFormat(model) === 'cubism3'
  const refs = modern ? model.FileReferences : model
  for (const key of modern ? ['Moc', 'Physics', 'Pose', 'DisplayInfo', 'UserData'] : ['model', 'physics', 'pose']) {
    if (refs[key]) refs[key] = map(refs[key])
  }
  const textureKey = modern ? 'Textures' : 'textures'
  refs[textureKey] = refs[textureKey].map(map)
  for (const item of refs[modern ? 'Expressions' : 'expressions'] || []) {
    const key = modern ? 'File' : 'file'
    item[key] = map(item[key])
  }
  for (const motions of Object.values(refs[modern ? 'Motions' : 'motions'] || {}) as any[][]) {
    for (const item of motions) {
      for (const key of modern ? ['File', 'Sound'] : ['file', 'sound']) if (item[key]) item[key] = map(item[key])
    }
  }
}

export function inspectModelFiles(directory: string, model: ModelManifest): string[] {
  const missing: string[] = []
  mapModelReferences(structuredClone(model), reference => {
    try { modelFile(directory, reference) } catch { missing.push(reference) }
    return reference
  })
  return missing
}

interface LocalCompanion {
  character: Record<string, any> & { id: string; personaPrompt: string }
  avatar: Record<string, any> & { modelPath: string }
  profile: Record<string, any>
  manifest: string
  files: string[]
}

export function localLive2dRoot(root: string, runtimeRoot?: string): string {
  return path.join(runtimeRoot || path.join(root, 'runtime'), 'live2d-imports')
}

/** Only completed local imports are discoverable; no candidate archives are served. */
export function readLocalCompanions(root: string): LocalCompanion[] {
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    // Retired from companion surfaces; retain the author's files and old chat data.
    if (entry.name === 'raiden_shogun' || !entry.isDirectory() || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(entry.name)) return []
    try {
      const directory = path.join(root, entry.name)
      if (fs.realpathSync(directory) !== path.resolve(directory)) return []
      const data = JSON.parse(fs.readFileSync(modelFile(directory, 'companion.json'), 'utf8')) as LocalCompanion
      if ((data as LocalCompanion & { disabled?: boolean }).disabled === true) return []
      if (data.character.id !== entry.name || ['nene', 'natsume'].includes(entry.name)
        || typeof data.character.personaPrompt !== 'string' || !Array.isArray(data.files)) return []
      const model = JSON.parse(fs.readFileSync(modelFile(directory, data.manifest), 'utf8'))
      modelFormat(model)
      if (inspectModelFiles(directory, model).length) return []
      return [data]
    } catch { return [] }
  })
}
