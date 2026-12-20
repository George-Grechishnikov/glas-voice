import { useEffect, useRef, useId, useState, useSyncExternalStore } from 'react'
import { CalendarDays, ChevronLeft, ChevronRight, Headphones, PhoneCall, PhoneMissed, Search, X } from 'lucide-react'
import type { Call, Campaign, Contact } from '../shared.ts'
import { analysisStatus } from './analysis-status.ts'
import { Spin } from './ui.tsx'
import { Compare } from './journal/CallMetrics.tsx'
import { Session } from './journal/CallSession.tsx'
import { duration, filterCalls, heading, itemNames, callStatus, time, titleDate } from './journal/presentation.ts'
import './journal.css'

type Props = {
  refresh: () => Promise<void>
  contacts: Contact[]
  campaign: Campaign
  calls: Call[]
  selected: string
  at?: number
  focusCall?: number
  select: (id: string, ms?: number) => void
}

const narrowScreen = () => window.matchMedia('(max-width: 800px)')
function subscribeWidth(notify: () => void) {
  const media = narrowScreen()
  media.addEventListener('change', notify)
  return () => media.removeEventListener('change', notify)
}
const isMobile = () => narrowScreen().matches

export default function Journal(props: Props) {
  return <CallBrowser key={props.campaign.id} {...props} />
}

