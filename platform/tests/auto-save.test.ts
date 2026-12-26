import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { provisionalFact, type Call, type Config, type State } from '../shared.ts'
import { cardsFor } from '../src/activity.ts'
import { verifyResult } from '../server/analysis.ts'
import { localBackup, restoreMissingReview } from '../server/call-completion.ts'
import { nextContact } from '../server/domain.ts'
import { reviewAfterCall } from '../server/local-review.ts'
import { assessOffer } from '../server/offer-acceptance.ts'

const archive = process.env.GLAS_CRM_STATE
const journal = process.env.GLAS_JOURNAL_SNAPSHOT

function schema(state: State, call: Call): Config | undefined {
  const cfg = state.campaigns.find(c => c.id === call.campaignId)?.config
  if (!cfg || !call.schema) return cfg
  return { ...cfg, fields: call.schema.fields, stages: call.schema.stages,
    phone: { ...cfg.phone, timezone: call.schema.timezone } }
}

test('Пропущенный разбор · локальная сверка восстанавливает пустые карточки, не меняя готовые', {
  skip: !archive && 'Нужен архив GLAS_CRM_STATE'
}, async t => {
  const state: State = JSON.parse(await readFile(archive!, 'utf8'))
  let previous = 0, restored = 0, items = 0, prices = 0, unchanged = 0
  for (const original of state.calls) {
    const cfg = schema(state, original)
    if (!cfg) continue
    const call = structuredClone(original)
    localBackup(cfg, call)
    if (call.analysis?.localBackup) previous += call.result?.items.length ?? 0
    const before = structuredClone(call)
    restoreMissingReview(cfg, call, false)
    if (isDeepStrictEqual(before, call)) {
      unchanged++
      continue
    }
    assert.ok(!before.analysis && !before.edited && before.recording && before.ended)
    assert.ok(before.result?.action === 'manager_review' && before.result.refusal === 'active')
    assert.ok(!before.result.items.length && !before.result.callbackAt && !before.result.conversationDeclined)
    assert.ok(call.analysis?.localBackup && call.result?.action === 'manager_review')
    assert.ok(!call.result.acceptance && !call.result.callbackAt)
    assert.ok(isDeepStrictEqual(call.transcript, before.transcript) && isDeepStrictEqual(call.tools, before.tools))
    const verified = verifyResult(cfg, call, call.result)
    assert.ok(isDeepStrictEqual(verified.items, call.result.items) && isDeepStrictEqual(verified.fields, call.result.fields))
    const card = cardsFor([], [call])[0]
    assert.ok(card?.call?.id === call.id && isDeepStrictEqual(card.result, call.result))
    restored++
    items += call.result.items.length
    for (const { fields } of call.result.items) {
      const price = fields.price
      if (price?.value == null || provisionalFact(price)) continue
      assert.ok(price.quote && call.transcript.some(line => line.speaker === 'user' && line.source !== 'local' &&
        line.ms === price.ms && line.text.includes(price.quote!)))
      prices++
    }
    const once = structuredClone(call)
    restoreMissingReview(cfg, call, false)
    assert.ok(isDeepStrictEqual(once, call))

    // The same transcript may survive a cancelled job. Keep the failure and its facts only.
    const cancelled = structuredClone(before)
    restoreMissingReview(cfg, cancelled, true)
    assert.ok(cancelled.analysis?.status === 'failed' && cancelled.analysis.localBackup && cancelled.result)
    assert.ok(isDeepStrictEqual(cancelled.result.items, once.result?.items))
    const decision = assessOffer(cfg, cancelled, cancelled.result, cancelled.analysis)
    assert.ok(decision.action === 'manager_review' && !decision.callbackAt &&
      !decision.acceptance?.card && !decision.acceptance?.terms.length)
    for (const protectedCall of [{ ...before, edited: true }, { ...before, recording: false }, { ...before, ended: null }]) {
      const copy = structuredClone(protectedCall)
      restoreMissingReview(cfg, copy, false)
      assert.ok(isDeepStrictEqual(copy, protectedCall))
    }
  }
  assert.ok(restored && unchanged && items && prices)
  t.diagnostic('В резервном разборе было позиций ' + previous + ', добавлено ' + items +
    ' в ' + restored + ' карточках, цен с репликой продавца ' + prices + ', без изменений ' + unchanged)
})

test('Автозапись · результат разговора переходит в контакт и виден в CRM без правок менеджера', {
  skip: !journal && 'Нужен снимок GLAS_JOURNAL_SNAPSHOT'
}, async t => {
  const state: State = JSON.parse(await readFile(journal!, 'utf8'))
  let conversations = 0, offers = 0, items = 0, terms = 0
  for (const original of state.calls) {
    if (original.status !== 'answered' || !original.recording || !original.ended || original.edited ||
        !original.transcript.some(l => l.speaker === 'user' && l.source !== 'local' && l.text.trim())) continue
    const cfg = schema(state, original)
    const contact = state.contacts.find(c => c.id === original.contactId && c.campaignId === original.campaignId &&
      c.phone === original.phone)
    if (!cfg || !contact) continue
    const copy = structuredClone(original)
    const draft = reviewAfterCall(cfg, copy)
    assert.equal(draft.analysis.status, 'completed')
    const finished: Call = { ...copy, ...draft }
    const before = structuredClone(finished)
    restoreMissingReview(cfg, finished, false)
    assert.ok(isDeepStrictEqual(before, finished))
    const next = nextContact(cfg, structuredClone(contact), finished)
    const card = cardsFor([next], [finished])[0]
    assert.ok(next.lastCallId === finished.id && isDeepStrictEqual(next.result, draft.result))
    assert.ok(card?.call?.id === finished.id && isDeepStrictEqual(card.result, draft.result))
    conversations++
    if (!draft.result.items.length) continue
    offers++
    items += draft.result.items.length
    terms += draft.result.acceptance?.terms.length ?? 0
  }
  assert.ok(conversations && offers && items)
  t.diagnostic('Разговоров ' + conversations + ', с предложениями ' + offers +
    ', позиций в карточках ' + items + ', наборов принятых условий ' + terms)
})
