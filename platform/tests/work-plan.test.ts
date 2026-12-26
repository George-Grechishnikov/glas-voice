import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { blockedNumbers, workPlan } from '../work-plan.ts'
import type { Contact, State } from '../shared.ts'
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
