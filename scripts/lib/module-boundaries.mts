import path from 'node:path'
import { isBuiltin } from 'node:module'
import type { Rule } from 'eslint'

/** Normalize direct edges; pure domain modules also constrain type-only imports. */
export function boundaryViolation(filename: string, specifier: string, typeOnly = false): string | null {
  const normalized = filename.replaceAll('\\', '/')
  const toolsMarker = normalized.lastIndexOf('/tools/')
  const srcMarker = normalized.lastIndexOf('/src/')
  if (srcMarker < 0) {
    if (toolsMarker >= 0) {
      const toolSource = normalized.slice(toolsMarker + 1)
      // Static promotional video renderers reuse vector icon paths directly; runtime/CLI tools must not depend on src/.
      if (!toolSource.startsWith('tools/promotional-film/')) {
        const resolved = specifier.startsWith('@/') ? path.posix.normalize('src/' + specifier.slice(2))
          : specifier.startsWith('/src/') ? path.posix.normalize(specifier.slice(1))
          : specifier.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(toolSource), specifier))
          : specifier
        if (resolved.startsWith('src/')) {
          return 'tools/ must not import from src/ (even type-only).'
        }
      }
    }
    return null
  }
  const source = normalized.slice(srcMarker + 1)
  const target = specifier.startsWith('@/') ? path.posix.normalize('src/' + specifier.slice(2))
    : specifier.startsWith('/src/') ? path.posix.normalize(specifier.slice(1))
    : specifier.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(source), specifier))
    : specifier
  if (/^photoswipe(?:\/|$)/.test(target) && source !== 'src/components/gallery/PhotoSwipeStage.vue') {
    return 'PhotoSwipe is private to PhotoSwipeStage; business code uses artwork identities and adapter events.'
  }
  const application = source.startsWith('src/application/')
  const pure = application || source.startsWith('src/types/') || [
    'src/utils/historyRecipe.ts', 'src/utils/generationTask.ts', 'src/utils/promptPolicy.ts', 'src/utils/promptCatalog.ts', 'src/utils/resultContext.ts',
  ].includes(source)
  if (pure && (/^src\/(?:views|components|stores|composables|storage|api)\//.test(target)
    || /^(?:vue|pinia)(?:\/|$)/.test(target)
    || application && (/^src\/platform\//.test(target) || target.startsWith('node:') || isBuiltin(target)))) {
    return 'Pure domain modules use data contracts and ports, never UI, state or platform implementations.'
  }
  if (typeOnly) return null
  if (source === 'src/stores/promptBuilderStore.ts' && (/^src\/(?:storage|api|application)\//.test(target)
    || /^src\/platform\/web\/(?:imageStore|kvStore)(?:\.|$)/.test(target))) {
    return 'The workbench store delegates persistence to its artwork/draft adapters.'
  }
  if (/^src\/composables\/prompt\/usePrompt(?:Draft|SceneFilters)\.ts$/.test(source)
    && /^src\/(?:stores|storage|api|application)\//.test(target)) {
    return 'Drafts and scene filters receive explicit state; they cannot load the workbench or artwork services.'
  }
  if (source.startsWith('src/storage/') && /^src\/(?:views|components|stores)\//.test(target)) {
    return 'Storage must not depend on pages or Pinia stores.'
  }
  return null
}

export const moduleBoundaries: Rule.RuleModule = {
  meta: { type: 'problem', schema: [], messages: { boundary: '{{reason}}' } },
  create(context) {
    // ESLint's ESTree types omit TypeScript importKind and TSImportEqualsDeclaration.
    const check = (node: Rule.Node, value: unknown, typeOnly = false) => {
      if (typeof value !== 'string') {
        const filename = context.filename.replaceAll('\\', '/')
        if (/\/src\/(?:types|storage|application)\//.test(filename) || /\/src\/utils\/(?:historyRecipe|generationTask|promptPolicy|promptCatalog|resultContext)\.ts$/.test(filename)
          || /\/src\/stores\/promptBuilderStore\.ts$/.test(filename)
          || /\/src\/composables\/prompt\/usePrompt(?:Draft|SceneFilters)\.ts$/.test(filename)) {
          context.report({ node, messageId: 'boundary', data: { reason: 'Boundary imports must use a literal path.' } })
        }
        return
      }
      const reason = boundaryViolation(context.filename, value, typeOnly)
      if (reason) context.report({ node, messageId: 'boundary', data: { reason } })
    }
    type ImportNode = Rule.Node & { source?: { value?: unknown }; importKind?: string; exportKind?: string; specifiers?: Array<{ importKind?: string }> }
    const declaration = (node: Rule.Node) => {
      const edge = node as ImportNode
      if (edge.source) check(node, edge.source.value, edge.importKind === 'type' || edge.exportKind === 'type'
        || Boolean(edge.specifiers?.length && edge.specifiers.every(s => s.importKind === 'type')))
    }
    return {
      ImportDeclaration: declaration, ExportNamedDeclaration: declaration, ExportAllDeclaration: declaration,
      ImportExpression(node) { check(node, node.source.type === 'Literal' ? node.source.value : undefined) },
      CallExpression(node) {
        if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
          const arg = node.arguments[0]
          check(node, arg?.type === 'Literal' ? arg.value : undefined)
        }
      },
      TSImportEqualsDeclaration(node: Rule.Node) {
        const edge = node as Rule.Node & { importKind?: string; moduleReference?: { expression?: { value?: unknown } } }
        check(node, edge.moduleReference?.expression?.value, edge.importKind === 'type')
      },
      TSImportType(node: Rule.Node) {
        const edge = node as Rule.Node & { source?: { value?: unknown } }
        check(node, edge.source?.value, true)
      },
    }
  },
}