function CallBrowser({ campaign, calls, selected, at, select, refresh, contacts, focusCall = 0 }: Props) {
  const mobile = useSyncExternalStore(subscribeWidth, isMobile, () => false)
  const [detail, setDetail] = useState(!!focusCall)
  const [training, setTraining] = useState('')
  function go(id: string, ms: number) {
    setSearch(''); setSearchOpen(false); setOnlyAudio(false); setDetail(true)
    setTraining(id); select(id, ms)
  }
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [onlyAudio, setOnlyAudio] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const returnTo = useRef<number | null>(null)
  const filtersID = useId()
  useEffect(() => {
    if (focusCall) {
      setSearch(''); setOnlyAudio(false); setSearchOpen(false); setDetail(true)
    }
  }, [focusCall])
  const zone = campaign.config.phone.timezone
  const filtered = filterCalls(calls, zone, search, onlyAudio)
  const index = Math.max(0, filtered.findIndex(c => c.id === selected))
  const selectedCall = filtered[index]
  const scroller = useRef<HTMLDivElement>(null)
  const focused = useRef<HTMLButtonElement>(null)
  const focusOnMove = useRef(false)
  const showDetail = mobile && detail && !!selectedCall
  const showSearch = !mobile || searchOpen || !!search || onlyAudio
  function openCall(id: string) {
    setTraining('')
    if (mobile) returnTo.current = window.scrollY
    select(id)
    setDetail(true)
  }
  function toggleSearch() {
    if (showSearch) {
      setSearch(''); setOnlyAudio(false); setSearchOpen(false)
    } else {
      setSearchOpen(true)
      requestAnimationFrame(() => input.current?.focus())
    }
  }
  useEffect(() => {
    if (!mobile) return
    if (showDetail) {
      back.current?.focus({ preventScroll: true })
      back.current?.scrollIntoView({ block: 'start' })
    } else if (returnTo.current !== null) {
      focused.current?.focus({ preventScroll: true })
      window.scrollTo(0, returnTo.current)
      returnTo.current = null
    }
  }, [showDetail, mobile])
  function change(i: number, focus = false) {
    if (!filtered[i]) return
    if (mobile) {
      const row = scroller.current?.querySelectorAll<HTMLButtonElement>('.jr-call')[i]
      row?.focus()
      return
    }
    if (index === i) {
      if (focus) focused.current?.focus()
      return
    }
    focusOnMove.current = focus
    select(filtered[i].id)
  }
  useEffect(() => {
    const rail = scroller.current, choice = focused.current
    if (mobile || !rail || !choice) return
    if (focusOnMove.current) {
      choice.focus({ preventScroll: true })
      focusOnMove.current = false
    }
    const box = rail.getBoundingClientRect(), item = choice.getBoundingClientRect()
    const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
    if (rail.scrollWidth > rail.clientWidth)
      rail.scrollBy({ left: item.left - box.left + (item.width - box.width) / 2, behavior })
    else if (item.top < box.top || item.bottom > box.bottom)
      rail.scrollBy({ top: item.top - box.top + (item.height - box.height) / 2, behavior })
  }, [selectedCall?.id, index, mobile])

  return <div className="jr-root">
    {!showDetail && <aside className="panel jr-index">
      {(!mobile || calls.length > 0) && <div className="jr-index-head">
        <div className="jr-line jr-index-nav">
          {mobile ? <button type="button" className="jr-find" aria-expanded={showSearch} aria-controls={filtersID}
            onClick={toggleSearch}>{showSearch ? <><X size={16} />Закрыть поиск</> : <><Search size={16} />Поиск</>}</button>
            : <h3>Звонки <b className="jr-total">{filtered.length}</b></h3>}
          <Compare calls={filtered} zone={zone} current={mobile ? '' : selectedCall?.id} select={openCall} />
        </div>
        <div className="jr-filters" id={filtersID} hidden={!showSearch}>
          <label className="jr-search"><Search size={16} /><input ref={input} aria-label="Поиск по номеру, компании, голосу или тексту разговора" placeholder="Номер или слова" value={search} onChange={e => setSearch(e.target.value)}
            onKeyDown={e => { if (mobile && e.key === 'Escape') toggleSearch() }} />
            {search && <button aria-label="Очистить поиск" onClick={() => setSearch('')}><X size={15} /></button>}</label>
          <button className="jr-audio-filter" aria-pressed={onlyAudio} onClick={() => setOnlyAudio(!onlyAudio)} title="Только с аудиозаписью" aria-label="Только с аудиозаписью"><Headphones size={17} /></button>
        </div>
      </div>}
      <div className="jr-scroll" ref={scroller}>
        {filtered.map((c, i) => {
          const current = c.id === selectedCall?.id
          const date = titleDate(c.started, zone)
          const showDay = i === 0 || date !== titleDate(filtered[i - 1].started, zone)
          const analysis = analysisStatus(c)
          const status = callStatus(c)
          const missedMobile = c.metrics.transport === 't2' && c.status === 'no_answer'
          const products = itemNames(c)
          const outcome = analysis?.state === 'blocked' ? analysis.label : c.result?.conversationDeclined
            ? 'Отказ от разговора' : c.result?.callbackAt ? 'Перезвон · ' + time(c.result.callbackAt, zone) : products
          const Icon = c.status === 'answered' ? PhoneCall : PhoneMissed
          return <div className="jr-option" key={c.id}>
            {showDay && <div className="jr-day">{!mobile && <CalendarDays size={13} />}{date}</div>}
            <button type="button" className="jr-call" ref={current ? focused : null} aria-current={mobile ? undefined : current} onClick={() => openCall(c.id)}
              aria-label={heading(c) + (outcome ? ', ' + outcome : '') + (c.gigaSpeechkit ? ', SpeechKit и GigaChat Pro' : c.giga ? ', GigaAM и GigaChat Pro' : '') + ', ' + date + ', ' + time(c.started, zone) + ', ' + status + (analysis ? ', ' + analysis.label : '') + ', длительность ' + duration(c.durationMs)}
              onKeyDown={e => {
                const target = e.key === 'Home' ? 0 : e.key === 'End' ? filtered.length - 1 :
                  ['ArrowRight', 'ArrowDown'].includes(e.key) ? i + 1 : ['ArrowLeft', 'ArrowUp'].includes(e.key) ? i - 1 : null
                if (target != null) { e.preventDefault(); change(target, true) }
              }}>
              {!mobile && <span className="jr-icon"><Icon size={16} /></span>}
              <span className="jr-person"><b>{heading(c)}</b>
                {analysis?.state === 'pending' || analysis?.state === 'failed'
                  ? <span className="jr-job-label" data-state={analysis.state}>{analysis.state === 'pending' ? <><Spin />Идёт анализ</> : analysis.label}</span>
                  : missedMobile ? <span className="jr-call-outcome">{status}</span>
                  : outcome ? <span className="jr-call-outcome">{outcome}</span>
                  : (c.gigaSpeechkit || c.giga) && <span>{c.gigaSpeechkit ? 'SpeechKit' : 'GigaAM'} → GigaChat</span>}
                <span>{c.metrics.transport === 't2' && 'Т2 · '}{mobile ? time(c.started, zone) :
                  missedMobile ? (c.phone || time(c.started, zone)) : c.company ? (c.phone || status) : c.source === 'sip-lab' ? 'SIP-стенд' : status}</span></span>
              <span className="jr-stamp">{!mobile && <b>{time(c.started, zone)}</b>}
                {mobile && outcome && analysis?.state === 'review' && !c.result?.callbackAt &&
                  <small className="jr-list-review">На проверку</small>}
                <span>{mobile && !missedMobile && c.status !== 'answered' ? status : duration(c.durationMs)}</span></span>
              {mobile && <ChevronRight className="jr-more" size={17} />}
            </button>
          </div>
        })}
      </div>
    </aside>}
    {showDetail && <button className="jr-back" type="button" ref={back}
      onClick={() => { returnTo.current ??= 0; setDetail(false) }}><ChevronLeft size={18} />К списку</button>}
    {selectedCall ? (!mobile || showDetail) && <Session
      key={selectedCall.id}
      latest={contacts.some(c => c.id === selectedCall.contactId && c.lastCallId === selectedCall.id)}
      refresh={refresh}
      campaign={campaign}
      call={selectedCall}
      at={selectedCall.id === selected ? at : undefined}
      select={select}
      go={go}
      openTraining={training === selectedCall.id}
    />
      : <section className="panel jr-empty">{!mobile && <PhoneCall size={24} />}<h3>{calls.length ? 'Нет подходящих звонков' : 'Звонков пока нет'}</h3>
        {calls.length > 0 && <button className="btn small" onClick={() => { setSearch(''); setOnlyAudio(false) }}>Очистить фильтры</button>}</section>}
  </div>
}
