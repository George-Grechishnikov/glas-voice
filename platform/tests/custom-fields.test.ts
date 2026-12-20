import test from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import type { Call, Config, Field, Item, Mention, Result, State } from '../shared.ts'
import { cropMentions } from '../language/crops.ts'
import { norm, quoteSource, tradeNumbers } from '../server/analysis-language.ts'
import { blank, compatible } from '../server/analysis-field.ts'
import { collectCustomFields } from '../server/custom-fields.ts'
import { rowReference, sameAnchorSource } from '../server/custom-evidence.ts'
import { localOfferDraft } from '../server/offer-draft.ts'
import { review, validate } from '../server/domain.ts'
import { decide } from '../server/analysis-decision.ts'
import { fieldGuidance } from '../server/field-guidance.ts'
import { callRefusal } from '../server/refusal-language.ts'

// Read-only replay. The editor's questions and the category dictionary
// come from the archive itself. This exercises source binding, not model
// accuracy. Never save a recording, personal data or excerpts in Git.
function replay(config: Config, call: Call) {
  const result = review('')
  result.fields = blank(config, 'contact')
  const mentions: Mention[] = []
  collectCustomFields(config, call, result, mentions)
  const snapshot = structuredClone({ result, mentions })
  collectCustomFields(config, call, result, mentions)
  assert.ok(isDeepStrictEqual(snapshot, { result, mentions }))
  for (const mention of mentions) {
    assert.ok(quoteSource(call.transcript.filter(t => t.speaker === 'user' && t.source !== 'local'), mention))
    assert.ok(!mention.itemId || result.items.some(item => item.itemId === mention.itemId))
  }
  if (callRefusal(call.transcript)) assert.ok(!mentions.length && !result.items.length)
  return { result, mentions }
}

function questionType(question: string): Field['type'] | undefined {
  const q = norm(question)
  if (/что .*продаж|какую культуру|какая культура/u.test(q)) return 'enum'
  if (/на какой день|какую дату/u.test(q)) return 'date'
  if (/протеин|влажност|клейковин|сколько|объем/u.test(q) && !/^есть ли/u.test(q)) return 'number'
  if (/^(?:с вами|вы |у вас|это |есть ли)/u.test(q)) return 'boolean'
  if (/откуда|где именно/u.test(q)) return 'text'
}

// Exercise the free-standing row identity policy on real item introductions
// and later turns, before the next row is known. No sentence is fabricated.
function rowBoundaries(call: Call, rows: Item[], fields: Field[], options: string[]) {
  const identity = fields.find(f => f.id === 'culture')
  let repeated = 0, unseen = 0
  if (!identity || !rows.length) return { repeated, unseen }
  const anchor: Field = { ...identity, role: 'item_anchor', type: 'enum', options }
  for (const line of call.transcript) {
    if (line.source === 'local') continue
    const known = rows.filter(row => (row.fields[anchor.id]?.ms ?? Infinity) < line.ms)
    if (!known.length) continue
    for (const { word } of cropMentions(line.text)) {
      if (!options.includes(word)) continue
      const saved = known.find(row => norm(String(row.fields[anchor.id].value)) === word)?.fields[anchor.id]
      if (!saved) {
        assert.ok(rowReference(known, anchor, line, new Set()) === 'ambiguous')
        unseen++
      } else if (line.speaker === 'user') {
        assert.ok(sameAnchorSource(saved, structuredClone(saved)))
        assert.ok(!sameAnchorSource(saved, { value: word, ms: line.ms, quote: line.text }))
        assert.ok(rowReference(known, anchor, line, new Set([word])) === 'ambiguous')
        repeated++
      }
    }
  }
  return { repeated, unseen }
}

