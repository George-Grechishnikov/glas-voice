import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { isBuiltin } from 'node:module'
import ts from 'typescript'

const root = resolve(import.meta.dirname, '../..')
const label = (path: string) => relative(root, path).replaceAll('\\', '/')

// Parse production TypeScript without executing the modules. An import used only
// for types does not create a runtime cycle. Dynamic imports still cross layers.
function dependencies(file: string) {
  const tree = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
  const imports = new Set<string>()
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      if (clause?.isTypeOnly) return
      const names = clause?.namedBindings
      if (!clause?.name && names && ts.isNamedImports(names) &&
          names.elements.length && names.elements.every(e => e.isTypeOnly)) return
      if (ts.isStringLiteral(node.moduleSpecifier)) imports.add(node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly) return
      const names = node.exportClause
      if (names && ts.isNamedExports(names) && names.elements.every(e => e.isTypeOnly)) return
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) imports.add(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const path = node.arguments[0]
      if (path && ts.isStringLiteralLike(path)) imports.add(path.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return [...imports]
}

const files = ['platform/src', 'platform/language', 'platform/server', 'sip-lab/voice']
  .flatMap(folder => readdirSync(join(root, folder), { recursive: true, encoding: 'utf8' })
    .filter(name => /(?<!\.test)\.tsx?$/.test(name))
    .map(name => join(root, folder, name)))
files.push(join(root, 'platform/work-plan.ts'), join(root, 'platform/contact-state.ts'))
files.push(join(root, 'platform/field-roles.ts'), join(root, 'platform/field-rules.ts'), join(root, 'platform/shared.ts'), join(root, 'platform/voice-statistics.ts'))

const graph = new Map(files.map(file => [label(file), dependencies(file).map(specifier =>
  specifier.startsWith('.') ? label(resolve(dirname(file), specifier)) : specifier
)]))

test('Архитектура · интерфейс, голос и общие функции независимы от HTTP и БД', () => {
  for (const [source, imports] of graph) {
    const browser = source.startsWith('platform/src/')
    const shared = source.startsWith('platform/') && !browser && !source.startsWith('platform/server/')
    const voice = source.startsWith('sip-lab/voice/')
    for (const target of imports) {
      const edge = source + ' → ' + target
      if (browser || shared || voice) assert.ok(!target.startsWith('platform/server/'), edge)
      if (!browser) assert.ok(!target.startsWith('platform/src/'), edge)
      if (browser || shared) assert.ok(!isBuiltin(target) && !target.startsWith('sip-lab/'), edge)
      if (target.startsWith('platform/server/routes/')) {
        assert.ok(source === 'platform/server/main.ts' || source.startsWith('platform/server/routes/'), edge)
      }
    }
  }
})

test('Архитектура · в исполняемых модулях нет циклов импорта', () => {
  const visited = new Set<string>()
  const stack: string[] = []
  function walk(file: string) {
    if (visited.has(file)) return
    const start = stack.indexOf(file)
    if (start >= 0) assert.fail([...stack.slice(start), file].join(' → '))
    stack.push(file)
    for (const imported of graph.get(file) ?? []) if (graph.has(imported)) walk(imported)
    stack.pop()
    visited.add(file)
  }
  for (const file of graph.keys()) walk(file)
})
