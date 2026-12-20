import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dialRequest } from '../server/domain.ts'
import { readT2Grant, claimT2, type T2Grant } from '../server/t2-line.ts'
import { T2DialClock, t2EndReason } from '../server/t2-media.ts'

test('Т2 · от первого сетевого вызова до ответа работает отдельный таймер', () => {
  const clock = new T2DialClock()
  clock.start(0)
  clock.start(5)
  assert.ok(clock.timeoutMs > 28_500)
  assert.ok(clock.alert(18_000))
  assert.ok(clock.timeoutMs > 45_500)
  assert.equal(clock.alert(28_054), false)
  assert.ok(clock.answer(60_000))
  assert.equal(clock.alert(60_010), false)
  assert.equal(clock.answer(60_020), false)
  assert.ok(clock.timeoutMs > 5_000 && clock.timeoutMs < 10_000)
  clock.media(60_450)
  clock.finish(100_000)
  assert.deepEqual(clock.metrics, {
    t2ToAlertMs: 18_000, t2Alerting: true, t2DialMs: 60_000, t2AlertMs: 42_000,
    t2Answered: true, t2MediaMs: 450
  })
})

test('Т2 · прямой ответ без alerting и истечение ожидания различаются', () => {
  const direct = new T2DialClock()
  direct.start(10)
  assert.ok(direct.answer(510))
  assert.deepEqual(direct.metrics, { t2DialMs: 500, t2Answered: true })
  const expired = new T2DialClock()
  expired.start(10)
  expired.alert(1010)
  expired.finish(46_510)
  assert.equal(expired.metrics.t2AlertMs, 45_500)
  assert.equal(expired.metrics.t2Answered, undefined)
})

test('Т2 · завершение набора без HFP alerting не означает пропущенный звонок', () => {
  assert.equal(t2EndReason('unanswered', false), 't2_unconfirmed')
  assert.equal(t2EndReason('dial_ended', false), 't2_unconfirmed')
  assert.equal(t2EndReason('dial_timeout', false), 't2_unconfirmed')
  assert.equal(t2EndReason('alert_ended', true), 't2_alert_ended')
  assert.equal(t2EndReason('unanswered', true), 'unanswered')
  assert.equal(t2EndReason('busy', false), 'busy')
  assert.equal(t2EndReason('unavailable', false), 't2_controller')
})

test('Т2 принимает только одно явное согласие на заданный маршрут без номера в HTTP', () => {
  const requestId = randomUUID()
  const b = { requestId, version: 1, transport: 't2', automatic: false, consent: true,
    giga: true, gigaVoice: 'omni', gigaConsent: requestId, speechkit: true, speechkitConsent: requestId }
  assert.equal(dialRequest(b).transport, 't2')
  for (const change of [{ automatic: true, retryConsent: requestId }, { callbackConsent: requestId },
    { consent: false }, { target: '' }, { phone: '' }, { transport: 'T2' }, { speechkit: false, speechkitConsent: undefined },
    { gigaVoice: 'eva' }, { giga: false, gigaConsent: undefined, gigaVoice: undefined }, { requestId: randomUUID() }]) {
    assert.throws(() => dialRequest({ ...b, ...change }))
  }
})

test('Т2 не доверяет битому файлу, ссылке и отсутствующему разрешению', t => {
  const dir = mkdtempSync(join(tmpdir(), 't2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'permit')
  assert.equal(readT2Grant(file), undefined)
  writeFileSync(file, '{', { mode: 0o600 })
  symlinkSync(file, file + '.link')
  assert.equal(readT2Grant(file + '.link'), undefined)
  assert.equal(readT2Grant(file), undefined)
})

// Can run on the private host with an isolated copy of the real grant. Never
// claim the live file, contact D-Bus, run a provider, or print a phone number.
test('Т2 исключает второй набор и замену разрешения во время подготовки', {
  skip: !process.env.GLAS_TEST_GRANT
}, t => {
  const source = readT2Grant(process.env.GLAS_TEST_GRANT)
  assert.ok(source)
  const dir = mkdtempSync(join(tmpdir(), 't2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'copy')
  const save = (g: T2Grant) => writeFileSync(file, JSON.stringify(g), { mode: 0o600 })
  save({ ...source, expires: Date.now() - 1 })
  assert.equal(readT2Grant(file), undefined)
  save(source)
  assert.equal(claimT2({ ...source, version: source.version + 1 }, randomUUID(), file), false)
  assert.ok(claimT2(source, randomUUID(), file))
  assert.equal(claimT2(source, randomUUID(), file), false)
  assert.equal(readT2Grant(file), undefined)
})
