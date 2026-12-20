import type { PoolClient } from 'pg'
import { one, campaignContact, write, put, blockedNumber } from './store.ts'
import { ensure, ensureVoice, ensureSpeechkit, ensureGiga, contact, now, inWindow, stageForAttempt, Problem } from './domain.ts'
import { callRoute, dueAppointment, dueGigaRetry } from './follow-up.ts'
import type { Call, Contact, Campaign, PhoneStatus, CampaignVoice } from '../shared.ts'
import { isCampaignVoice } from '../shared.ts'
import { readT2Grant, sameGrant, type T2Grant } from './t2-line.ts'
import { gigaContextStatus } from './giga-examples.ts'
import { styleAvailable } from './live-conversation.ts'

export const destination = 'sip:labuser'

export type Launch = { id: string, abort: AbortController }
export type CallRequest = {
  transport?: 't2'
  campaignId: string
  request: string
  version: number
} & ({
  kind: 'once' | 'auto'
  speechkit: boolean
  yandexOnly: boolean
  yandexAnalysis: boolean
  gigaVoice?: CampaignVoice
  callbackOptIn: boolean
  retryOptIn: boolean
} | {
  // The scheduler may only redeem a saved route. It cannot supply a new one.
  kind: 'due'
})

export type ReservedCall = {
  t2?: T2Grant
  call: Call
  campaign: Campaign
  person: Contact
  previous?: Call
  speechkit: boolean
}

export function validateLaunch(input: CallRequest) {
  ensure(!input.transport || input.transport === 't2' && input.kind === 'once' && input.gigaVoice === 'omni' &&
    input.speechkit && !input.yandexOnly && !input.yandexAnalysis && !input.retryOptIn && !input.callbackOptIn,
    'Для Т2 доступен только один звонок Гласа через SpeechKit и GigaChat Pro.', 409)
  if (input.kind === 'due') return
  const { kind, speechkit, yandexOnly, yandexAnalysis, gigaVoice, callbackOptIn, retryOptIn } = input
  ensure(!retryOptIn || kind === 'auto' && isCampaignVoice(gigaVoice), 'Нужно отдельное разрешение на серию звонков с выбранным голосом.')
  ensure(!callbackOptIn || (kind === 'once' || retryOptIn) && gigaVoice !== undefined, 'Нужно согласие на перезвон с выбранным голосом.')
  if (gigaVoice !== undefined) ensure(isCampaignVoice(gigaVoice) && (kind === 'once' || retryOptIn) && !yandexOnly && !yandexAnalysis, 'Несовместимые настройки GigaChat.', 409)
  ensure(!yandexAnalysis || yandexOnly, 'Разбор Яндексом недоступен для этого маршрута.', 409)
  ensure(!yandexOnly || speechkit && kind === 'once', 'YandexGPT доступен только для одного теста со SpeechKit.', 409)
}

// Reconstruct the authorized provider from the source record. A scheduler
// request carries no credentials, provider choice or new consent.
async function scheduledRoute(q: PoolClient, c: Campaign, person: Contact | undefined, request: string) {
  ensure(person && person.authorizedVersion === c.version && !person.paused &&
    person.scheduled && request === person.id + '-' + person.scheduled &&
    Date.parse(person.scheduled) <= Date.now() && person.attempts < c.config.phone.attempts,
    'Задание очереди изменилось', 409)

  const job = person.callbackJob
  const retry = person.retryJob
  ensure(!job || !retry, 'У контакта конфликтующие задания. Проверьте очередь.', 409)
  let speechkit = false
  let gigaVoice: CampaignVoice | undefined
  let retryOptIn = false
  let callbackOptIn = false
  if (job) {
    ensure(dueAppointment(c.config, person, c.version), 'Запрос на перезвон просрочен или изменился.', 409)
    const source = await one('calls', job.callId, q)
    ensure(person.planOverride === source.id || source.transcriptState?.complete &&
      !source.transcriptState.gaps.some(g => !g.reviewed), 'Проверьте расшифровку и разрешите перезвон вручную.', 409)
    ensure(source.contactId === person.id && source.campaignId === c.id && source.version === c.version && source.profile === job.voice &&
      source.result?.refusal === 'active' && !source.result.conversationDeclined && source.ended, 'Изменился исходный разговор.', 409)
    if (job.route === 'giga' || job.route === 'giga-speechkit') {
      ensure(source.giga && !!source.gigaSpeechkit === (job.route === 'giga-speechkit'), 'Нельзя менять маршрут перезвона.', 409)
      speechkit = job.route === 'giga-speechkit'
      gigaVoice = job.voice
    } else ensure(job.route === 'realtime' && callRoute(source) === 'realtime', 'Проверьте маршрут перезвона.', 409)
  } else {
    ensure(person?.lastCallId, 'Для повтора нужна исходная попытка.', 409)
    const source = await one('calls', person.lastCallId, q)
    if (retry) {
      ensure(dueGigaRetry(c, person, source), 'Разрешение или маршрут повтора GigaChat изменились.', 409)
      speechkit = retry.route === 'giga-speechkit'
      gigaVoice = retry.voice
      retryOptIn = true
      callbackOptIn = source.callbackOptIn === true
    } else {
      // Lost GigaChat metadata must never fall back to another provider.
      ensure(callRoute(source) === 'realtime' && source.campaignId === c.id && source.contactId === person.id &&
        source.version === c.version && source.ended, 'Проверьте маршрут и версию исходной попытки.', 409)
    }
  }
  return { speechkit, gigaVoice, retryOptIn, callbackOptIn }
}

