import {test} from 'node:test'
import assert from 'node:assert/strict'
import {summarizeVoice} from '../server/voice-metrics.ts'
import type {State} from '../shared.ts'

test('Пустая выборка не подтверждает целевую задержку', () => {
  const stats = summarizeVoice([])
  assert.equal(stats.ordinaryMs, null)
  assert.equal(stats.p90Within1500, null)
  assert.equal(stats.p90Within2000, null)
  assert.equal(stats.localHandoffMs, null)
})

test('Архив звонков · P90 строится по репликам одной версии кампании и одного голоса',
  {skip: process.env.GLAS_TEST_LOCAL_OFFERS !== '1' && 'Требуется запущенный локальный сервер'}, async t => {
    async function read<T>(path: string): Promise<T> {
      const result = await fetch('http://127.0.0.1:4343/api/' + path, {
        signal: AbortSignal.timeout(6000), redirect: 'error'
      })
      assert.ok(result.ok)
      return result.json() as Promise<T>
    }
    const state = await read<State>('state')
    const report = await read<Record<'baseline' | 'current', ReturnType<typeof summarizeVoice>>>('voice-metrics')
    const answered = state.calls.filter(c => c.gigaSpeechkit && c.ended && c.status === 'answered')
      .sort((a, b) => b.started.localeCompare(a.started) || a.id.localeCompare(b.id))
    const [latest] = answered
    if (!latest) return t.skip('Нет записанных разговоров SpeechKit и GigaChat')
    const same = answered.filter(c => c.campaignId === latest.campaignId &&
      c.version === latest.version && c.profile === latest.profile)
    for (const group of ['baseline', 'current'] as const) {
      const subset = same.filter(c => group === 'baseline' ?
        c.metrics.speechkitStrategy == null : c.metrics.speechkitStrategy === 'parallel-v1').slice(0, 3)
      const times = subset.flatMap(c => {
        const samples = c.metrics.ordinaryVoiceMs
        return Array.isArray(samples) ? samples.filter((ms): ms is number =>
          typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) : []
      }).sort((a, b) => a - b)
      const stats = report[group]
      assert.equal(stats.calls, subset.length)
      assert.equal(stats.ordinaryMs?.n ?? 0, times.length)
      assert.equal(stats.ordinaryMs?.p90, times[times.length - 1 - Math.floor(times.length / 10)])
      const within = times.filter(ms => ms <= 1500).length
      assert.equal(stats.within1500, within)
      assert.equal(stats.p90Within1500, times.length ? within * 10 >= times.length * 9 : null)
    }
  })
