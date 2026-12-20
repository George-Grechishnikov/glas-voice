import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import type { State } from '../shared.ts'
import { verifyResult } from '../server/analysis.ts'
import { norm, quoteSource, tradeNumbers } from '../server/analysis-language.ts'
import { localOfferDraft } from '../server/offer-draft.ts'

// Read-only replay. No sample dialogue, contact details, amounts or audio
// are included in Git. A prefix ends at an actual utterance boundary.
test('Архив · адреса, повтор цены и два неудачных уточнения по одной позиции', {
  skip: process.env.GLAS_TEST_LOCAL_OFFERS !== '1' && 'Требуется локальный архив'
}, async t => {
  const request = await fetch('http://127.0.0.1:4343/api/state', {
    redirect: 'error', signal: AbortSignal.timeout(6000)
  })
  assert.ok(request.ok)
  const state: State = await request.json()
  let places = 0, conflicts = 0, areas = 0, repeated = 0, failures = 0, noUnit = 0
  let repeatedTowns = 0, corroboratedAreas = 0
  for (const call of state.calls) {
    if (call.status !== 'answered' || !call.ended || !call.schema) continue
    const base = state.campaigns.find(c => c.id === call.campaignId)?.config
    if (!base) continue
    const cfg = { ...base, fields: call.schema.fields, stages: call.schema.stages,
      phone: { ...base.phone, timezone: call.schema.timezone } }
    const before = JSON.stringify(call)
    const { result, mentions } = localOfferDraft(cfg, call)
    const prefix = (n: number) => localOfferDraft(cfg, { ...call, result: null, analysis: undefined,
      transcript: call.transcript.slice(0, n) }).result
    assert.ok(isDeepStrictEqual(result.items, verifyResult(cfg, call, result).items))
    const lines = call.transcript
    const failure = result.evidence?.clarification
    if (failure) {
      const index = lines.findIndex(l => l.speaker === 'user' && l.ms === failure.ms)
      assert.ok(index >= 3 && quoteSource([lines[index]], failure))
      const previous = lines[index - 2]
      assert.ok(previous.speaker === 'user' && lines[index - 1].speaker === 'assistant' && lines[index - 3].speaker === 'assistant')
      const failed = mentions.find(m => m.ms === failure.ms && m.itemId && m.status === 'unclear' &&
        mentions.some(p => p.ms === previous.ms && p.field === m.field && p.itemId === m.itemId && p.status === 'unclear'))
      assert.ok(failed)
      assert.ok(result.items.some(it => it.itemId === failed.itemId && it.fields[failed.field]?.value == null))
      assert.equal(result.action, 'manager_review')
      assert.ok(!prefix(index).evidence?.clarification)
      failures++
    }
    for (const [i, line] of lines.entries()) {
      if (line.speaker !== 'user' || line.source === 'local') continue
      const matches = result.items.filter(it => it.fields.pickup_point?.ms === line.ms)
      const place = line.text.match(/город\s+[а-яё-]+/iu)?.[0]
      const area = line.text.match(/микрорайон\s+[а-яё-]+/iu)?.[0]
      if (place && matches.length) {
        assert.equal(matches.length, 1)
        const fields = matches[0].fields
        assert.ok(fields.pickup_point.value === place && quoteSource([line], fields.pickup_point))
        assert.ok(!fields.pickup_point.confirmedMs)
        if (area) {
          assert.ok(fields.district.value === area && quoteSource([line], fields.district))
          assert.equal(fields.district.ms, line.ms)
          areas++
        }
        places++
      }
      const earlier = lines[i - 2]
      const sameCity = earlier?.speaker === 'user' && place && norm(earlier.text).startsWith(norm(place))
      if (sameCity && norm(line.text).startsWith(norm(place)) && tradeNumbers(line.text).length &&
          tradeNumbers(earlier.text).length && norm(earlier.text) !== norm(line.text)) {
        assert.ok(!prefix(i).items.some(it => it.fields.pickup_point?.ms === earlier.ms))
        assert.equal(matches.length, 1)
        const saved = matches[0].fields.pickup_point
        assert.ok(saved.value === place && !tradeNumbers(place).length && quoteSource([line], saved))
        assert.ok(mentions.some(m => m.ms === earlier.ms && m.field === 'pickup_point' && m.status === 'unclear'))
        assert.equal(result.action, 'manager_review')
        // Remove corroboration on a detached copy. A second ambiguous
        // street alone must not promote the city to a verified field.
        assert.ok(call.transcriptState)
        const trial = { ...call, transcriptState: { ...call.transcriptState, secondPass: [], focusedPass: [] } }
        assert.ok(!localOfferDraft(cfg, trial).result.items.some(it => it.fields.pickup_point?.ms === line.ms))
        repeatedTowns++
      }
      const differentCity = place && !line.source && call.transcriptState?.secondPass?.find(s => {
        const second = s.text.match(/город\s+[а-яё-]+/iu)?.[0]
        return s.ms <= line.ms && s.endMs > line.ms && second && norm(second) !== norm(place)
      })
      if (differentCity) {
        assert.equal(matches.length, 0)
        assert.ok(mentions.some(m => m.ms === line.ms && m.field === 'pickup_point' && m.status === 'unclear'))
        if (area && norm(differentCity.text).includes(norm(area))) {
          const districts = result.items.filter(it => it.fields.district?.ms === line.ms)
          assert.equal(districts.length, 1)
          const saved = districts[0].fields.district
          assert.ok(saved.value === area && quoteSource([line], saved))
          assert.equal(result.action, 'manager_review')
          corroboratedAreas++
        }
        conflicts++
      }
      if (/протеин/iu.test(line.text) && tradeNumbers(line.text).some(n => n.unit === 'missing') &&
          /протеин.*процент/iu.test(lines[i + 1]?.text ?? '')) {
        const mention = mentions.find(m => m.ms === line.ms && m.field === 'protein')
        assert.ok(mention?.reason && mention.status === 'unclear')
        assert.ok(!prefix(i + 2).items.some(it => it.fields.protein?.ms === line.ms))
        noUnit++
      }
      const prompt = lines[i - 1]
      if (prompt?.speaker !== 'assistant' || !/повтор|продублир|подтверд|сверим/iu.test(prompt.text)) continue
      const terms = tradeNumbers(line.text)
      const rate = terms.find(n => n.role === 'price' && n.currency === 'RUB' && n.unit === 'missing')
      if (!rate || !terms.some(n => n.role === 'volume' && n.unit === 't')) continue
      const old = prefix(i).items.filter(it => it.fields.price?.value === rate.value)
      if (old.length !== 1) continue
      const prior = old[0].fields.price
      const saved = result.items.find(it => it.itemId === old[0].itemId)?.fields.price
      assert.ok(isDeepStrictEqual(prior, saved))
      assert.ok(quoteSource(lines.filter(l => l.speaker === 'user' && l.ms < line.ms), prior))
      repeated++
    }
    assert.ok(before === JSON.stringify(call))
  }
  t.diagnostic('Пунктов отгрузки ' + places + ', районов ' + areas + ', расхождений в городе ' + conflicts +
    ', подтверждённых районов при спорном городе ' + corroboratedAreas + ', повторов города со спорной улицей ' + repeatedTowns +
    ', повторов ставки ' + repeated + ', повторных уточнений ' + failures + ', пропусков единицы ' + noUnit)
  assert.ok(places && areas && conflicts && repeated && failures && noUnit && repeatedTowns && corroboratedAreas)
})