// Commit the idempotency key, campaign version, contact and attempt together.
// SIP operations must stay outside this transaction.
export async function reserveCall(input: CallRequest, launch: Launch, line: PhoneStatus): Promise<ReservedCall> {
  const { kind, request, campaignId, version } = input
  ensure(input.transport === line.transport, 'Изменилась телефонная линия. Обновите страницу.', 409)
  const t2 = input.transport === 't2' ? readT2Grant() : undefined
  if (input.transport) {
    ensure(t2 && t2.campaignId === campaignId && t2.version === version, 'Нет разрешения Т2 для этой версии кампании.', 409)
  }
  const target = t2?.target ?? destination
  const yandexOnly = kind !== 'due' && input.yandexOnly
  const yandexAnalysis = kind !== 'due' && input.yandexAnalysis
  ensure(!launch.abort.signal.aborted, 'Вызов отменён', 409)
  return write(async q => {
    const c = await one('campaigns', campaignId, q)
    ensure(c.version === version && c.version > 0, 'Обновите опубликованную версию', 409)
    ensure(line.online && line.registered && !line.busy && line.extension === 'labuser', t2 ? line.detail : 'Откройте Zoiper на iPhone в сети стенда. Линия должна быть свободна.', 409)
    if (t2) ensure(styleAvailable(c.config) && gigaContextStatus().indexedDialogs === 100,
      'Не удалось подключить 100 диалогов к этой кампании.', 409)
    // A pause may have committed between tick's scan and the SIP health check.
    // Recheck under the same advisory transaction lock as POST /pause.
    if (kind === 'due' || input.retryOptIn) ensure(!c.paused, 'Кампания на паузе. Автоматический повтор отложен.', 409)
    ensure(line.callerIds.includes(c.config.phone.callerId), 'Исходящая линия недоступна')
    let person = await campaignContact(campaignId, target, q)
    ensure(!await blockedNumber(target, q), 'Номер в базе отказов. Дозвон запрещён.', 409)
    ensure(kind === 'once' || !person?.result?.conversationDeclined, 'Собеседник завершил разговор. Автоповтор на паузе до решения менеджера.', 409)
    const { speechkit, gigaVoice, retryOptIn, callbackOptIn } = kind === 'due'
      ? await scheduledRoute(q, c, person, request)
      : input
    const job = kind === 'due' ? person?.callbackJob : undefined
    const retry = kind === 'due' ? person?.retryJob : undefined
    if (gigaVoice) ensureGiga(line, kind, speechkit, !!job, retryOptIn)
    const effective = gigaVoice ? { ...c.config, phone: { ...c.config.phone, voice: gigaVoice } } : c.config
    ensureVoice(effective, line)
    if (speechkit) ensureSpeechkit(effective, line, kind, yandexOnly, !!job, retryOptIn)
    if (kind !== 'due' && person?.scheduled && !person.paused && person.authorizedVersion === c.version) {
      throw new Problem('На эту линию уже назначен автоповтор. Дождитесь его или отмените план в разделе «Телефония».', 409)
    }
    if (kind !== 'once') ensure(inWindow(c.config, new Date()), 'Сейчас вне рабочего окна')
    if (!person) person = contact(c.id, '', target)
    // A technical failure must not hide the last actual conversation.
    const previous = (await q.query<{doc: Call}>(`select doc from calls where doc->>'contactId'=$1
    and doc->>'status'='answered' and doc->>'ended' is not null
    and jsonb_array_length(doc->'transcript')>0 order by created desc limit 1`, [person.id])).rows[0]?.doc
    const call: Call = {
      id: launch.id, campaignId, version: c.version, contactId: person.id, company: person.company, phone: target,
      ...(gigaVoice ? { giga: true, ...(speechkit ? { gigaSpeechkit: true } : {}) } : {}),
      ...(callbackOptIn ? { callbackOptIn: true } : {}),
      ...(retryOptIn ? { retryOptIn: true } : {}),
      ...(retry ? { retryFrom: retry.callId } : {}),
      ...(job ? { callbackFrom: job.callId, callbackScheduled: person.scheduled! } : {}),
      ...(yandexOnly ? { yandexOnly: true } : {}),
      ...(yandexAnalysis ? { yandexAnalysis: true } : {}),
      schema: { fields: c.config.fields, stages: c.config.stages, timezone: c.config.phone.timezone },
      started: now(), ended: null, durationMs: 0, recording: false, transcript: [], status: 'dialing',
      tools: [], metrics: t2 ? { transport: 't2' } : {}, result: null, source: 'platform', profile: effective.phone.voice
    }
    const accepted = await q.query('insert into requests values ($1,$2) on conflict do nothing', [request, call.id])
    ensure(accepted.rowCount, 'Попытка уже обработана', 409)
    if (kind === 'auto' && c.paused) {
      c.paused = false
      await put('campaigns', c, q)
    }
    const preservePlan = kind === 'once' && !person.callbackJob && !person.retryJob
    person = {
      ...person, nextAction: undefined, lastCallId: call.id, attempts: kind === 'due' ? person.attempts + 1 : 1, paused: kind === 'once', status: 'dialing',
      scheduled: preservePlan ? person.scheduled : null,
      authorizedVersion: kind === 'once' ? undefined : c.version,
      callbackJob: undefined, retryJob: undefined, stageOverride: stageForAttempt(person, call.id),
      planOverride: preservePlan && person.scheduled ? call.id : undefined
    }
    await put('contacts', person, q)
    await put('calls', call, q)
    ensure(!launch.abort.signal.aborted, 'Вызов отменён', 409)
    return { call, campaign: { ...c, config: effective }, person, previous, speechkit, t2 }
  })
}

