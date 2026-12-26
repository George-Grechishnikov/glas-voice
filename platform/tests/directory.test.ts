import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import type { State } from '../shared.ts'
import { journalAnswers } from '../src/activity.ts'
import { createDraft, templateCatalog } from '../server/campaign-creation.ts'
import { agro, campaign } from '../server/domain.ts'
import { campaignFromHash, workspaceHash } from '../src/workspace-link.ts'
import { campaignIndex, directoryRows, draftSteps, initialDirectory } from '../src/campaign-directory.ts'

test('История браузера различает кампании, в том числе на одном и том же экране', () => {
  const id = campaign(agro()).id
  for (const [page, section] of [['results', 'review'], ['results', 'board'], ['campaigns','rules'], ['history', 'answered'], ['phone', 'contacts'], ['results', 'table'], ['results', 'tasks']]) {
    assert.equal(campaignFromHash(workspaceHash(page, section, id)), id)
  }
  assert.equal(campaignFromHash(workspaceHash('history', undefined, id)), id)
  assert.equal(campaignFromHash('#results/table/' + id), id)
  assert.equal(campaignFromHash('#history/' + id + '/1'), undefined)
  assert.equal(workspaceHash('campaigns', 'all', id), '#campaigns/all')
})

test('Отбор черновиков, активность и избранное не меняют исходные документы кампаний', () => {
  const published = campaign(agro())
  const draft = campaign(agro(), 0)
  const campaigns = [published, draft]
  const before = structuredClone(campaigns)
  const rows = campaignIndex({ campaigns, contacts: [], calls: [], active: null, phone: {} })
  const marked = new Set([draft.id])
  assert.equal(directoryRows(rows, initialDirectory, marked)[0].id, draft.id)
  assert.deepEqual(directoryRows(rows, { ...initialDirectory, scope: 'draft', search: draft.draft.goal }, marked).map(r => r.id), [draft.id])
  assert.equal(directoryRows(rows, { ...initialDirectory, scope: 'review' }, marked).length, 0)
  assert.deepEqual(campaigns, before)
})

test('Новый черновик показывает только незаполненные разделы, в порядке проверки публикации', () => {
  for (const preset of templateCatalog()) {
    const c = createDraft({ name: preset.name, template: preset.template })
    const before = structuredClone(c)
    const [row] = campaignIndex({ campaigns: [c], calls: [], contacts: [], active: null, phone: {} })
    assert.deepEqual(row.steps.map(s => s.area), preset.template === 'empty' ? ['script', 'fields', 'rules'] : [])
    assert.deepEqual(c, before)
    if (preset.template === 'empty') continue
    const withoutName = { ...c.draft, name: '' }
    assert.deepEqual(draftSteps(withoutName).map(s => s.area), ['script'])
    const words = [c.draft.manager, c.draft.name].join(' ')
    assert.equal(directoryRows([row], { ...initialDirectory, search: words }, new Set()).length, 1)
  }
})

const path = process.env.GLAS_JOURNAL_SNAPSHOT
test('Срочный перезвон виден перед свежим избранным черновиком. Отбор считает кампании один раз', {
  skip: !path && 'Требуется GLAS_JOURNAL_SNAPSHOT'
}, async () => {
  const state: State = JSON.parse(await readFile(path!, 'utf8'))
  const call = state.calls.find(c => c.contactId && c.result?.callbackAt && c.result.evidence?.callback?.value === c.result.callbackAt)
  assert.ok(call?.result?.callbackAt)
  const owner = state.contacts.find(p => p.id === call.contactId)
  const target = state.campaigns.find(c => c.id === call.campaignId)
  assert.ok(owner && target)
  const draft = campaign(agro(), 0)
  const rows = campaignIndex({
    campaigns: [draft, target], phone: state.phone, active: null, calls: [call],
    contacts: [{ ...owner, lastCallId: call.id, status: call.status, result: call.result,
      nextAction: call.result.action, scheduled: null }]
  }, Date.parse(call.result.callbackAt) + 60_000)
  const pins = new Set([draft.id])
  const [first] = directoryRows(rows, initialDirectory, pins)
  assert.equal(first.id, target.id)
  assert.equal(first.due, call.result.callbackAt)
  assert.equal(first.urgent, 1)
  assert.ok(first.next)
  const queue = directoryRows(rows, { ...initialDirectory, scope: 'attention' }, pins)
  assert.deepEqual(queue.map(r => r.id), [target.id])
})

test('Разбор с данными доступен в каталоге и не увеличивает счётчик задач', {
  skip: !path && 'Требуется GLAS_JOURNAL_SNAPSHOT'
}, async () => {
  const state: State = JSON.parse(await readFile(path!, 'utf8'))
  const call = state.calls.find(c => c.contactId && c.status === 'answered' && c.analysis?.status === 'completed' &&
    c.result?.action === 'manager_review' && c.result.refusal === 'active' && !c.result.conversationDeclined &&
    !c.result.callbackAt && !c.result.evidence?.callback && c.result.items.length &&
    !c.result.items.some(i => i.fields.buyer_quote_request?.value))
  assert.ok(call?.result)
  const contact = state.contacts.find(c => c.id === call.contactId)
  const campaign = state.campaigns.find(c => c.id === call.campaignId)
  assert.ok(contact && campaign)
  const rows = campaignIndex({ ...state, campaigns: [campaign], calls: [call],
    contacts: [{ ...contact, scheduled: null, lastCallId: call.id, result: call.result,
      status: call.status, nextAction: call.result.action }] })
  assert.equal(rows[0].tasks, 0)
  assert.equal(rows[0].results, 1)
  const select = (scope: 'attention' | 'review') => directoryRows(rows, { ...initialDirectory, scope }, new Set())
  assert.deepEqual(select('attention'), [])
  assert.deepEqual(select('review'), rows)
})

for (const variable of ['GLAS_CRM_STATE', 'GLAS_JOURNAL_SNAPSHOT']) {
  const snapshot = process.env[variable]
  test('Список кампаний и журнал различают отдельные звонки и охват базы · ' + variable, {
    skip: !snapshot && 'Нужен локальный снимок ' + variable
  }, async () => {
    const state: State = JSON.parse(await readFile(snapshot!, 'utf8'))
    const rows = campaignIndex(state)
    for (const c of state.campaigns) {
      const row = rows.find(r => r.id === c.id)!
      const contacts = state.contacts.filter(p => p.campaignId === c.id)
      const calls = state.calls.filter(a => a.campaignId === c.id)
      const answered = calls.filter(a => a.status === 'answered')
      const journal = journalAnswers(c, contacts, calls)
      if (c.version && calls.length && !contacts.length && calls.every(a => !a.contactId)) {
        assert.deepEqual(row.callCounts, { total: calls.length, answered: answered.length })
        assert.notEqual(row.label, 'Не запускалась')
        assert.deepEqual(journal.map(a => a.id), answered.map(a => a.id))
      } else {
        const linked = answered.filter(a => a.source === 'platform' && a.contactId)
        assert.equal(row.callCounts, null)
        assert.equal(row.spoken, new Set(linked.map(a => a.contactId)).size)
        assert.equal(row.tried, contacts.filter(p => p.attempts > 0).length)
        assert.deepEqual(journal.map(a => a.id), linked.map(a => a.id))
      }
    }
  })
}
