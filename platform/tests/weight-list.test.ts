import test from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import type { Call, ListeningSegment, State } from '../shared.ts'
import { cropMentions } from '../language/crops.ts'
import { tradeNumbers } from '../server/analysis-language.ts'
import { cropStem, sellerAnchors } from '../server/analysis-lot.ts'
import { listWeight } from '../server/weight-list.ts'

const archived = { skip: process.env.GLAS_TEST_LOCAL_OFFERS !== '1' && 'Требуется локальная история' }

test('Архив · обрезанное название в списке масс требует двух источников и сверки суммы', archived, async t => {
  const response = await fetch('http://127.0.0.1:4343/api/state', {
    redirect: 'error', signal: AbortSignal.timeout(6000)
  })
  assert.ok(response.ok)
  const state: State = await response.json()
  let verified = 0, rejected = 0
  for (const call of state.calls) {
    const s = call.transcriptState
    if (!call.recording || !s?.secondPass?.length) continue
    const before = structuredClone(call)
    const anchors = sellerAnchors(call.transcript, [])
    for (const [index, line] of call.transcript.entries()) {
      if (line.speaker !== 'user' || line.source) continue
      const parts = line.text.split(/[,;]\s+(?:и\s+)?|\s+и\s+/iu).map(p => p.trim())
      if (parts.length !== 2) continue
      for (const [i, quote] of parts.entries()) {
        const [weight] = tradeNumbers(quote)
        if (!weight || cropMentions(quote).length) continue
        const fact = { ms: line.ms, quote, value: weight.value }
        for (const own of anchors) {
          const proof = listWeight(call, fact, own, anchors)
          if (!proof) continue
          assert.equal(proof.ms, line.ms)
          assert.equal(proof.quote, quote)
          assert.equal(proof.value, weight.value)
          assert.equal(proof.confirmedMs, undefined)
          const next = call.transcript[index + 1]
          assert.ok(next.speaker === 'assistant' && next.ms === proof.readbackMs)
          const audio = proof.audio
          assert.ok(audio)
          const replay: ListeningSegment[] | undefined = audio.method === 'context' ? s.secondPass : s.focusedPass
          const row: ListeningSegment | undefined = replay?.find(r => r.ms === audio.ms && r.endMs === audio.endMs && r.text.trim())
          assert.ok(row)
          const names = cropMentions(row.text)
          const amounts = tradeNumbers(row.text)
          assert.equal(names.length, 2)
          assert.equal(amounts.length, 2)
          assert.equal(cropStem(names[i].word), own)
          assert.ok(amounts.every(n => n.unit === 't' && !n.superseded))
          assert.equal(amounts[i].value, weight.value)
          const total = tradeNumbers(next.text.split(':')[0])
          assert.equal(total[0].value, amounts[0].value + amounts[1].value)
          verified++

          // Remove one real source at a time. Even a previously accepted
          // fact must not authorize its own revalidation without the audio.
          const without = (ms: number) => ({ ...call, transcript: call.transcript.filter(l => l.ms !== ms) })
          const earlier = proof.related?.find(r => r.ms < line.ms)
          assert.ok(earlier)
          const noSecond: Call = { ...call, transcriptState: { ...s, secondPass: [] } }
          for (const partial of [without(earlier.ms), without(next.ms), noSecond]) {
            assert.equal(listWeight(partial, proof, own, anchors), undefined)
            rejected++
          }
          assert.equal(listWeight(call, proof, cropStem(names[1 - i].word), anchors), undefined)
          rejected++
        }
      }
    }
    assert.ok(isDeepStrictEqual(before, call))
  }
  assert.ok(verified > 0)
  t.diagnostic('Обрезанных названий с аудиоподтверждением ' + verified + ', отклонено неполных привязок ' + rejected)
})
