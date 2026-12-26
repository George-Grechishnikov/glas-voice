import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agro, validate } from '../server/domain.ts'
import { changeDetails } from '../src/campaign-review.ts'
import { findInScript, joinBlocks, parseBlocks, serializeBlocks, splitBlock } from '../src/script-blocks.ts'
import { recordScript, startScript, stepScript } from '../src/script-history.ts'

const config = agro()
const { instructions, manager, goal } = config

test('Разрез по курсору учитывает CRLF и сохраняет исходный текст по обе стороны границы', () => {
  const source = manager + '\r\n' + instructions
  const initial = parseBlocks(source)
  const offset = manager.length + 1 + instructions.indexOf('.') + 1
  const blocks = splitBlock(initial, 0, offset, 'next')
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].text, source.slice(0, offset + 1))
  assert.equal(blocks[1].text, source.slice(offset + 1))
  assert.equal(serializeBlocks(joinBlocks(blocks, 0)), source)
  assert.equal(splitBlock(initial, 0, 0, 'next'), initial)
  assert.equal(splitBlock(initial, 0, source.length, 'next'), initial)
})

test('Поиск по блокам возвращает выделение в координатах текстового поля', () => {
  const blocks = parseBlocks(manager + '\r\n' + goal + '\r\n\r\n' + goal)
  const hits = findInScript(blocks, goal.toUpperCase().replaceAll('Ё', 'Е'))
  assert.equal(hits.length, 2)
  assert.equal(hits[0].start, manager.length + 1)
  assert.deepEqual(hits[1], { id: blocks[1].id, start: 0, end: goal.length })
  assert.deepEqual(findInScript(blocks, ' '), [])
  const combined = serializeBlocks(joinBlocks(blocks, 0))
  assert.equal(validate({ ...config, instructions: combined }).instructions, manager + '\r\n' + goal + ' ' + goal)
})

test('Отмена группирует набор, сохраняет шаги структуры и сбрасывает повтор при новой правке', () => {
  const initial = startScript(instructions)
  const one = recordScript(initial, startScript(goal.slice(0, -1)).current, 'full', 0)
  const two = recordScript(one, startScript(goal).current, 'full', 300)
  assert.equal(two.past.length, 1)
  const three = recordScript(two, startScript(manager + '\n\n' + goal).current)
  const undo = stepScript(three, 'past')
  assert.deepEqual(undo.current, two.current)
  assert.deepEqual(stepScript(undo, 'past').current, initial.current)
  assert.deepEqual(stepScript(undo, 'future').current, three.current)
  assert.equal(recordScript(undo, initial.current).future.length, 0)
  assert.equal(stepScript(initial, 'past'), initial)
})

test('Сводка называет изменённые поля и правила и не выводит содержимое справочника', () => {
  const draft = structuredClone(config)
  draft.fields[0].required = !draft.fields[0].required
  draft.rules = []
  draft.knowledge = [{ id: config.fields[0].id, name: config.name, format: 'md', content: instructions }]
  const lines = changeDetails(config, draft)
  assert.equal(changeDetails(config, structuredClone(config)).size, 0)
  assert.ok(lines.get('Поля CRM')?.[0].includes(config.fields[0].label))
  assert.ok(lines.get('Правила')?.[0].startsWith('Удалено'))
  assert.deepEqual(lines.get('Источники'), ['Добавлено · ' + config.name])
  assert.equal(JSON.stringify([...lines]).includes(instructions), false)
})
