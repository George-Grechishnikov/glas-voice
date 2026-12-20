import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { fieldRole } from '../field-roles.ts'
import type { AnalysisReceipt, Call, Config, Fact, Result } from '../shared.ts'
import { assessOffer } from '../server/offer-acceptance.ts'
import { empty } from '../server/analysis-field.ts'

// Exercise the actual acceptance rules on the unmodified campaign. To
// check dependency on evidence, remove one existing field at a time.
export function checkAcceptance(config: Config, call: Call, analysis: AnalysisReceipt, result: Result) {
  const receipt = result.acceptance
  if (!receipt) return
  const snapshot = structuredClone({ call, analysis, result })
  const commercial = config.fields.filter(f => f.scope === 'item' &&
    ['culture', 'price', 'volume', 'vat'].includes(fieldRole(f) ?? ''))
  assert.equal(new Set(receipt.terms).size, receipt.terms.length)
  for (const id of receipt.terms) {
    const item = result.items.find(it => it.itemId === id)
    assert.ok(item)
    assert.equal(commercial.length, 4)
    for (const f of commercial) {
      const field: Fact = item.fields[f.id]
      assert.ok(!empty(field.value) && field.audio?.method !== 'gap' && field.audio?.clarification !== 'split')
      assert.ok(call.transcript.some(l => l.speaker === 'user' && l.source !== 'local' &&
        field.ms === l.ms && field.quote && l.text.includes(field.quote)))
      const copy = structuredClone(result)
      delete copy.items.find(it => it.itemId === id)!.fields[f.id]
      const replay = assessOffer(config, call, copy, analysis)
      assert.ok(!replay.acceptance?.terms.includes(id))
      assert.ok(!replay.acceptance?.card)
    }
  }
  assert.equal(receipt.card, result.action === 'complete')
  if (receipt.card) {
    assert.ok(call.recording && call.transcriptState?.complete && !call.edited)
    assert.equal(result.refusal, 'active')
    assert.ok(!result.callbackAt && !result.conversationDeclined)
    assert.ok(!analysis.priceCandidates?.length && !analysis.gapPriceConflicts?.length)
    for (const f of config.fields.filter(f => f.required)) {
      const rows = f.scope === 'item' ? result.items : [result]
      assert.ok(rows.length && rows.every(r => !empty(r.fields[f.id]?.value)))
    }
  }
  assert.ok(isDeepStrictEqual({ call, analysis, result }, snapshot))
}
