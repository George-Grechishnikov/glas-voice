import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { cardsFor, contactForCall } from '../src/activity.ts'
import { blockedNumbers, workPlan } from '../work-plan.ts'
import { hasProvisionalFacts, type Contact, type State } from '../shared.ts'
import { setPausedPlan } from '../server/contact-stage.ts'
import { planCallback } from '../server/follow-up.ts'
import { agro, campaign } from '../server/domain.ts'

test('Пустая кампания не создаёт ни задач, ни разрешений', () => {
  const c = campaign(agro())
  const before = structuredClone(c)
  assert.deepEqual(workPlan(c, [], [], new Set(), Date.now()), [])
  assert.deepEqual(c, before)
})

const path = process.env.GLAS_JOURNAL_SNAPSHOT
test('История CRM · приоритет, дедлайн и запрет проверяются на тех же реальных контактах', {
  skip: !path && 'Требуется GLAS_JOURNAL_SNAPSHOT с контактами и согласованными перезвонами'
}, async t => {
  const state: State = JSON.parse(await readFile(path!, 'utf8'))
  const before = JSON.stringify(state)
  const { contacts, calls, campaigns } = state
  const bans = blockedNumbers(contacts, calls)
  let callbacks = 0, replayed = 0, stopped = 0
  for (const c of campaigns) {
    const current = contacts.filter(p => p.campaignId === c.id)
    const plan = workPlan(c, contacts, calls, bans, Date.now())
    assert.deepEqual(plan.map(row => row.contactId).sort(), current.map(p => p.id).sort())
    for (const contact of current) {
      if (bans.has(contact.phone)) {
        assert.equal(plan.find(row => row.contactId === contact.id)?.kind, 'blocked')
        stopped++
      }
      const history = calls.filter(a => a.contactId === contact.id && a.campaignId === c.id && a.source === 'platform')
      for (const a of history) {
        if (!a.ended) continue
        const time = Date.parse(a.ended)
        const p: Contact = { ...contact, status: a.status, lastCallId: a.id, result: a.result, nextAction: a.result?.action }
        const atCall = blockedNumbers([p], [a])
        if (a.result?.callbackAt) planCallback(c.config, p, a, false, time)
        const evaluate = (now: number) => workPlan(c, [p], [a], atCall, now)
        const initial = structuredClone(p)
        const items = evaluate(time)
        assert.deepEqual(evaluate(time), items)
        assert.equal(items.length, 1)
        const [row] = items
        assert.equal(row.callId, a.id)
        if (atCall.has(p.phone)) assert.equal(row.kind, 'blocked')
        if (p.callbackJob && p.scheduled && !atCall.has(p.phone)) {
          const due = Date.parse(p.scheduled)
          assert.equal(evaluate(due + 59_999)[0].kind, 'schedule')
          const [expired] = evaluate(due + 60_000)
          assert.equal(expired.kind, 'overdue')
          assert.equal(expired.priority, 0)
          assert.equal(expired.owner, 'manager')
          assert.equal(expired.dueAt, new Date(due).toISOString())
          assert.notEqual(row.id, expired.id)
          if (bans.has(p.phone)) assert.equal(workPlan(c, [p], [a], bans, due + 60_000)[0].kind, 'blocked')
          callbacks++
        }
        assert.deepEqual(p, initial)
        replayed++
      }
    }
  }
  assert.ok(replayed > 0 && callbacks > 0 && stopped > 0, 'Нужны попытки, перезвоны и отказ из истории CRM')
  assert.equal(JSON.stringify(state), before)
  t.diagnostic('Попыток ' + replayed + ', перезвонов ' + callbacks + ', контактов с запретом ' + stopped)
})

test('План отличает пропущенное время от ручной отмены и ведёт к верной записи', {
  skip: !path && 'Требуется GLAS_JOURNAL_SNAPSHOT'
}, async t => {
  const { contacts, calls, campaigns }: State = JSON.parse(await readFile(path!, 'utf8'))
  const bans = blockedNumbers(contacts, calls)
  let replayed = 0, stopped = 0, unrelated = 0
  for (const call of calls) {
    const result = call.result
    if (!result?.callbackAt || result.evidence?.callback?.value !== result.callbackAt ||
        call.source !== 'platform' || !call.ended || call.status !== 'answered') continue
    const campaign = campaigns.find(c => c.id === call.campaignId)
    const contact = contacts.find(p => p.id === call.contactId && p.phone === call.phone)
    if (!campaign || !contact) continue
    // Replay a saved result before its follow-up entered the queue.
    const p: Contact = { ...contact, status: call.status, lastCallId: call.id, result,
      nextAction: result.action, scheduled: null }
    const due = Date.parse(result.callbackAt)
    const after = due + 60_000
    const atCall = blockedNumbers([p], [call])
    const evaluate = (now: number) => workPlan(campaign, [p], [call], atCall, now)[0]
    assert.equal(evaluate(due).kind, 'schedule')
    assert.equal(evaluate(after).kind, 'overdue')
    assert.equal(evaluate(after).owner, 'manager')
    assert.equal(evaluate(after).callId, call.id)
    assert.equal(evaluate(after).dueAt, result.callbackAt)
    assert.equal(p.scheduled, null)
    const refusal = calls.find(a => a.source === 'platform' && a.campaignId === campaign.id &&
      a.contactId === p.id && a.phone === p.phone && a.result && a.result.refusal !== 'active')
    if (refusal) {
      const [local] = workPlan(campaign, [p], [call, refusal], bans, after)
      assert.equal(local.kind, 'blocked')
      assert.equal(local.callId, refusal.id)
      const [external] = workPlan(campaign, [p], [call], bans, after)
      assert.equal(external.kind, 'blocked')
      assert.equal(external.callId, undefined)
      stopped++
    }
    const other = calls.find(a => a.source !== 'platform' || a.campaignId !== campaign.id ||
      a.contactId !== p.id || a.phone !== p.phone)
    if (other) {
      const stale = { ...p, lastCallId: other.id, scheduled: result.callbackAt }
      const [issue] = workPlan(campaign, [stale], [call, other], atCall, after)
      assert.equal(issue.kind, 'error')
      assert.equal(issue.callId, undefined)
      assert.equal(issue.dueAt, undefined)
      unrelated++
    }
    setPausedPlan(p, null, false)
    assert.notEqual(evaluate(after).kind, 'overdue')
    assert.equal(evaluate(after).dueAt, undefined)
    replayed++
  }
  assert.ok(replayed, 'В истории нужны согласованные даты с подтверждением в записи')
  t.diagnostic('Восстановление и отмена ' + replayed + ', стоп-лист ' + stopped + ', чужая запись ' + unrelated)
})