if (process.env.GLAS_TEST_LOCAL_OFFERS === '1') test('Архив · свои вопросы, типы, неоднозначность и независимые строки', async t => {
  const response = await fetch('http://127.0.0.1:4343/api/state', { redirect: 'error', signal: AbortSignal.timeout(6000) })
  assert.ok(response.ok)
  const { calls, campaigns }: State = await response.json()
  const options = [...new Set(calls.flatMap(c => c.transcript.filter(l => l.speaker === 'user' && !l.source)
    .flatMap(l => cropMentions(l.text).map(x => x.word))))]
  const verified = new Set<Field['type']>()
  let conversations = 0, questions = 0, rows = 0, lists = 0, ambiguous = 0, rejected = 0, onExistingItem = 0
  let repeated = 0, unseen = 0
  for (const call of calls) {
    const base = campaigns.find(c => c.id === call.campaignId)?.config
    if (!base || !call.ended || call.status !== 'answered' || !call.transcript.some(l => l.speaker === 'user')) continue
    const before = structuredClone(call)
    const original = localOfferDraft(base, call).result.items
    const boundaries = rowBoundaries(call, original, base.fields, options)
    repeated += boundaries.repeated
    unseen += boundaries.unseen
    const prompts = new Set(call.transcript.filter(l => l.speaker === 'assistant' && !l.source && l.text.includes('?') &&
      l.text.length <= 160).map(l => l.text))
    for (const question of prompts) {
      const type = questionType(question)
      if (!type) continue
      const isAnchor = type === 'enum'
      const field: Field = {
        id: 'response', type, question, label: question, required: true,
        scope: isAnchor ? 'item' : 'contact', ...(isAnchor ? { role: 'item_anchor', options } : {})
      }
      const config: Config = { ...base, fields: [field], rules: [] }
      if (field.scope === 'contact') {
        assert.ok(fieldGuidance(config, []).includes(JSON.stringify(question)))
        assert.equal(fieldGuidance(config, call.transcript), '')
      }
      const { result, mentions } = replay(config, call)
      const auto: Result = localOfferDraft(config, call).result
      assert.ok(isDeepStrictEqual(result.fields, auto.fields))
      assert.ok(isDeepStrictEqual(result.items.map(x => x.fields), auto.items.map(x => x.fields)))
      questions++
      rejected += mentions.filter(m => m.status === 'unclear').length
      assert.equal(new Set(result.items.map(item => item.itemId)).size, result.items.length)
      if (result.items.length > 1) lists++
      rows += result.items.length
      const facts = isAnchor ? result.items.map(item => item.fields[field.id]) : [result.fields[field.id]]
      for (const fact of facts) {
        if (fact.value == null) continue
        assert.ok(compatible(field, fact.value))
        // Reuse only a value already extracted from a real user response.
        const literal = typeof fact.value === 'boolean' ? fact.value ? 'Да' : 'Нет' :
          typeof fact.value === 'number' ? String(fact.value).replace('.', ',') : fact.value
        const stage = config.stages.at(-1)!
        const rule = { id: 'answered', field: field.id, op: 'eq' as const, value: literal,
          stageId: stage.id, action: 'manager_review' as const }
        const published = validate({ ...config, rules: [rule] })
        assert.equal(decide(published, result).stageId, stage.id)
        if (typeof fact.value !== 'number') assert.throws(() =>
          validate({ ...config, rules: [{ ...rule, op: 'gt' }] }), /только для чисел/)
        const source = quoteSource(call.transcript.filter(l => l.speaker === 'user' && l.source !== 'local'), fact)
        assert.ok(source)
        assert.ok(mentions.some(m => m.field === field.id && m.ms === fact.ms && m.status === 'stated'))
        if (field.type === 'number') {
          assert.ok(tradeNumbers(source.line.text).some(n => n.value === fact.value))
          assert.ok(fact.readbackMs != null && fact.confirmedMs != null && fact.readbackMs < fact.confirmedMs)
        }
        if (isAnchor) assert.ok(norm(source.line.text).includes(norm(String(fact.value))))
        verified.add(type)
      }
      if (isAnchor) continue
      // Adding an optional column to a published campaign must preserve
      // every existing lot, its original identity and all its other facts.
      if (original.length && type !== 'date') {
        const extra: Field = { ...field, scope: 'item', required: false }
        const augmented = localOfferDraft({ ...base, fields: [...base.fields, extra] }, call)
        const updated = augmented.result.items
        assert.ok(updated.length === original.length)
        for (const [index, item] of updated.entries()) {
          assert.ok(item.itemId === original[index].itemId)
          const { response: answer, ...unchanged } = item.fields
          assert.ok(isDeepStrictEqual(unchanged, original[index].fields))
          if (answer?.value == null) continue
          assert.ok(augmented.mentions.some(m => m.itemId === item.itemId && m.status === 'stated' &&
            m.ms === answer.ms && m.field === extra.id))
          onExistingItem++
        }
      }
      if (result.fields[field.id].value == null) continue
      const other = { ...field, id: 'alternative' }
      const conflict = replay({ ...config, fields: [field, other] }, call)
      assert.ok(conflict.mentions.length && conflict.mentions.every(m => m.status === 'unclear'))
      assert.ok(Object.values(conflict.result.fields).every(f => f.value == null))
      ambiguous++
    }
    assert.ok(isDeepStrictEqual(before, call))
    conversations++
  }
  t.diagnostic('Разговоров ' + conversations + ', вопросов ' + questions + ', подтверждённых типов ' + verified.size +
    ', строк ' + rows + ', списков ' + lists + ', конфликтов схемы ' + ambiguous + ', спорных ответов ' + rejected +
    ', дополнительных показателей на существующих строках ' + onExistingItem)
  t.diagnostic('Повторных имён в других репликах ' + repeated + ', упоминаний ещё не подтверждённого имени ' + unseen)
  assert.ok(ambiguous && lists && rejected && onExistingItem && repeated && unseen && verified.size === 5)
})
