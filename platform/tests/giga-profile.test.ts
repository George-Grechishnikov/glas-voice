import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'
import {test} from 'node:test'
import {IntroState, QuestionHistory} from '../../sip-lab/voice/intro-state.ts'
import {examples, fit, numberedConversations} from '../scripts/learn-conversation.ts'
import {type Spoken} from '../server/conversation-patterns.ts'
import {gigaContextStatus, gigaProfile, gigaSituations, readExamples} from '../server/giga-examples.ts'
import {baseProfile} from '../server/live-conversation.ts'
import {situationGuide} from '../server/situations.ts'
import {isCampaignVoice, type Config, type State} from '../shared.ts'

const sources = ['source.txt', 'source-051-100.txt'].map(name =>
  new URL('../.runtime/giga-context/' + name, import.meta.url))

test('Профиль GigaChat содержит только коэффициенты и категории, без текста и карточек', () => {
  assert.equal(gigaProfile.dialogs, 100)
  assert.equal(gigaProfile.replies, 390)
  assert.equal(baseProfile.dialogs, 50)
  assert.doesNotMatch(JSON.stringify(gigaProfile), /[а-яё@]/iu)
  for (const {labels, weights} of [gigaProfile.form, gigaProfile.subject]) {
    assert.ok(labels.length && labels.every(label => /^[a-z]+$/u.test(label)))
    assert.ok(weights.bias)
    for (const [key, values] of Object.entries(weights)) {
      assert.match(key, /^(?:bias|[qsh]:[a-zA-Z_]+)$/u)
      assert.equal(values.length, labels.length)
      assert.ok(values.every(Number.isFinite))
    }
  }
})

test('Обе части дают ровно 100 самостоятельных историй и воспроизводят активные коэффициенты',
  {skip: !sources.every(path => existsSync(path)) && 'Нужны оба локальных файла диалогов'}, () => {
    const texts = sources.map(path => readFileSync(path, 'utf8'))
    const records = numberedConversations(texts.join('\n'))
    assert.deepEqual(records.map(d => d.id), Array.from({length: 100}, (_, i) => i + 1))
    assert.throws(() => numberedConversations(texts[1] + '\n' + texts[1]))
    const groups = records.map(d => examples(d.lines))
    assert.equal(groups.slice(50).flat().length, 193)
    assert.deepEqual(groups, gigaSituations)
    assert.deepEqual(fit(groups), gigaProfile)
    const index = readExamples()
    assert.ok(index)
    const added = index.rows.filter(row => row.from === 'extension')
    assert.equal(added.length, 53)
    assert.ok(added.every(row => !row.case && !/[0-9@]|https?:|sip:|мессендж|перезвон/iu.test(row.example)))
  })

// Replay only the audible prefix. Never call a provider or write to the CRM.
test('Архив GigaChat · подбор примера при проверке адресата не меняет цель и не запускает действие',
  {skip: process.env.GLAS_TEST_LOCAL_OFFERS !== '1' && 'Требуется локальная история звонков'}, async t => {
    const response = await fetch('http://127.0.0.1:4343/api/state', {
      redirect: 'error', signal: AbortSignal.timeout(6000)
    })
    assert.ok(response.ok)
    const state: State = await response.json()
    const totals = {calls: 0, turns: 0, eligible: 0, examples: 0, extension: 0}
    const status = gigaContextStatus()
    for (const call of state.calls) {
      if (!call.giga || !call.ended || call.status !== 'answered') continue
      const config = state.campaigns.find(c => c.id === call.campaignId)?.config
      if (!config || !isCampaignVoice(call.profile)) continue
      const campaign: Config = {...config, phone: {...config.phone, voice: call.profile}}
      const active = situationGuide(campaign)
      const control = situationGuide(campaign, undefined, false)
      if (!active.metrics().styleDialogs) continue
      const intro = new IntroState()
      const questions = new QuestionHistory()
      const history: Spoken[] = []
      let previous = ''
      totals.calls++
      for (const line of call.transcript) {
        history.push(line)
        if (line.speaker === 'assistant') {
          intro.confirm(line.text)
          questions.confirm(line.text)
          continue
        }
        const args = [line.text, questions.lastHeard, previous, history, intro.disclosed, true] as const
        const plan = active.focus(...args)
        const base = control.focus(...args)
        assert.equal(plan?.move, base?.move)
        const prompt = plan?.instructions
        // Avoid printing private prompts in an assertion failure.
        assert.ok(prompt?.replace(/\nУчебный пример,[^\n]*/u, '') === base?.instructions)
        previous = line.text
        totals.turns++
      }
      const m = active.metrics()
      assert.equal(m.indexedDialogs, status.indexedDialogs)
      assert.ok(m.contextExtension <= m.contextExamples && m.contextExamples <= m.contextEligible)
      totals.eligible += m.contextEligible
      totals.examples += m.contextExamples
      totals.extension += m.contextExtension
    }
    t.diagnostic(JSON.stringify(totals))
    assert.ok(totals.turns > 0)
  })
