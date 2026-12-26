import { useRef, useState } from 'react'
import { ArrowDownWideNarrow, Download, Headphones, Search, SlidersHorizontal, X } from 'lucide-react'
import type { Call } from '../../shared.ts'
import { recentDates } from '../filter-utils.ts'
import { Dialog } from '../ui.tsx'
import { Compare } from './CallMetrics.tsx'
import { count, statuses } from './presentation.ts'
import {
  activeFilters, checks, emptyFilter, matchingCalls, outcomes, recordings, sortLabels,
  type JournalFilter, type JournalSort
} from './filters.ts'

type FilterProps = {
  answeredOnly: boolean
  zone: string
  found: Call[]
  filters: JournalFilter
  apply: (filters: JournalFilter) => void
}

const criteria = [
  ['status', 'Статус вызова', statuses],
  ['outcome', 'Итог разговора', outcomes],
  ['check', 'Разбор', checks],
  ['audio', 'Аудиозапись', recordings]
] as const

function FilterDialog({ filters, zone, found, apply, close, answeredOnly }: FilterProps & { close: () => void }) {
  const [draft, setDraft] = useState(filters)
  const invalid = !!draft.from && !!draft.to && draft.from > draft.to
  const amount = matchingCalls(found, zone, draft).length
  return <Dialog title="Фильтры журнала" onClose={close}>
    <form className="jr-filter-form" onSubmit={event => {
      event.preventDefault()
      if (invalid) return
      apply(draft)
      close()
    }}>
      <fieldset>
        <legend>Дата начала звонка <span>{zone}</span></legend>
        <div className="jr-filter-grid">
          {(['from', 'to'] as const).map(key => <label key={key}>{key === 'from' ? 'С' : 'По'}
            <input type="date" value={draft[key]} aria-invalid={invalid}
              onChange={e => setDraft({ ...draft, [key]: e.target.value })} />
          </label>)}
        </div>
        {invalid && <p role="alert">Конец периода должен быть не раньше начала.</p>}
        <div className="jr-chips jr-periods">
          {([1, 7, 30] as const).map(days => <button key={days} type="button"
            onClick={() => setDraft({ ...draft, ...recentDates(zone, days) })}>
            {days === 1 ? 'Сегодня' : days + ' дней'}
          </button>)}
          {(draft.from || draft.to) && <button type="button" className="jr-reset"
            onClick={() => setDraft({ ...draft, from: '', to: '' })}>Всё время</button>}
        </div>
      </fieldset>
      <div className="jr-filter-grid">
        {criteria.map(([key, label, options]) => key === 'status' && answeredOnly ? null : <label key={key}>{label}
          <select value={draft[key]} onChange={e => setDraft({ ...draft, [key]: e.target.value })}>
            <option value="">Все</option>
            {Object.entries(options).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          </select>
        </label>)}
      </div>
      <div className="jr-line">
        <button type="button" className="btn" onClick={() => setDraft(emptyFilter)}>Сбросить</button>
        <button type="submit" className="btn primary" disabled={invalid} aria-live="polite">
          Показать {count(amount, 'звонок', 'звонка', 'звонков')}
        </button>
      </div>
    </form>
  </Dialog>
}

type Props = FilterProps & {
  total: number
  search: string
  setSearch: (text: string) => void
  sort: JournalSort
  setSort: (sort: JournalSort) => void
  filtered: Call[]
  current: string
  openCall: (id: string) => void
  download: () => void
}

export function JournalFilters({
  zone, found, filters, apply, total, answeredOnly, search, setSearch, sort, setSort, filtered, current, openCall, download
}: Props) {
  const [open, setOpen] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const active = activeFilters(filters)
  const reviewing = filters.check === 'review'
  const positions = filters.outcome === 'items'
  const reviewCount = reviewing ? filtered.length : !filters.check
    ? matchingCalls(filtered, zone, { ...emptyFilter, check: 'review' }).length : 0
  const itemCount = positions ? filtered.length : !filters.outcome
    ? filtered.filter(call => call.result?.items.length).length : 0
  const chips = active.filter(item => !(reviewing && item.key === 'check' || positions && item.key === 'outcome'))
  const excerpt = !!active.length || !!search.trim()
  const exportLabel = 'Скачать журнал в CSV · ' + count(filtered.length, 'звонок', 'звонка', 'звонков')
  return <div className="jr-index-head">
    <div className="jr-line jr-index-nav">
      <h3 aria-live="polite"><span className="jr-index-title">Звонки</span>
        <b className="jr-total">{excerpt ? filtered.length + ' из ' + total : total}</b>
      </h3>
      <Compare calls={filtered} zone={zone} current={current} select={openCall} />
      <button type="button" className="jr-csv" aria-label={exportLabel} title={exportLabel}
        disabled={!filtered.length} onClick={download}><Download size={16} /></button>
    </div>
    <div className="jr-filters">
      <div className="jr-search">
        <Search size={16} />
        <input ref={input} aria-label="Поиск по имени, номеру, компании, голосу или тексту разговора"
          placeholder="Имя, номер, фраза" value={search}
          onKeyDown={e => { if (e.key === 'Escape') setSearch('') }}
          onChange={e => setSearch(e.target.value)} />
        {search && <button type="button" aria-label="Очистить поиск" onClick={() => { setSearch(''); input.current?.focus() }}>
          <X size={16} /></button>}
      </div>
      <button type="button" className="jr-audio-filter" aria-pressed={filters.audio === 'yes'}
        title="Только с аудиозаписью" aria-label="Только с аудиозаписью"
        onClick={() => apply({ ...filters, audio: filters.audio === 'yes' ? '' : 'yes' })}><Headphones size={17} /></button>
    </div>
    {(itemCount > 0 || positions || reviewCount > 0 || reviewing) && <div className="jr-quick" role="group" aria-label="Быстрые фильтры звонков">
      {(itemCount > 0 || positions) && <button type="button" aria-pressed={positions}
        onClick={() => apply({ ...filters, outcome: positions ? '' : 'items' })}>
        С позициями <b>{positions ? <X size={13} /> : itemCount}</b>
      </button>}
      {(reviewCount > 0 || reviewing) && <button type="button" className="jr-review-toggle" aria-pressed={reviewing}
        onClick={() => apply({ ...filters, check: reviewing ? '' : 'review' })}>
        Есть вопросы <b>{reviewing ? <X size={13} /> : reviewCount}</b>
      </button>}
    </div>}
    <div className="jr-line jr-options">
      <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <SlidersHorizontal size={15} />Фильтры{active.length ? ' · ' + active.length : ''}
      </button>
      <label className="jr-sort">
        <ArrowDownWideNarrow size={15} />
        <select aria-label="Порядок звонков" value={sort} onChange={e => setSort(e.target.value as JournalSort)}>
          {Object.entries(sortLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
    </div>
    {(chips.length > 0 || active.length > 1) && <div className="jr-chips">
      {chips.map(({ key, label }) => <button key={key} type="button" aria-label={'Убрать фильтр «' + label + '»'}
        onClick={() => apply({ ...filters, [key]: '' })}>{label}<X size={13} /></button>)}
      {active.length > 1 && <button type="button" className="jr-reset" onClick={() => apply(emptyFilter)}>Сбросить все</button>}
    </div>}
    {open && <FilterDialog answeredOnly={answeredOnly} zone={zone} filters={filters} found={found} apply={apply} close={() => setOpen(false)} />}
  </div>
}
