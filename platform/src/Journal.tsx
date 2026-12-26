import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronLeft, ChevronRight, PhoneCall } from 'lucide-react'
import type { Call, Campaign, Contact } from '../shared.ts'
import { cardsFor } from './activity.ts'
import { Session } from './journal/CallSession.tsx'
import { downloadJournal } from './journal/export.ts'
import { emptyFilter, matchingCalls, sortCalls, type JournalSort } from './journal/filters.ts'
import { JournalFilters } from './journal/JournalFilters.tsx'
import { JournalRow } from './journal/JournalRow.tsx'
import { searchCalls, titleDate } from './journal/presentation.ts'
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

// Resume the manager's current list after a trip to the CRM. Search terms
// may include personal details, so never persist them in the URL or storage.
type JournalView = { search: string, filters: typeof emptyFilter, sort: JournalSort }
const views = new Map<string, JournalView>()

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
  const root = useRef<HTMLDivElement>(null)
  const [matchVisit, setMatchVisit] = useState(0)
  const [training, setTraining] = useState('')
  const [view, setView] = useState<JournalView>(() => views.get(campaign.id) ??
    { search: '', filters: emptyFilter, sort: 'newest' })
  const { search, filters, sort } = view
  function remember(patch: Partial<JournalView>) {
    const next = { ...view, ...patch }
    views.set(campaign.id, next)
    setView(next)
  }
  const zone = campaign.config.phone.timezone
  const people = useMemo(() => new Map(contacts.map(c => [c.id, c])), [contacts])
  const found = useMemo(() => searchCalls(calls, zone, search, people), [calls, zone, search, people])
  const filtered = useMemo(() => sortCalls(matchingCalls(found.calls, zone, filters), sort), [found, filters, sort, zone])
  const durationOrder = sort === 'longest' || sort === 'shortest'
  const index = Math.max(0, filtered.findIndex(c => c.id === selected))
  const selectedCall = filtered[index]
  const contact = people.get(selectedCall?.contactId ?? '')
  const linked = contact && contact.campaignId === campaign.id && /^[a-z0-9-]+$/i.test(contact.id)
    && cardsFor([contact], calls.filter(call => call.contactId === contact.id)).some(card => card.contact)
  const showDetail = mobile && detail && !!selectedCall
  const back = useRef<HTMLButtonElement>(null)
  const returnTo = useRef<number | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const focused = useRef<HTMLButtonElement>(null)
  const focusOnMove = useRef(false)
  const pagerRef = useRef<HTMLElement>(null)
  const focusPager = useRef<number | undefined>(undefined)

  function reset() {
    remember({ search: '', filters: emptyFilter })
  }
  function go(id: string, ms: number) {
    if (!filtered.some(c => c.id === id)) reset()
    setDetail(true)
    setTraining(id)
    select(id, ms)
  }
  function openCall(id: string) {
    setTraining('')
    if (mobile && !showDetail) returnTo.current = window.scrollY
    const hit = found.hits.get(id)
    // Re-opening a search hit should cue it even when this same call is
    // already showing a different tab or playing at a later position.
    if (hit && id === selectedCall?.id) setMatchVisit(n => n + 1)
    select(id, hit?.ms)
    setDetail(true)
  }
  useEffect(() => {
    if (focusCall) {
      if (!filtered.some(c => c.id === selected)) reset()
      setDetail(true)
    }
  }, [focusCall])
  useEffect(() => {
    const top = root.current?.getBoundingClientRect().top
    if (top == null) return
    // The previous detail can be several screens tall. Start at the new
    // header, leaving the list's own position and its keyboard focus intact.
    if (showDetail || !mobile && top < 0) window.scrollBy(0, top)
  }, [selectedCall?.id, mobile, showDetail])
  useEffect(() => {
    if (!mobile) return
    if (showDetail) {
      back.current?.focus({ preventScroll: true })
    } else if (returnTo.current !== null) {
      const row = focused.current
      row?.focus({ preventScroll: true })
      window.scrollTo(0, returnTo.current)
      if (row) {
        const box = row.getBoundingClientRect()
        if (box.top < 0 || box.bottom > window.innerHeight - 80) row.scrollIntoView({ block: 'center' })
      }
      returnTo.current = null
    }
  }, [showDetail, mobile])

  function navigate(key: string, i: number) {
    const next = key === 'Home' ? 0 : key === 'End' ? filtered.length - 1 :
      ['ArrowRight', 'ArrowDown'].includes(key) ? i + 1 : ['ArrowLeft', 'ArrowUp'].includes(key) ? i - 1 : null
    if (next === null) return false
    if (!filtered[next]) return true
    if (mobile) {
      scroller.current?.querySelectorAll<HTMLButtonElement>('.jr-call')[next]?.focus()
    } else if (index === next) {
      focused.current?.focus()
    } else {
      focusOnMove.current = true
      openCall(filtered[next].id)
    }
    return true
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
    if (item.top < box.top || item.bottom > box.bottom)
      rail.scrollBy({ top: item.top - box.top + (item.height - box.height) / 2, behavior })
  }, [selectedCall?.id, index, mobile, sort, filters, search])

  function pageTo(next: number, keyboard: boolean) {
    if (keyboard) focusPager.current = next > index ? 1 : 0
    openCall(filtered[next].id)
  }
  useEffect(() => {
    // A new call remounts the detail pane. Keep keyboard navigation in the pager.
    const target = focusPager.current
    if (target == null) return
    const buttons = pagerRef.current?.querySelectorAll('button')
    if (buttons?.length) (buttons[target].disabled ? buttons[1 - target] : buttons[target]).focus({ preventScroll: true })
    focusPager.current = undefined
  }, [selectedCall?.id])
  const pager = <nav ref={pagerRef} className="jr-pager" aria-label="Переход по звонкам">
    <button type="button" disabled={!index} aria-label="Предыдущий звонок"
      onClick={e => pageTo(index - 1, e.detail === 0)}><ChevronLeft size={17} /></button>
    <span aria-live="polite">{index + 1} из {filtered.length}</span>
    <button type="button" disabled={index + 1 >= filtered.length} aria-label="Следующий звонок"
      onClick={e => pageTo(index + 1, e.detail === 0)}><ChevronRight size={17} /></button>
  </nav>

  return <div ref={root} className="jr-root">
    {!showDetail && !!calls.length && <aside className="panel jr-index" aria-label="Список звонков">
      <JournalFilters zone={zone} total={calls.length} search={search} setSearch={search => remember({ search })} found={found.calls}
        filters={filters} apply={filters => remember({ filters })} sort={sort} setSort={sort => remember({ sort })} filtered={filtered}
        current={mobile ? '' : selectedCall?.id} openCall={openCall}
        download={() => downloadJournal(filtered, campaign, people)} />
      <div className="jr-scroll" ref={scroller}>
        {filtered.map((call, i) => {
          const current = call.id === selectedCall?.id
          const date = titleDate(call.started, zone)
          const dayHeading = !durationOrder && (i === 0 || date !== titleDate(filtered[i - 1].started, zone))
          return <JournalRow key={call.id} ref={current ? focused : null} call={call} contact={people.get(call.contactId ?? '')}
            zone={zone} date={date} dayHeading={dayHeading} durationOrder={durationOrder}
            mobile={mobile} current={current} hit={found.hits.get(call.id)} search={search}
            open={() => openCall(call.id)} navigate={key => navigate(key, i)} />
        })}
      </div>
    </aside>}
    {showDetail && <div className="jr-line jr-mobile-nav">
      <button className="jr-back" type="button" ref={back}
        onClick={() => { returnTo.current ??= 0; setDetail(false) }}><ChevronLeft size={18} />К списку</button>
      {pager}
    </div>}
    {selectedCall ? (!mobile || showDetail) && <Session
      key={selectedCall.id + '-' + matchVisit}
      pager={mobile ? null : pager}
      contact={contact}
      crmLink={linked ? '#results/board/' + contact.id : undefined}
      latest={contact?.lastCallId === selectedCall.id}
      refresh={refresh}
      campaign={campaign}
      call={selectedCall}
      at={selectedCall.id === selected ? at : undefined}
      select={select}
      go={go}
      openTraining={training === selectedCall.id}
    />
      : <section className="panel jr-empty" role="status">
        <PhoneCall size={22} aria-hidden="true" />
        <h3>{calls.length ? 'Нет подходящих звонков' : 'Звонков пока нет'}</h3>
        {calls.length ? <>
          <p>{search.trim() ? 'Попробуйте часть номера, имя или несколько слов из разговора.' :
            'Измените период или снимите часть фильтров.'}</p>
          <button className="btn small" onClick={reset}>Очистить поиск и фильтры</button>
        </> : <p>Здесь появятся записи и итоги звонков этой кампании.</p>}
      </section>}
  </div>
}
