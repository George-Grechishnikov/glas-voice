import test from 'node:test'
import assert from 'node:assert/strict'
import { agro, campaign } from '../server/domain.ts'
import { campaignFromHash, workspaceHash } from '../src/workspace-link.ts'
import { campaignIndex, directoryRows, initialDirectory } from '../src/campaign-directory.ts'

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