export function stillAuthorized({ call, campaign, person, t2 }: ReservedCall, signal: AbortSignal) {
  if (signal.aborted) return false
  if (t2 && !sameGrant(t2, readT2Grant())) return false
  const target = t2?.target ?? destination
  if (target !== call.phone) return false
  const config = campaign.config
  // The user can stop, pause, re-plan or publish during local synthesis setup.
  // Recheck the committed version and consent before the PBX gets an originate.
  return write(async q => {
    const current = await one('campaigns', campaign.id, q)
    if (current.version !== call.version) return false
    if (call.callbackScheduled && Date.now() >= Date.parse(call.callbackScheduled) + 60_000) return false
    if (await blockedNumber(target, q)) return false
    const live = await one('contacts', person.id, q)
    if (live.campaignId !== campaign.id || live.phone !== target || live.lastCallId !== call.id ||
      live.paused !== person.paused || live.scheduled !== person.scheduled ||
      live.authorizedVersion !== person.authorizedVersion) return false
    if (call.retryOptIn && (live.paused || live.planOverride || live.authorizedVersion !== call.version ||
      live.attempts !== person.attempts || live.attempts > config.phone.attempts || live.result?.conversationDeclined)) return false
    // A single, explicitly confirmed internal test doesn't enable the scheduler.
    return !signal.aborted && (!person.authorizedVersion || (!current.paused && inWindow(config, new Date())))
  })
}
