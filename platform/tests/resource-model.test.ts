import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { Knowledge, RestTool } from '../shared.ts'
import {
  activeProperties, bytes, jsonIssue, parameters, patchTool, privateAddressData,
  removeTool, sameKnowledge, sourceRows, toolIssues
} from '../src/resource-model.ts'

const read = (name: string) => readFileSync(new URL('../' + name, import.meta.url), 'utf8')
const sources: Knowledge[] = ['tsconfig.json', 'package.json', 'package-lock.json'].map(name =>
  ({ name, id: name, format: 'json', content: read(name) }))

test('Отбор источников не меняет порядок поиска и общий объём коллекции', () => {
  const initial = structuredClone(sources)
  const { rows, total } = sourceRows(sources, 'PACKAGE', 'json', 'size')
  assert.equal(rows.length, 2)
  assert.equal(rows[0].doc.name, 'package-lock.json')
  assert.equal(total, sources.reduce((sum, doc) => sum + Buffer.byteLength(doc.content), 0))
  assert.equal(bytes('Справочники'), Buffer.byteLength('Справочники'))
  assert.equal(sourceRows(sources, '', 'md', 'name').rows.length, 0)
  assert.ok(sameKnowledge(initial, sources))
  assert.ok(!sameKnowledge(initial, sources.toReversed()))
  assert.ok(!sameKnowledge(initial, sources.with(0, { ...sources[0], content: sources[1].content })))
})

// Read an existing public URL for syntax checks. No HTTP or DNS request.
const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, { resolved?: string }> }
const reference = Object.values(lock.packages).find(p => p.resolved?.startsWith('https://'))!.resolved!
const reader: RestTool = {
  id: 'reader', name: 'GET', description: 'Чтение', method: 'GET', trigger: 'live',
  url: reference, parameters: parameters({}, [], []), secretName: '', secretHeader: 'Authorization',
  confirmationPath: 'id', refreshTool: '', enabled: true
}
const writer: RestTool = { ...reader, id: 'writer', method: 'POST', name: 'POST', description: 'Запись', refreshTool: reader.name }
const tools = [reader, writer]

test('Переименование GET сохраняет связь. Удаление отключает зависимое действие', () => {
  const updated = patchTool(tools, reader, { name: reader.id })
  assert.equal(updated[1].refreshTool, reader.id)
  assert.equal(writer.refreshTool, reader.name)
  assert.deepEqual(toolIssues(updated[1], updated), [])
  assert.ok(toolIssues(updated[1], patchTool(updated, updated[0], { enabled: false })).length)
  const after = removeTool(updated, updated[0])
  assert.equal(after.length, 1)
  assert.equal(after[0].enabled, false)
  assert.equal(after[0].refreshTool, '')
})

test('Проверка инструмента учитывает имя, адрес и параметры без запроса к сервису', () => {
  assert.deepEqual(toolIssues(reader, tools), [])
  assert.equal(privateAddressData(reference), false)
  const url = new URL(reference)
  url.searchParams.set('api_key', '')
  assert.ok(privateAddressData(url.href))
  url.search = '?%74oken='
  assert.ok(privateAddressData(url.href))
  for (const change of [
    { url: url.href }, { url: 'http://127.0.0.1' }, { description: '' },
    { name: 'search_kb' }, { name: writer.name }, { name: '' },
    { parameters: parameters({}, [['', 'string']], []) },
    { parameters: parameters({}, [['idempotency_key', 'string']], []) }
  ]) {
    assert.ok(toolIssues({ ...reader, ...change }, tools).length)
  }
})

test('Правка параметров сохраняет метаданные и обязательность полей', () => {
  const base = { type: 'object', description: reader.description }
  const next = parameters(base, [['version', { type: 'integer' }]], ['version'])
  assert.equal(next.description, reader.description)
  assert.deepEqual(next.required, ['version'])
  assert.deepEqual(activeProperties(next), { version: { type: 'integer' } })
  assert.deepEqual(activeProperties(activeProperties(next)), activeProperties(next))
})

test('Предварительная проверка JSON не принимает пустой или повреждённый файл', () => {
  for (const source of sources) assert.equal(jsonIssue(source.content), '')
  assert.ok(jsonIssue('[]'))
  assert.ok(jsonIssue('{}'))
  assert.ok(jsonIssue(sources[0].content.slice(0, -5)))
  assert.ok(jsonIssue('['.repeat(25) + sources[0].content + ']'.repeat(25)))
})
