import { contactForCall } from '../../contact-state.ts'
import { profileName as profile, type Call, type Contact, type Line } from '../../shared.ts'
import { positionTitle } from '../position-data.ts'
import { normalize, phoneDigits } from '../filter-utils.ts'

export const statuses = {
  queued: 'В очереди', dialing: 'Набор номера', ringing: 'Вызов', answered: 'Ответили',
  busy: 'Занято', no_answer: 'Без ответа', rejected: 'Вызов отклонён', failed: 'Ошибка'
}
export function callStatus(call: Pick<Call, 'status' | 'metrics'>) {
  return call.status === 'no_answer' && call.metrics.transport === 't2' && call.metrics.t2Alerting !== true
    ? 'Вызов не подтверждён' : statuses[call.status]
}
export const duration = (ms: number) => {
  const s = Math.floor(Math.max(0, ms) / 1000)
  return [s >= 3600 ? Math.floor(s / 3600) : null, Math.floor(s / 60) % 60, s % 60]
    .filter(x => x != null).map(x => String(x).padStart(2, '0')).join(':')
}
export const pretty = (n: number, digits = 1) => n.toLocaleString('ru-RU', { maximumFractionDigits: digits })
export const count = (n: number, one: string, two: string, many: string) => n + ' ' + (
  n % 100 >= 11 && n % 100 <= 14 ? many : n % 10 === 1 ? one : n % 10 >= 2 && n % 10 <= 4 ? two : many)
export const heading = (c: Call, contact?: Contact) => contact?.company || c.company || c.phone || profile(c.profile) || 'Звонок'
export function itemNames(call: Call) {
  const items = call.result?.items ?? []
  const names = items.map(it => positionTitle(it, call.schema?.fields)).filter(Boolean)
  if (!names.length) return items.length ? count(items.length, 'позиция', 'позиции', 'позиций') : ''
  return names.slice(0, 2).join(' · ') + (items.length > 2 ? ' +' + (items.length - 2) : '')
}
export function outcomeText(call: Call, zone: string) {
  const result = call.result
  if (call.status !== 'answered') return callStatus(call)
  if (result?.refusal === 'refused_do_not_call') return 'Не звонить'
  if (result?.refusal === 'refused_non_target') return 'Нецелевой контакт'
  if (result?.conversationDeclined) return 'Отказ от разговора'
  if (result?.callbackAt) {
    const date = day(result.callbackAt, zone, { day: 'numeric', month: 'short' })
    return 'Перезвон · ' + date + ' ' + time(result.callbackAt, zone)
  }
  return itemNames(call) || (call.source === 'sip-lab' ? 'SIP-стенд' : callStatus(call))
}

const formatters = new Map<string, Intl.DateTimeFormat>()
export const day = (iso: string, zone: string, opts: Intl.DateTimeFormatOptions) => {
  try {
    const key = zone + JSON.stringify(opts)
    let formatter = formatters.get(key)
    if (!formatter) {
      formatter = new Intl.DateTimeFormat('ru-RU', { timeZone: zone, ...opts })
      formatters.set(key, formatter)
    }
    return formatter.format(new Date(iso))
  }
  catch { return iso }
}
export const titleDate = (iso: string, zone: string) => day(iso, zone, { day: 'numeric', month: 'long', year: 'numeric' })
export const time = (iso: string, zone: string, seconds = false) => day(iso, zone, { hour: '2-digit', minute: '2-digit', second: seconds ? '2-digit' : undefined })

function searchText(call: Call, zone: string, contact?: Contact) {
  const { transcriptState, profile: voice, result, tools } = call
  return [
    contact?.company, call.company, voice, profile(voice), call.metrics.transport === 't2' ? 'Т2 T2 Bluetooth HFP' : '',
    call.gigaSpeechkit ? 'SpeechKit GigaChat Pro' : call.giga ? 'GigaAM-v4 GigaChat Pro' : '',
    call.phone, call.id, callStatus(call), titleDate(call.started, zone), itemNames(call),
    result?.reason,
    ...Object.values(result?.fields ?? {}).map(f => f.value),
    ...(result?.items ?? []).flatMap(it => Object.values(it.fields).map(f => f.draftRubles ?? f.value)),
    ...(transcriptState?.secondPass ?? []).map(line => line.text),
    ...(transcriptState?.focusedPass ?? []).map(line => line.text),
    ...(transcriptState?.gigaPass ?? []).map(line => line.text),
    ...(transcriptState?.gaps ?? []).filter(gap => !gap.reviewed).map(gap => gap.proposal),
    ...(transcriptState?.unplaced ?? []),
    ...tools.map(tool => tool.name)
  ].map(normalize).join('\n')
}

// Keep an exact timecode only for text actually present in the transcript.
// Drafts from a second pass remain searchable without linking to an unrelated line.
export function searchCalls(calls: Call[], zone: string, search: string, contacts?: ReadonlyMap<string, Contact>) {
  const query = normalize(search)
  const hits = new Map<string, Line>()
  if (!query) return { calls, hits }
  const phone = /^[+\d() .–—-]+$/u.test(query) ? phoneDigits(query) : ''
  const found = calls.filter(call => {
    const line = call.transcript.find(line => normalize(line.text).includes(query))
    if (line) {
      hits.set(call.id, line)
      return true
    }
    if (phone && phoneDigits(call.phone).includes(phone)) return true
    return searchText(call, zone, contactForCall(call, contacts)).includes(query)
  })
  return { calls: found, hits }
}

export function filterCalls(calls: Call[], zone: string, search: string, onlyAudio: boolean) {
  return searchCalls(onlyAudio ? calls.filter(c => c.recording) : calls, zone, search).calls
}
