import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { campaignVoices, isCampaignVoice, type CallRoute, type State } from '../shared.ts'
import { agro, campaign, dialRequest, inWindow } from '../server/domain.ts'
import { dialPayload, evaluateDial, unconfirmed, type DialContext, type DialForm } from '../src/call-launch.ts'

// The UI exposes separate checkboxes for cloud charges and GigaChat data.
// A provider may require both. Keep this table independent of routeOptions.
const routes = [
  { route: 'realtime', needs: ['consent'] },
  { route: 'speechkit', needs: ['consent'] },
  { route: 'yandex', needs: ['consent', 'yandexConsent'] },
  { route: 'giga', needs: ['consent', 'gigaConsent'] },
  { route: 'giga-speechkit', needs: ['consent', 'gigaConsent', 'yandexConsent'] },
] as const satisfies readonly { route: CallRoute, needs: readonly (keyof DialForm)[] }[]

test('Т2 · только один вызов Гласа, без номера в запросе и без автодозвона', () => {
  const context: DialContext = {
    campaign: campaign(agro()),
    phone: {
      transport: 't2', registered: true, online: true, busy: false, detail: '', extension: '', callerIds: [],
      omniConfigured: true, evaConfigured: true, gigaChatConfigured: true, speechkitConfigured: true, gigaamConfigured: true
    },
    approved: true, active: false, blocked: false, onHold: false, offline: false, busy: false
  }
  const now = Date.now()
  const request = randomUUID()
  const accepted = { ...unconfirmed('giga-speechkit', 'omni', request), consent: true, gigaConsent: true, yandexConsent: true }
  const body = dialPayload(context, accepted, now)
  assert.ok(body)
  assert.deepEqual(body, {
    transport: 't2', requestId: request, version: context.campaign.version, consent: true, automatic: false,
    giga: true, gigaConsent: request, gigaVoice: 'omni', speechkit: true, speechkitConsent: request, yandexOnly: false
  })
  assert.equal(dialRequest(body).transport, 't2')
  assert.equal(evaluateDial(context, accepted, now).canRepeat, false)
  for (const change of [
    { automatic: true }, { allowCallback: true }, { gigaVoice: 'eva' }, { callRoute: 'giga' },
    { consent: false }, { gigaConsent: false }, { yandexConsent: false }
  ] as const) {
    assert.equal(dialPayload(context, { ...accepted, ...change }, now), undefined)
  }
  const phone = { ...context.phone, registered: false }
  assert.equal(dialPayload({ ...context, phone }, accepted, now), undefined)
  const sip = dialPayload({ ...context, phone: { ...phone, registered: true, transport: undefined } }, accepted, now)
  assert.ok(sip && !('transport' in sip))
})

test('Выбор маршрута, голоса или режима повторов не выдаёт разрешения', () => {
  for (const { route } of routes) {
    for (const voice of campaignVoices) {
      for (const automatic of [false, true]) {
        const form = unconfirmed(route, voice, randomUUID(), automatic)
        assert.equal(form.callRoute, route)
        assert.equal(form.gigaVoice, voice)
        assert.equal(form.automatic, automatic)
        assert.equal(form.consent, false)
        assert.equal(form.yandexConsent, false)
        assert.equal(form.gigaConsent, false)
        assert.equal(form.allowCallback, false)
      }
    }
  }
})

