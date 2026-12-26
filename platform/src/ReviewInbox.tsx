import { useEffect, useRef, type ReactNode } from 'react'
import { ArrowLeft, ChevronLeft, ChevronRight, CircleCheck, Headphones, ListMinus } from 'lucide-react'
import { type ReviewEntry, type ReviewFilter, matchesReview } from './review-model.ts'
import { callLabels } from './crm-filters.ts'

const modes = [
  ['all', 'Все'], ['check', 'Есть расхождения'], ['missing', 'Есть пропуски'], ['other', 'Остальные']
] as const
type Props = {
  entries: ReviewEntry[], filtered: ReviewEntry[], mode: ReviewFilter, setMode: (value: ReviewFilter) => void,
  linked?: string, outside?: ReviewEntry, select: (key: string | null) => void,
  detail: (entry: ReviewEntry) => ReactNode, zone: string
}

function preview(entry: ReviewEntry) {
  const { card, checks, gaps } = entry
  const first = checks.length ? checks : gaps
  if (first.length) return (checks.length ? 'Неоднозначно' : 'Нет данных') + ' · ' +
    first.slice(0, 2).join(', ') + (first.length > 2 ? ' +' + (first.length - 2) : '')
  if (card.result?.conversationDeclined) return 'Отказ от разговора'
  if (card.contact && card.contact.status !== 'answered') return callLabels[card.contact.status]
  if (card.call?.analysis?.localBackup) return 'Восстановлено из расшифровки'
  if (card.call?.analysis?.status === 'failed') return 'Ошибка разбора'
  if (card.result?.acceptance?.card) return 'Карточка принята автоматически'
  if (card.result?.acceptance?.terms.length) return 'Условия сохранены'
  if (card.result?.refusal === 'refused_do_not_call') return 'Не звонить'
  if (card.result?.refusal === 'refused_non_target') return 'Нецелевой контакт'
  if (!card.call?.analysis && !card.result?.items.length) return 'Нет сведений об авторазборе'
  if (card.result && !card.result.items.length) return 'Без позиций'
  return card.result?.reason || 'Результат звонка'
}

export function ReviewInbox({ entries, filtered, mode, setMode, linked, outside, select, detail, zone }: Props) {
  const list = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const active = linked ? filtered.findIndex(e => e.card.key === linked) : 0
  const selected = active < 0 ? outside : filtered[active]
  const stamp = new Intl.DateTimeFormat('ru-RU', { timeZone: zone, day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit' })
  useEffect(() => {
    if (!linked) return
    const el = list.current?.querySelector<HTMLElement>('[aria-current]')
    if (el && list.current) {
      const area = list.current.getBoundingClientRect()
      const row = el.getBoundingClientRect()
      if (row.top < area.top || row.bottom > area.bottom) list.current.scrollTop += row.top - area.top
    }
    if (panel.current) {
      const box = panel.current.getBoundingClientRect()
      if (box.top < 0 || box.top > window.innerHeight * .55) panel.current.scrollIntoView({block:'start'})
    }
  }, [linked])
  return <div className="rv-space" data-linked={!!linked}>
    <div className="rv-modes" role="group" aria-label="Результат разбора">
      {modes.map(([key, label]) => {
        const n = entries.filter(row => matchesReview(row, key)).length
        if (!n && key !== mode && key !== 'all') return null
        return <button key={key} type="button" aria-pressed={mode === key}
          onClick={() => setMode(key)}>{label} <span>{n}</span></button>
      })}
    </div>
    {!filtered.length && !linked ? <div className="fn-blank panel">
      <CircleCheck size={23}/><h3>В этой группе нет карточек</h3>
      <button className="btn small" onClick={() => setMode('all')}>Все разборы</button>
    </div> : <div className="rv-grid">
      <div ref={list} className="rv-list" role="group" aria-label="Разборы звонков">
        {filtered.map(entry => {
          const { card, products, checks } = entry
          const time = (card.attempt ?? card.call)?.started
          return <button type="button" key={card.key} className="rv-row" aria-current={selected === entry ? 'true' : undefined}
            onClick={() => select(card.key)}>
            <strong>{card.company || card.phone || 'Без названия'}</strong>
            {products.length > 0 && <span>{products.join(' · ')}</span>}
            <small data-check={!!checks.length}>{checks.length ? <Headphones size={14}/> : <ListMinus size={14}/>}
              <span>{preview(entry)}</span></small>
            {time && <time dateTime={time}>{stamp.format(new Date(time))}</time>}
            <ChevronRight size={16}/>
          </button>
        })}
      </div>
      <div className="rv-detail" ref={panel}>
        <div className="rv-turn">
          <button type="button" className="rv-back" onClick={() => select(null)}><ArrowLeft size={15}/>К списку</button>
          {active >= 0 && selected && <>
            <span aria-live="polite">{active + 1} из {filtered.length}</span>
            <button type="button" aria-label="Предыдущая карточка" disabled={active <= 0}
              onClick={() => select(filtered[active - 1].card.key)}><ChevronLeft size={17}/></button>
            <button type="button" aria-label="Следующая карточка" disabled={active >= filtered.length - 1}
              onClick={() => select(filtered[active + 1].card.key)}><ChevronRight size={17}/></button>
          </>}
        </div>
        {active < 0 && <div className="rv-outside">
          <span>{outside ? 'Карточка вне текущей выборки. В выгрузку не попадёт.' : 'Карточки больше нет в этой кампании.'}</span>
          <button type="button" onClick={() => select(null)}>К выборке</button>
        </div>}
        {selected && detail(selected)}
      </div>
    </div>}
  </div>
}
