import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { IntroState, QuestionHistory } from '../../sip-lab/voice/intro-state.ts'
import type { Config, State } from '../shared.ts'
import type { Spoken } from '../server/conversation-patterns.ts'
import { buyerContext } from '../server/giga-turn.ts'
import { fieldRole } from '../field-roles.ts'
import { situationGuide } from '../server/situations.ts'

const archived = { skip: process.env.GLAS_TEST_LOCAL_OFFERS !== '1' && 'Требуется локальная история' }

test('Архив · после цены уточняем одно обязательное условие до смены партии', archived, async t => {
  const response = await fetch('http://127.0.0.1:4343/api/state', {
    redirect: 'error', signal: AbortSignal.timeout(6000)
  })
  assert.ok(response.ok)
  const state: State = await response.json()
  const cfg: Config = JSON.parse(readFileSync(new URL('../server/procurement.json', import.meta.url), 'utf8'))
  const topics = ['district', 'pickup_point', 'shipping']
  // Keep the entire audible conversation. Only the campaign's field settings vary.
  const optional = { ...cfg, fields: cfg.fields.map(f =>
    topics.includes(fieldRole(f) ?? '') ? { ...f, required: false } : f) }
  const cue = 'Перед сменой партии или завершением разговора'
  let turns = 0, priority = 0, protectedTurns = 0
  for (const call of state.calls.filter(c => c.ended && c.recording)) {
    const focus = situationGuide(cfg, undefined, false).focus
    const control = situationGuide(optional, undefined, false).focus
    const h: Spoken[] = [], intro = new IntroState(), questions = new QuestionHistory()
    let previous = ''
    for (const line of call.transcript) {
      if (line.source === 'local') continue
      h.push(line)
      if (line.speaker === 'assistant') {
        questions.confirm(line.text)
        intro.confirm(line.text)
        continue
      }
      const q = questions.lastHeard
      const args = [line.text, q, previous, h, intro.disclosed, true] as const
      const plan = focus(...args), baseline = control(...args)
      previous = line.text
      turns++
      if (baseline && 'instructions' in baseline) assert.ok(!baseline.instructions?.includes(cue))
      if (!plan || !('instructions' in plan) || !plan.instructions?.includes(cue)) {
        if (plan && ['time', 'close', 'stop', 'correction', 'askTax'].includes(plan.move ?? '')) protectedTurns++
        continue
      }
      assert.ok(baseline && 'instructions' in baseline)
      assert.equal(plan.move, baseline.move)
      assert.ok(['priceHeard', 'listen', 'continue', 'confirmed', 'resume'].includes(plan.move ?? ''))
      const buyer = buyerContext(h, line.text, q, cfg)
      assert.ok(buyer.dispatch && plan.instructions.includes(buyer.dispatch.goal))
      assert.equal(plan.instructions.split(cue).length, 2)
      priority++
    }
  }
  assert.ok(priority > 0 && protectedTurns > 0)
  t.diagnostic('Реплик ' + turns + ', подсказок ' + priority + ', приоритетных уточнений и завершений ' + protectedTurns)
})
