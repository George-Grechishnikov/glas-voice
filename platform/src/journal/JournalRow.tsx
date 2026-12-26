import type { Ref } from 'react'
import { CalendarDays, ChevronRight, Headphones, PhoneCall, PhoneMissed } from 'lucide-react'
import type { Call, Contact, Line } from '../../shared.ts'
import { analysisStatus } from '../analysis-status.ts'
import { Spin } from '../ui.tsx'
import { callStatus, day, duration, heading, itemNames, time } from './presentation.ts'

type RowProps = {
  ref?: Ref<HTMLButtonElement>
  call: Call
  contact?: Contact
  zone: string
  date: string
  dayHeading: boolean
  durationOrder: boolean
  current: boolean
  mobile: boolean
  hit?: Line
  search: string
  open: () => void
  navigate: (key: string) => boolean
}

function MatchingPhrase({ line, search }: { line: Line, search: string }) {
  const text = line.text.trim()
  const folded = (s: string) => s.toLowerCase().replaceAll('ё', 'е')
  const query = search.trim()
  const start = folded(text).indexOf(folded(query))
  if (start < 0) return <span className="jr-match">{duration(line.ms)} · «{text}»</span>
  const end = start + query.length
  // Show the matching words even if they occur at the end of a long turn.
  return <span className="jr-match">{duration(line.ms)} · {start > 5 ? '…' : '«'}
    {text.slice(Math.max(0, start - 5), start)}<mark>{text.slice(start, end)}</mark>{text.slice(end)}»
  </span>
}

function outcomeText(call: Call, zone: string) {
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

export function JournalRow({
  ref, call, contact, zone, date, dayHeading, durationOrder, current, mobile, hit, search, open, navigate
}: RowProps) {
  const analysis = analysisStatus(call)
  const status = callStatus(call)
  const Icon = call.status === 'answered' ? PhoneCall : PhoneMissed
  const title = heading(call, contact)
  const outcome = outcomeText(call, zone)
  const stamp = time(call.started, zone)
  const phone = title !== call.phone ? call.phone : ''
  const route = call.gigaSpeechkit ? 'SpeechKit и GigaChat Pro' : call.giga ? 'GigaAM и GigaChat Pro' : ''
  const caption = [
    durationOrder && day(call.started, zone, { day: 'numeric', month: 'short', year: 'numeric' }),
    analysis?.state === 'review' && analysis.label, phone, call.metrics.transport === 't2' && !title.includes('Т2') && 'Т2'
  ].filter(Boolean).join(' · ')
  const accessible = [...new Set([
    title, phone, date, stamp, status, analysis?.label, outcome, route, 'длительность ' + duration(call.durationMs),
    call.recording && 'с записью', hit && 'совпадение на ' + duration(hit.ms) + ' ' + hit.text
  ].filter(Boolean))].join(', ')
  return <div className="jr-option">
    {dayHeading && <div className="jr-day">{!mobile && <CalendarDays size={13} />}{date}</div>}
    <button type="button" className="jr-call" ref={ref} aria-current={mobile ? undefined : current}
      aria-label={accessible} title={accessible} onClick={open}
      onKeyDown={e => { if (navigate(e.key)) e.preventDefault() }}>
      {!mobile && <span className="jr-icon"><Icon size={16} /></span>}
      <span className="jr-person">
        <b>{title}</b>
        {analysis?.state === 'pending' || analysis?.state === 'failed'
          ? <span className="jr-job-label" data-state={analysis.state}>{analysis.state === 'pending' && <Spin />}{analysis.label}</span>
          : <span className="jr-call-outcome" data-state={analysis?.state}>{outcome}</span>}
        {caption && <span className="jr-row-caption" data-review={analysis?.state === 'review'}>{caption}</span>}
        {hit && <MatchingPhrase line={hit} search={search} />}
      </span>
      <span className="jr-stamp"><b>{stamp}</b>
        <span>{call.recording && <Headphones size={13} aria-label="С записью" />}{duration(call.durationMs)}</span>
      </span>
      {mobile && <ChevronRight className="jr-more" size={17} />}
    </button>
  </div>
}
