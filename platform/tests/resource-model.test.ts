import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { Knowledge, RestTool } from '../shared.ts'
import {
  activeProperties, bytes, jsonIssue, parameters, patchTool, privateAddressData,
  removeTool, sameKnowledge, sourceRows, toolIssues, webhookFields, webhookParameters,
  metadata, csvIssue, markdownIssue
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

test('Смена доступности GET отключает зависимую запись без потери ссылки', () => {
  for (const patch of [{ enabled: false }, { method: 'POST' as const }]) {
    const next = patchTool(tools, reader, patch)
    assert.equal(next[1].enabled, false)
    assert.equal(next[1].refreshTool, reader.id)
    const restored = patchTool(next, next[0], { method: 'GET', enabled: true })
    assert.equal(restored[1].enabled, false)
    assert.deepEqual(toolIssues(restored[1], restored), [])
  }
  assert.equal(writer.enabled, true)
})

test('Пустая схема уведомления означает все поля, снятие последнего флажка не расширяет передачу', () => {
  const all = Object.keys(metadata)
  assert.deepEqual(webhookFields({}), all)
  assert.deepEqual(webhookFields(parameters({}, [['idempotency_key', 'string']], [])), all)
  const base = parameters({}, [['version', 'integer'], ['idempotency_key', 'string']], ['version'])
  const minimal = webhookParameters(base, ['id', 'status'])
  assert.deepEqual(webhookFields(minimal), ['id', 'status'])
  assert.deepEqual(minimal.required, [])
  assert.equal(activeProperties(minimal).idempotency_key, 'string')
  const single = webhookParameters(minimal, ['id'])
  assert.equal(webhookParameters(single, []), single)
  assert.equal(webhookParameters(single, ['idempotency_key']), single)
  assert.deepEqual(webhookFields(single), ['id'])
  assert.deepEqual(webhookFields(webhookParameters(single, all)), all)
})

test('До замены справочника учитывается число фрагментов, включая повторяющиеся заголовки CSV', () => {
  const headings = Object.keys(metadata)
  const values = Object.values(metadata)
  assert.equal(csvIssue([headings, values]), '')
  assert.ok(csvIssue([headings]))
  assert.ok(csvIssue([[...headings, headings[0]], [...values, values[0]]]))
  const long = [headings.join(' ').repeat(24)]
  assert.ok(csvIssue([long, ...Array(15001).fill(values.slice(0, 1))]))
  assert.equal(markdownIssue(read('ARCHITECTURE.md')), '')
  const heading = read('ARCHITECTURE.md').split('\n')[0] + '\n'
  assert.equal(markdownIssue(heading.repeat(30000)), '')
  assert.ok(markdownIssue(heading.repeat(30001)))
})

test('Параметр GET нельзя одновременно указывать в адресе и запросе агента', () => {
  const url = new URL(reference)
  url.searchParams.set('version', '')
  const params = parameters({}, [['version', 'integer']], [])
  const next = { ...reader, url: url.href, parameters: params }
  assert.ok(toolIssues(next, [next]).some(message => message.includes('уже есть в адресе')))
  assert.deepEqual(toolIssues({ ...reader, parameters: params }, tools), [])
})
