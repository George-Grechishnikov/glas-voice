import { useMemo, useState } from 'react'
import { ArrowUpRight, ChevronLeft, ChevronRight, PhoneMissed, PhoneOutgoing, X } from 'lucide-react'
import { profileName, type Call } from '../shared.ts'
import { phases, pretty } from './ui.tsx'
import { indexDays, weekWindow, type CallDay } from './campaign-days.ts'
import { itemNames, outcomeText } from './journal/presentation.ts'
import { timestamp } from './position-export.ts'
import './campaign-activity.css'

type Props = {
  calls: Call[], zone: string, history: () => void, openCall: (id: string) => void
}

const shortDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', timeZone: 'UTC' })
const fullDate = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'long', timeZone: 'UTC' })
const dateLabel = (value: string) => shortDate.format(new Date(value)).replace(/\.$/, '')
const pageSize = 3

function CallColumns({ week, day, pick }: { week: CallDay[], day?: string, pick: (date?: string) => void }) {
  const max = Math.max(...week.map(row => row.calls.length), 1)
  return <div className="call-columns" role="group" aria-label="Отбор звонков по дате">
    {week.map(({ date, calls, answered }) => {
      const total = calls.length
      const title = fullDate.format(new Date(date)) + ' · Всего ' + total + ' · С ответом ' + answered
      return <button key={date} type="button" disabled={!total} aria-pressed={day === date}
        aria-label={title} title={title} onClick={() => pick(day === date ? undefined : date)}>
        <span className="column-height">
          <span className="column-total" style={{ height: 100 * total / max + '%' }}>
            <b>{total || ''}</b>
            {answered > 0 && <i style={{ height: 100 * answered / total + '%' }} />}
          </span>
        </span>
        <span>{Number(date.slice(-2))}</span>
      </button>
    })}
  </div>
}

function Entry({ call, zone, open }: { call: Call, zone: string, open: () => void }) {
  const lab = call.source === 'sip-lab'
  const title = call.company || (lab ? profileName(call.profile) : call.phone) || 'Без названия'
  const subject = call.status === 'answered' && call.result && !call.analysisProgress && itemNames(call).length
    ? outcomeText(call, zone) : undefined
  const state = call.analysisProgress ? 'Идёт анализ' : phases[call.status]
  const missed = !!call.ended && call.status !== 'answered'
  const Icon = missed ? PhoneMissed : PhoneOutgoing
  return <button className="activity-entry" type="button" onClick={open}>
    <span className="entry-mark" data-missed={missed}><Icon size={16}/></span>
    <span className="entry-ident">
      <b title={title}>{subject && !call.company ? subject : title}</b>
      <small>{subject && call.company ? subject + ' · ' : ''}{pretty(call.started, zone)}{lab ? ' · SIP' : ''}</small>
    </span>
    <span className="entry-status">{state}</span>
    <span className="entry-duration">{call.durationMs ? timestamp(call.durationMs) : '—'}</span>
    <ChevronRight size={16}/>
  </button>
}

export function CampaignActivity({ calls, zone, history, openCall }: Props) {
  const [end, move] = useState<string>()
  const [date, select] = useState<string>()
  const [offset, paginate] = useState(0)
  const index = useMemo(() => indexDays(calls, zone), [calls, zone])
  const period = weekWindow(index, end)
  if (!period) return null
  const { from, to, week, previous, next } = period
  const picked = week.find(row => row.date === date && row.calls.length)
  const rows = picked ? [picked] : week
  // Days are chronological, but incoming calls within each day are newest first.
  const visible = rows.toReversed().flatMap(row => row.calls)
  const answered = rows.reduce((n, row) => n + row.answered, 0)
  const last = Math.max(0, Math.ceil(visible.length / pageSize) - 1) * pageSize
  const start = Math.min(last, offset)
  function pick(day?: string) {
    select(day)
    paginate(0)
  }
  function changeWeek(date?: string) {
    move(date)
    pick()
  }
  return <section className="campaign-activity" aria-label="Активность кампании">
    <section className="day-chart">
      <header>
        <h2>Активность</h2>
        <div className="period-control">
          <button type="button" disabled={!previous} aria-label="Предыдущие дни со звонками" onClick={() => changeWeek(previous)}>
            <ChevronLeft size={15} />
          </button>
          <span title={fullDate.format(new Date(from)) + ' — ' + fullDate.format(new Date(to)) + ' · ' + zone}>
            {from.slice(0, 7) === to.slice(0, 7) ? Number(from.slice(-2)) : dateLabel(from)} – {dateLabel(to)}
          </span>
          <button type="button" disabled={!next} aria-label="Следующие дни со звонками" onClick={() => changeWeek(next)}>
            <ChevronRight size={15} />
          </button>
        </div>
      </header>
      <CallColumns week={week} day={picked?.date} pick={pick} />
      <div className="day-legend" aria-live="polite">
        <span>Всего <b>{visible.length}</b></span><span>С ответом <b>{answered}</b></span>
        {picked ? <button type="button" aria-label="Снять фильтр по дате" onClick={() => pick()}>{dateLabel(picked.date)} <X size={14}/></button>
          : <small>{to.slice(0, 4)}</small>}
      </div>
    </section>
    <section className="period-calls">
      <header>
        <h2>{picked ? 'Звонки · ' + dateLabel(picked.date) : 'Звонки за период'}</h2>
        <button type="button" onClick={history}>Весь журнал <ArrowUpRight size={15}/></button>
      </header>
      {visible.slice(start, start + pageSize).map(call =>
        <Entry key={call.id} call={call} zone={zone} open={() => openCall(call.id)} />)}
      {last > 0 && <div className="period-pager">
        <span aria-live="polite">{start + 1}–{Math.min(start + pageSize, visible.length)} из {visible.length}</span>
        <button type="button" aria-label="Предыдущие звонки" disabled={!start} onClick={() => paginate(start - pageSize)}><ChevronLeft size={15} /></button>
        <button type="button" aria-label="Следующие звонки" disabled={start === last} onClick={() => paginate(start + pageSize)}><ChevronRight size={15} /></button>
      </div>}
    </section>
  </section>
}
