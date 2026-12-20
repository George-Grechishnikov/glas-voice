import { profileName as profile, type Call } from '../../shared.ts'
import { positionTitle } from '../position-data.ts'
import { searchKey } from '../search-key.ts'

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
export const heading = (c: Call) => c.company || profile(c.profile) || c.phone || 'Звонок'
export function itemNames(call: Call) {
  const items = call.result?.items ?? []
  const names = items.map(it => positionTitle(it, call.schema?.fields)).filter(Boolean)
  if (!names.length) return items.length ? count(items.length, 'позиция', 'позиции', 'позиций') : ''
  return names.slice(0, 2).join(' · ') + (items.length > 2 ? ' +' + (items.length - 2) : '')
}
export const day = (iso: string, zone: string, opts: Intl.DateTimeFormatOptions) => {
  try { return new Intl.DateTimeFormat('ru-RU', { timeZone: zone, ...opts }).format(new Date(iso)) }
  catch { return iso }
}
export const titleDate = (iso: string, zone: string) => day(iso, zone, { day: 'numeric', month: 'long', year: 'numeric' })
export const time = (iso: string, zone: string, seconds = false) => day(iso, zone, { hour: '2-digit', minute: '2-digit', second: seconds ? '2-digit' : undefined })

function searchText(call: Call, zone: string) {
  const { transcriptState, profile: voice, transcript, tools } = call
  return [
    call.company, voice, profile(voice), call.metrics.transport === 't2' ? 'Т2 T2 Bluetooth HFP' : '',
    call.gigaSpeechkit ? 'SpeechKit GigaChat Pro' : call.giga ? 'GigaAM-v4 GigaChat Pro' : '',
    call.phone, call.id, callStatus(call), titleDate(call.started, zone), itemNames(call),
    ...(call.result?.items ?? []).flatMap(it => Object.values(it.fields).map(f => f.draftRubles ?? f.value)),
    ...transcript.map(line => line.text),
    ...(transcriptState?.secondPass ?? []).map(line => line.text),
    ...(transcriptState?.gaps ?? []).filter(gap => !gap.reviewed).map(gap => gap.proposal),
    ...(transcriptState?.unplaced ?? []),
    ...tools.map(tool => tool.name)
  ].map(searchKey).join(' ')
}

export function filterCalls(calls: Call[], zone: string, search: string, onlyAudio: boolean) {
  const query = searchKey(search)
  if (!query && !onlyAudio) return calls
  return calls.filter(call => (!onlyAudio || call.recording) && (!query || searchText(call, zone).includes(query)))
}
