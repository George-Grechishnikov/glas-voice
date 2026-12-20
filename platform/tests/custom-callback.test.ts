import test from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import type { Field, State } from '../shared.ts'
import { quoteSource } from '../server/analysis-language.ts'
import { verifyResult } from '../server/analysis-result.ts'
import { callbackRequest } from '../server/callback.ts'
import { localOfferDraft } from '../server/offer-draft.ts'

// Only the campaign schema changes. Replay the caller's exact turns,
// including prefixes of the real conversation before the day was given.
if (process.env.GLAS_TEST_LOCAL_OFFERS === '1') test('Архив · перезвон в своём поле требует даты и времени от собеседника', async t => {
  const response = await fetch('http://127.0.0.1:4343/api/state', { redirect: 'error', signal: AbortSignal.timeout(6000) })
  assert.ok(response.ok)
  const { calls, campaigns }: State = await response.json()
  const field: Field = { id: 'return_clock', scope: 'contact', type: 'datetime', required: false, label: 'Дата и время перезвона' }
  const other: Field = { ...field, id: 'delivery_clock', label: 'Дата и время отгрузки' }
  const options = { resolveCallback: true }
  let total = 0, split = 0, onlyClock = 0, cancelled = 0, incomplete = 0
  for (const call of calls) {
    const base = campaigns.find(c => c.id === call.campaignId)?.config
    if (!base || !call.ended || call.status !== 'answered' || !call.transcript.some(l => l.speaker === 'user')) continue
    const before = structuredClone(call)
    const original = call.schema ? { ...base, fields: call.schema.fields, stages: call.schema.stages,
      phone: { ...base.phone, timezone: call.schema.timezone } } : base
    const config = { ...original, fields: [...original.fields, field, other] }
    const baseline = localOfferDraft(original, call, options).result
    const { result, mentions } = localOfferDraft(config, call, options)
    const replay = verifyResult(config, call, result)
    assert.ok(isDeepStrictEqual(call, before))
    assert.ok(baseline.callbackAt === result.callbackAt && baseline.callbackAt === replay.callbackAt)
    assert.ok(result.fields[other.id]?.value == null && replay.fields[other.id]?.value == null)
    const found = mentions.filter(m => m.field === field.id)
    const request = callbackRequest(config, call)
    total++
    if (request.kind !== 'timed' || !request.explicitDay) {
      if (request.kind === 'timed') onlyClock++
      if (request.kind === 'cancel') cancelled++
      assert.ok(!found.length && result.fields[field.id]?.value == null && replay.fields[field.id]?.value == null)
      continue
    }
    const proof = request.proof
    assert.ok(isDeepStrictEqual(result.fields[field.id], proof) && isDeepStrictEqual(replay.fields[field.id], proof))
    assert.ok(result.fields[field.id] === result.evidence?.callback)
    assert.ok(found.length === 1 && found[0].ms === proof.ms && found[0].quote === proof.quote)
    assert.ok(isDeepStrictEqual(found[0].related, proof.related))
    const callers = call.transcript.filter(line => line.speaker === 'user' && line.source !== 'local')
    for (const part of [...proof.related ?? [], proof]) assert.ok(quoteSource(callers, part))
    const duplicate = { ...field, id: 'requested_clock', label: 'Когда перезвонить' }
    const both = { ...config, fields: [...config.fields, duplicate] }
    const ambiguous = localOfferDraft(both, call, options).result
    assert.ok(ambiguous.fields[field.id]?.value == null && ambiguous.fields[duplicate.id]?.value == null)
    if (!proof.related?.length) continue
    split++
    for (const part of proof.related) {
      const end = call.transcript.findIndex(l => l.speaker === 'user' && l.ms === part.ms)
      assert.ok(end >= 0)
      const prefix = { ...call, transcript: call.transcript.slice(0, end + 1) }
      const partial = callbackRequest(config, prefix)
      if (partial.kind === 'timed' && partial.explicitDay) continue
      assert.ok(localOfferDraft(config, prefix, options).result.fields[field.id]?.value == null)
      assert.ok(verifyResult(config, prefix, result).fields[field.id]?.value == null)
      incomplete++
    }
  }
  assert.ok(split && onlyClock && cancelled && incomplete)
  t.diagnostic('Разговоров ' + total + ', составных дат ' + split + ', только время ' + onlyClock +
    ', отмен ' + cancelled + ', неполных фрагментов ' + incomplete)
})
