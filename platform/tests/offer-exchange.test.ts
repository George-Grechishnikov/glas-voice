import test from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { recognitionReview, type Call, type State } from '../shared.ts'
import { archiveVersions } from './archived-config.ts'
import { verifyResult } from '../server/analysis.ts'
import { vat } from '../server/analysis-field.ts'
import { tradeNumbers } from '../server/analysis-language.ts'
import { localReview } from '../server/local-review.ts'
import { livePlan } from '../server/live-conversation.ts'
import { checkAcceptance } from './check-acceptance.ts'

// Only an opt-in, read-only replay. Discover the exchange by its structure.
// Neither the expected numbers nor the seller's words are stored here.
async function exchange() {
  const res = await fetch('http://127.0.0.1:4343/api/state', { redirect: 'error', signal: AbortSignal.timeout(6000) })
  assert.ok(res.ok)
  const state: State = await res.json()
  const call = state.calls.find(c => c.gigaSpeechkit && c.recording && c.ended && c.transcriptState?.gigaStatus === 'processed' &&
    c.transcript.some(l => l.speaker === 'assistant' && /в какой валюте/iu.test(l.text)) &&
    c.transcript.some(l => l.speaker === 'user' && /ндс нет/iu.test(l.text)) &&
    c.transcript.some(l => l.speaker === 'user' && /рубл.+ндс.+%/iu.test(l.text)))
  assert.ok(call?.schema)
  const config = await archiveVersions()(call)
  const { result, analysis } = localReview(config, call)
  const first = result.items.find(it => it.fields.price?.audio?.clarification === 'currency')
  const second = result.items.find(it => it.fields.vat?.audio?.clarification === 'tax_rate')
  assert.ok(first && second && first !== second)
  return { call, config, result, analysis, first, second }
}

if (process.env.GLAS_TEST_LOCAL_OFFERS === '1') {
  test('Архив · раздельная валюта и уточнённый НДС сохраняются по своим партиям без клика менеджера', async () => {
    const { call, config, result, analysis, first, second } = await exchange()
    checkAcceptance(config, call, analysis, result)
    for (const { fields, itemId } of [first, second]) {
      assert.ok(result.acceptance?.terms.includes(itemId))
      assert.equal(fields.price.value, tradeNumbers(fields.price.quote!)[0]?.value)
      assert.equal(fields.price.confirmedMs, undefined)
      assert.equal(fields.vat.confirmedMs, undefined)
    }
    assert.equal(vat(String(first.fields.vat.value)), false)
    assert.equal(vat(String(second.fields.vat.value)), true)
    const repeated = tradeNumbers(second.fields.vat.quote!)
    assert.equal(repeated[0].value, second.fields.price.value)
    assert.equal(repeated[1].unit, '%')
    assert.equal(repeated[1].value, tradeNumbers(String(second.fields.vat.value))[0].value)
    const conflict = recognitionReview(call, result)
    assert.ok(conflict.resolved.some(r => r.replacement === second.fields.vat))
    assert.equal(result.acceptance?.card, false)
    assert.equal(result.action, 'manager_review')
    assert.ok(isDeepStrictEqual(verifyResult(config, call, result).items, result.items))
  })

  test('Архив · удаление первичного ответа снимает только зависящие от него факты', async () => {
    const { call, config, result, first, second } = await exchange()
    function check(copy: Call, id: string, field: string) {
      const other = id === first.itemId ? second : first
      const fresh = localReview(config, copy).result
      assert.ok(!fresh.acceptance?.terms.includes(id))
      for (const r of [fresh, verifyResult(config, copy, result)]) {
        assert.ok(r.items.find(row => row.itemId === id)?.fields[field]?.value == null)
        const row = r.items.find(it => it.itemId === other.itemId)
        assert.ok(row)
        for (const key of ['price', 'vat']) assert.ok(isDeepStrictEqual(row.fields[key], other.fields[key]))
      }
    }
    for (const [item, key] of [[first, 'price'], [first, 'vat'], [second, 'vat']] as const) {
      const fact = item.fields[key]
      for (const evidence of [fact, ...(fact.related ?? [])]) {
        const copy = structuredClone(call)
        copy.transcript = copy.transcript.filter(l => l.ms !== evidence.ms)
        check(copy, item.itemId, key)
      }
    }
    for (const ms of [second.fields.vat.ms, second.fields.vat.audio!.supersedesMs]) {
      const copy = structuredClone(call)
      copy.transcriptState!.gigaPass = copy.transcriptState!.gigaPass!.filter(g => g.ms !== ms)
      check(copy, second.itemId, 'vat')
    }
  })

  test('Архив · защита до озвучивания отклоняет перенос налога и повтор недоступного показателя', async () => {
    const { call, config, first, analysis } = await exchange()
    const lines = call.transcript
    const inspect = (ms: number) => {
      const i = lines.findIndex(l => l.ms === ms)
      const next = lines[i + 1]
      assert.ok(lines[i].speaker === 'user' && next.speaker === 'assistant')
      const plan = livePlan(lines.slice(0, i + 1), lines[i].text, lines[i - 1].text, lines[i - 2].text,
        config.phone.timezone, undefined, undefined, config.phone.voice, false, config)
      const text = plan.guard(next.text)
      assert.ok(text && text !== next.text)
      return { text, reason: plan.blocked }
    }
    const tax = inspect(first.fields.vat.ms!)
    assert.equal(tax.reason, 'wrongLot')
    assert.doesNotMatch(tax.text, /ндс|рубл/iu)
    const missing = analysis.mentions.filter(m => m.field === 'moisture' && m.status === 'unclear')
    assert.ok(missing.length >= 2)
    for (const m of missing) {
      const reply = inspect(m.ms)
      assert.equal(reply.reason, 'alreadyKnown')
      assert.doesNotMatch(reply.text, /влажност|этот показатель/iu)
    }
  })
}