test('Карточка и журнал не связывают запись без совпадения кампании и номера', {
  skip: !path && 'Требуется GLAS_JOURNAL_SNAPSHOT с контактами и записями'
}, async () => {
  const { contacts, calls }: State = JSON.parse(await readFile(path!, 'utf8'))
  const call = calls.find(a => a.source === 'platform' && a.result && a.phone &&
    contacts.some(p => p.id === a.contactId && p.phone === a.phone && p.campaignId === a.campaignId))
  assert.ok(call?.result)
  const owner = contacts.find(p => p.id === call.contactId)!
  const contact = { ...owner, lastCallId: call.id, result: call.result }
  const people = new Map([[owner.id, contact]])
  assert.equal(contactForCall(call, people), contact)
  assert.equal(cardsFor([contact], [call])[0]?.call, call)
  for (const invalid of [{ ...call, phone: '' }, { ...call, campaignId: '' }]) {
    assert.equal(contactForCall(invalid, people), undefined)
    const rows = cardsFor([contact], [invalid])
    assert.ok(rows.every(row => !row.result && !row.call && !row.attempt))
  }
})

test('Автоматический итог доступен без ручной приёмки, отсутствие результата остаётся ошибкой', {
  skip: !path && 'Требуется GLAS_JOURNAL_SNAPSHOT'
}, async t => {
  const state: State = JSON.parse(await readFile(path!, 'utf8'))
  const before = JSON.stringify(state)
  let automatic = 0, drafts = 0, failures = 0, empty = 0
  for (const call of state.calls) {
    if (call.source !== 'platform' || !call.ended) continue
    const campaign = state.campaigns.find(c => c.id === call.campaignId)
    const owner = state.contacts.find(c => c.id === call.contactId && c.phone === call.phone)
    if (!owner || !campaign) continue
    const result = call.result
    const p: Contact = { ...owner, status: call.status, lastCallId: call.id, result,
      nextAction: result?.action, scheduled: null }
    const time = Date.parse(call.ended)
    const [row] = workPlan(campaign, [p], [call], blockedNumbers([p], [call]), time)
    if (call.status === 'failed' || call.analysis?.status === 'failed') {
      assert.equal(row.kind, 'error')
      assert.equal(row.owner, 'manager')
      failures++
      continue
    }
    if (call.status !== 'answered' || call.analysis?.status !== 'completed' ||
        result?.action !== 'manager_review' || result.refusal !== 'active' || result.conversationDeclined ||
        result.callbackAt || result.evidence?.callback || result.reason.startsWith('Правило ') ||
        result.items.some(i => i.fields.buyer_quote_request?.value)) continue
    assert.equal(row.owner, 'closed')
    assert.equal(row.callId, call.id)
    if (hasProvisionalFacts(result)) {
      assert.equal(row.kind, 'conflict')
      // A removed CRM stage takes precedence over a preliminary field.
      const moved = { ...p, stageOverride: { id: null, version: campaign.version, callId: call.id, updatedAt: call.ended } }
      assert.equal(workPlan(campaign, [moved], [call], new Set(), time)[0].kind, 'stage')
      drafts++
    } else if (!result.items.length && Object.values(result.fields).every(f => f.value == null)) {
      assert.equal(row.kind, 'review')
      assert.match(row.reason, /значений для полей CRM нет/iu)
      empty++
    }
    // Simulate an interrupted write by withholding just the result.
    const [lost] = workPlan(campaign, [{ ...p, result: null }], [{ ...call, result: null }], new Set(), time)
    assert.equal(lost.owner, 'manager')
    assert.equal(lost.kind, 'error')
    automatic++
  }
  assert.ok(automatic && failures, 'Нужны реальные разговоры и неудачные попытки')
  assert.equal(JSON.stringify(state), before)
  t.diagnostic('Автоматических итогов ' + automatic + ', с черновиками ' + drafts +
    ', без извлечённых полей ' + empty + ', сбоев ' + failures)
})
