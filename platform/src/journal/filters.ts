import type { Call, CallStatus } from '../../shared.ts'
import { analysisStatus } from '../analysis-status.ts'
import { dayInZone } from '../filter-utils.ts'
import { statuses } from './presentation.ts'

export const sortLabels = {
  newest: 'Сначала новые', oldest: 'Сначала старые',
  longest: 'Сначала длинные', shortest: 'Сначала короткие'
}
export type JournalSort = keyof typeof sortLabels

export const outcomes = {
  items: 'Есть позиции', callback: 'Перезвон', complete: 'Завершено', accepted: 'Принято автоматически',
  declined: 'Отказ от разговора', blocked: 'Не звонить', other: 'Нецелевой контакт',
  missing: 'Без результата'
}
export const checks = {
  review: 'Есть вопросы', gaps: 'Пропуски в тексте', pending: 'Идёт анализ',
  failed: 'Ошибка анализа', done: 'Анализ завершён'
}
export const recordings = { yes: 'С записью', no: 'Без записи' }
export type JournalFilter = {
  from: string
  to: string
  status: CallStatus | ''
  outcome: keyof typeof outcomes | ''
  check: keyof typeof checks | ''
  audio: keyof typeof recordings | ''
}
export const emptyFilter: JournalFilter = { from: '', to: '', status: '', outcome: '', check: '', audio: '' }

function outcomeMatches(call: Call, key: JournalFilter['outcome']) {
  const result = call.result
  switch (key) {
    case '': return true
    case 'items': return !!result?.items.length
    case 'callback': return !!result?.callbackAt || result?.action === 'callback_evening' || result?.action === 'schedule_date'
    case 'accepted': return !!result?.acceptance?.card
    case 'complete': return result?.action === 'complete' && !result.conversationDeclined && result.refusal === 'active'
    case 'declined': return !!result?.conversationDeclined
    case 'blocked': return result?.refusal === 'refused_do_not_call'
    case 'other': return result?.refusal === 'refused_non_target'
    case 'missing': return !!call.ended && !call.analysisProgress && !result
  }
}

export function matchingCalls(calls: Call[], zone: string, f: JournalFilter) {
  const day = f.from || f.to ? dayInZone(zone) : null
  return calls.filter(call => {
    if (f.status && f.status !== call.status) return false
    if (f.audio && call.recording !== (f.audio === 'yes')) return false
    if (f.check === 'gaps' && call.transcriptState?.complete !== false) return false
    // A finished analysis may still contain questions or a refusal.
    if (f.check === 'done') {
      if (call.analysisProgress || !call.ended || call.analysis?.status !== 'completed' || !call.result) return false
    } else if (f.check && f.check !== 'gaps' && analysisStatus(call)?.state !== f.check) return false
    if (day) {
      const date = day(Date.parse(call.started))
      if (!date || f.from && date < f.from || f.to && date > f.to) return false
    }
    return outcomeMatches(call, f.outcome)
  })
}

export function sortCalls(calls: Call[], sort: JournalSort) {
  return calls.toSorted((a, b) => {
    if (sort === 'longest' || sort === 'shortest') {
      const diff = a.durationMs - b.durationMs
      if (diff) return sort === 'longest' ? -diff : diff
    }
    const diff = Date.parse(a.started) - Date.parse(b.started)
    return sort === 'oldest' ? diff : -diff
  })
}

export function activeFilters(f: JournalFilter) {
  const date = (day: string) => day.split('-').reverse().join('.')
  const labels: Record<keyof JournalFilter, string> = {
    status: f.status && statuses[f.status],
    outcome: f.outcome && outcomes[f.outcome],
    audio: f.audio && recordings[f.audio],
    check: f.check && checks[f.check],
    from: f.from && 'С ' + date(f.from),
    to: f.to && 'По ' + date(f.to)
  }
  return (Object.keys(labels) as (keyof JournalFilter)[]).filter(k => labels[k]).map(key => ({ key, label: labels[key] }))
}
