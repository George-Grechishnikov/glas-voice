import { profileName as profile, type Call } from '../../shared.ts'

export const statuses = {
  queued: 'В очереди', dialing: 'Набор номера', ringing: 'Вызов', answered: 'Ответили',
  busy: 'Занято', no_answer: 'Без ответа', rejected: 'Вызов отклонён', failed: 'Ошибка'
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
export const day = (iso: string, zone: string, opts: Intl.DateTimeFormatOptions) => {
  try { return new Intl.DateTimeFormat('ru-RU', { timeZone: zone, ...opts }).format(new Date(iso)) }
  catch { return iso }
}
export const titleDate = (iso: string, zone: string) => day(iso, zone, { day: 'numeric', month: 'long', year: 'numeric' })
export const time = (iso: string, zone: string, seconds = false) => day(iso, zone, { hour: '2-digit', minute: '2-digit', second: seconds ? '2-digit' : undefined })

function searchText(call: Call, zone: string) {
  const { transcriptState, profile: voice, transcript, tools } = call
  return [
    call.company, voice, profile(voice),
    call.gigaSpeechkit ? 'SpeechKit GigaChat Pro' : call.giga ? 'GigaAM-v4 GigaChat Pro' : '',
    call.phone, call.id, statuses[call.status], titleDate(call.started, zone),
    ...transcript.map(line => line.text),
    ...(transcriptState?.secondPass ?? []).map(line => line.text),
    ...(transcriptState?.gaps ?? []).filter(gap => !gap.reviewed).map(gap => gap.proposal),
    ...(transcriptState?.unplaced ?? []),
    ...tools.map(tool => tool.name)
  ].join(' ').toLowerCase()
}

export function filterCalls(calls: Call[], zone: string, search: string, onlyAudio: boolean) {
  const query = search.toLowerCase().trim()
  if (!query && !onlyAudio) return calls
  return calls.filter(call => (!onlyAudio || call.recording) && (!query || searchText(call, zone).includes(query)))
}
