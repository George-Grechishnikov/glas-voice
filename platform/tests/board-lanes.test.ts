import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { State } from '../shared.ts'
import { blockedNumbers, cardsFor } from '../src/activity.ts'
import { outcomes, boardOutcome } from '../src/board-lanes.ts'
import { queueState } from '../src/queue.ts'

test('Доска · у каждой колонки свой результат и постоянный ключ', () => {
  assert.equal(new Set(outcomes.map(lane => lane.id)).size, outcomes.length)
  assert.equal(new Set(outcomes.map(lane => lane.label)).size, outcomes.length)
  for (const lane of outcomes) assert.ok(lane.label.trim() && lane.description.trim())
})

// A local state export or stdin from an isolated read-only server.
// No conversations, phone numbers or expected customer outcomes are fixtures.
const path = process.env.GLAS_BOARD_SNAPSHOT
const snapshot: State | undefined = path ? JSON.parse(readFileSync(path === '-' ? 0 : path, 'utf8')) : undefined

test('Доска · все карточки реального снимка учтены один раз, очередь не изменяется', { skip: !snapshot }, t => {
  if (!snapshot) return
  const original = JSON.stringify(snapshot)
  const bans = blockedNumbers(snapshot.contacts, snapshot.calls)
  let total = 0
  for (const campaign of snapshot.campaigns) {
    const calls = snapshot.calls.filter(call => call.campaignId === campaign.id)
    const people = snapshot.contacts.filter(contact => contact.campaignId === campaign.id)
    const cards = cardsFor(people, calls)
    if (!cards.length) continue
    const totals = new Map<string, number>()
    for (const card of cards) {
      const blocked = bans.has(card.phone)
      const plan: ReturnType<typeof queueState> | undefined = card.contact && queueState(campaign, card.contact, blocked, snapshot.phone)
      const lane = boardOutcome(card, plan, blocked)
      totals.set(lane, (totals.get(lane) ?? 0) + 1)
      if (blocked || plan?.mode === 'blocked') assert.equal(lane, 'blocked')
      if (lane === 'queued') assert.equal(plan?.mode, 'waiting')
      if (lane === 'callback') assert.ok(card.contact)
    }
    assert.equal(outcomes.reduce((n, lane) => n + (totals.get(lane.id) ?? 0), 0), cards.length)
    total += cards.length
    t.diagnostic('Карточек ' + cards.length + ' · ' + [...totals].map(([k, n]) => k + ' ' + n).join(', '))
  }
  assert.ok(total > 0)
  assert.ok(JSON.stringify(snapshot) === original)
})

test('Доска · разговоры без очереди не назначают перезвон, отказ от беседы не блокирует номер', { skip: !snapshot }, t => {
  if (!snapshot) return
  let declined = 0, blocked = 0, requested = 0, accepted = 0
  for (const campaign of snapshot.campaigns) {
    for (const call of snapshot.calls) {
      if (call.campaignId !== campaign.id || !call.ended || call.analysisProgress) continue
      // Inspect the actual result at the time of each call, independent of any
      // newer attempt or subsequent stop-list decision for the same number.
      const [card] = cardsFor([], [call])
      if (!card?.result) continue
      const lane = boardOutcome(card, undefined, false)
      if (card.result.callbackAt) requested++
      assert.ok(lane !== 'queued' && lane !== 'callback')
      if (card.result.refusal !== 'active') {
        assert.equal(lane, 'blocked')
        blocked++
      } else if (card.result.conversationDeclined) {
        assert.equal(lane, 'declined')
        declined++
      } else if (card.result.acceptance?.card || card.result.items.some(it => card.result?.acceptance?.terms.includes(it.itemId))) {
        assert.equal(lane, 'accepted')
        accepted++
      } else if (card.result.items.length) assert.equal(lane, 'lots')
      else assert.equal(lane, card.result.action === 'complete' ? 'done' : 'empty')
    }
  }
  t.diagnostic('Отказ от беседы ' + declined + ', запрет ' + blocked + ', просьба о перезвоне ' + requested + ', принятые условия ' + accepted)
})