// Read a detached snapshot once. Exercise the pure request encoder and
// server validator in memory. Never send a dial request or any other POST.
test('Архив · разрешения на звонок согласованы между формой и сервером', {
  skip: process.env.GLAS_TEST_LOCAL_OFFERS !== '1' && 'Требуется локальная кампания с архивом звонков',
}, async t => {
  const response = await fetch('http://127.0.0.1:4343/api/state', {
    redirect: 'error', signal: AbortSignal.timeout(6000),
  })
  assert.ok(response.ok)
  const state: State = await response.json()
  const campaign = state.campaigns.find(c => c.version > 0 && isCampaignVoice(c.config.phone.voice))
  assert.ok(campaign && isCampaignVoice(campaign.config.phone.voice))
  const voice = campaign.config.phone.voice
  const times = state.calls.filter(call => call.campaignId === campaign.id && call.ended)
    .map(call => Date.parse(call.started))
  const inside = times.find(at => inWindow(campaign.config, new Date(at)))
  const outside = times.find(at => !inWindow(campaign.config, new Date(at)))
  assert.ok(inside != null && outside != null, 'Нужны архивные отметки внутри и вне рабочего окна')
  const context: DialContext = {
    campaign: { ...campaign, paused: false },
    phone: { ...state.phone, online: true, registered: true, busy: false },
    approved: true, busy: false, blocked: false, offline: false, active: false, onHold: false,
  }
  const request = randomUUID()
  const otherRequest = randomUUID()

  for (const { route, needs } of routes) {
    await t.test(route, () => {
      const blank = unconfirmed(route, voice, request)
      const accepted = { ...blank, consent: true, gigaConsent: true, yandexConsent: true }
      for (const key of needs) {
        const missing = { ...accepted, [key]: false }
        assert.equal(evaluateDial(context, missing, inside).canStart, false)
        assert.equal(dialPayload(context, missing, inside), undefined)
      }
      const form = { ...blank }
      for (const key of needs) form[key] = true
      const body = dialPayload(context, form, inside)
      assert.ok(body, 'Нужны настроенные провайдеры выбранного маршрута')
      const parsed = dialRequest(body)
      assert.equal(parsed.requestId, request)
      assert.equal(parsed.version, campaign.version)
      assert.equal(parsed.giga, route === 'giga' || route === 'giga-speechkit')
      assert.equal(parsed.speechkit, route !== 'realtime' && route !== 'giga')
      assert.equal(parsed.yandexOnly, route === 'yandex')
      assert.equal(parsed.gigaConsent, parsed.giga ? request : undefined)
      assert.equal(parsed.speechkitConsent, parsed.speechkit ? request : undefined)
      assert.equal(parsed.yandexConsent, parsed.yandexOnly ? request : undefined)
      assert.equal(parsed.gigaVoice, parsed.giga ? voice : undefined)
      assert.equal(parsed.yandexAnalysisConsent, parsed.yandexOnly ? request : undefined)
      assert.equal(parsed.retryConsent, undefined)
      assert.equal(parsed.callbackConsent, undefined)
      assert.throws(() => dialRequest({ ...body, consent: false }))
      if (parsed.giga || parsed.speechkit) {
        assert.throws(() => dialRequest({ ...body, requestId: otherRequest }))
      }

      for (const blocker of ['busy', 'offline', 'blocked', 'active'] as const) {
        assert.equal(dialPayload({ ...context, [blocker]: true }, form, inside), undefined)
      }
      assert.equal(dialPayload({ ...context, approved: false }, form, inside), undefined)
      for (const change of [{ registered: false }, { online: false }, { busy: true }]) {
        const phone = { ...context.phone, ...change }
        assert.equal(dialPayload({ ...context, phone }, form, inside), undefined)
      }
      const requiredProviders: (keyof State['phone'])[] = []
      if (parsed.giga) requiredProviders.push('gigaChatConfigured')
      if (parsed.speechkit) requiredProviders.push('speechkitConfigured')
      if (route === 'giga') requiredProviders.push('gigaamConfigured')
      if (parsed.yandexOnly) requiredProviders.push('yandexDialogConfigured')
      for (const flag of requiredProviders) {
        const phone = { ...context.phone, [flag]: false }
        assert.equal(dialPayload({ ...context, phone }, form, inside), undefined)
      }
      if (parsed.speechkit && !parsed.giga) {
        assert.equal(dialPayload(context, { ...form, automatic: true }, inside), undefined)
      }
    })
  }

  await t.test('Перезвон и повтор при недозвоне независимы, окно сверяется до запуска', () => {
    const once = {
      ...unconfirmed('giga-speechkit', voice, request),
      consent: true, gigaConsent: true, yandexConsent: true,
    }
    const callback = { ...once, allowCallback: true }
    const retry = { ...once, automatic: true }
    const afterRequest = dialRequest(dialPayload(context, callback, inside))
    assert.equal(afterRequest.callbackConsent, request)
    assert.equal(afterRequest.retryConsent, undefined)
    const series = dialRequest(dialPayload(context, retry, inside))
    assert.equal(series.retryConsent, request)
    assert.equal(series.callbackConsent, undefined)
    assert.throws(() => dialRequest({ ...series, retryConsent: otherRequest }))
    assert.throws(() => dialRequest({ ...afterRequest, callbackConsent: otherRequest }))
    assert.equal(dialPayload(context, retry, outside), undefined)
    assert.equal(dialPayload({ ...context, onHold: true }, retry, inside), undefined)
    const paused = { ...context, campaign: { ...campaign, paused: true } }
    assert.equal(dialPayload(paused, retry, inside), undefined)
    assert.equal(dialPayload(paused, callback, inside), undefined)
  })
})
