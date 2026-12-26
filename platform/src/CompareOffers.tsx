import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight, ChevronLeft, ChevronRight, CircleCheck, Headphones, Info, X } from 'lucide-react'
import type { Field } from '../shared.ts'
import { Dialog } from './ui.tsx'
import { readingText, readingNote } from './indicator-copy.ts'
import { compareOffers, matchesAcrossOffers, priceSummary, type OfferRef } from './compare-offers.ts'
import { timestamp, type ProjectedCard } from './position-export.ts'
import type { Indicator } from './position-data.ts'
import './compare-offers.css'

export type { OfferRef }
type Props = {
  selected: OfferRef[], cards: ProjectedCard[], fields: Field[], remove: (ref: OfferRef) => void,
  close: () => void, openCall: (id: string, ms?: number) => void
}
const letters = ['А', 'Б', 'В']

function Reading({ cell, play, index }: { cell?: Indicator, play?: (ms: number) => void, index: number }) {
  if (!cell) return <span className="compare-absent" aria-label="Нет данных">—</span>
  const ms = cell.ms ?? cell.clips[0]?.ms
  const check = cell.kind === 'check' || cell.basis === 'unclear'
  return <div className="compare-value">
    <span className="compare-reading">{readingText(cell)}</span>
    {check && <small className="compare-check" title={readingNote(cell)}>Неоднозначно</small>}
    {play && ms != null && Number.isFinite(ms) && ms >= 0 &&
      <button type="button" className="compare-clip" onClick={() => play(ms)}
        aria-label={'К записи · ' + letters[index] + ' · ' + cell.label + ' · ' + timestamp(ms)}>
        <Headphones size={13}/>{timestamp(ms)}</button>}
  </div>
}

export function CompareOffers({ selected, cards, fields, remove, close, openCall }: Props) {
  const comparison = compareOffers(selected, cards, fields)
  const { columns } = comparison
  const { price, parameters, label, note, delta } = priceSummary(comparison)
  const scroller = useRef<HTMLDivElement>(null)
  const [end, setEnd] = useState(false)
  const [onlyChanges, setOnlyChanges] = useState(false)
  const differences = parameters.filter(row => !matchesAcrossOffers(row))
  const filtered = onlyChanges && columns.length > 1
  const shown = filtered ? differences : parameters
  const previousCount = useRef(columns.length)
  const hidden = parameters.length - shown.length
  const feedback = hidden ? 'Совпадений скрыто · ' + hidden : 'Совпадений нет'

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    // Removing the focused column should keep keyboard navigation inside the sheet.
    if (previousCount.current > columns.length) el.focus({ preventScroll: true })
    previousCount.current = columns.length
    if (columns.length < 3) setEnd(false)
    el.scrollTop = 0
  }, [columns.length, filtered])

  useLayoutEffect(() => {
    const el = scroller.current
    const head = el?.querySelector('thead')
    if (!el || !head) return
    // Keyboard focus must never disappear under a wrapping sticky header.
    const observer = new ResizeObserver(() => {
      el.style.setProperty('--compare-head', head.offsetHeight + 'px')
      el.dataset.pin = String(head.offsetHeight + 108 <= el.clientHeight)
    })
    observer.observe(head)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const move = (right: boolean) => {
    const el = scroller.current
    if (el) el.scrollTo({ left: right ? el.scrollWidth : 0 })
  }
  function open(id: string, ms?: number) {
    close()
    openCall(id, ms)
  }
  const reading = (cell: Indicator | undefined, index: number) => {
    const call = columns[index].offer?.call
    return <Reading cell={cell} index={index} play={call?.recording ? ms => open(call.id, ms) : undefined}/>
  }

  return <Dialog wide title="Сравнение позиций" onClose={close}>
    <section className="compare-offers" data-count={columns.length}>
      <div className="compare-caption">
        {columns.length > 1 && <div className="compare-modes" role="group" aria-label="Параметры">
          <button type="button" aria-pressed={!filtered} onClick={() => setOnlyChanges(false)}>
            Все <span>{parameters.length}</span>
          </button>
          <button type="button" aria-pressed={filtered} onClick={() => setOnlyChanges(true)}>
            Отличия <span>{differences.length}</span>
          </button>
        </div>}
        {columns.length > 2 && <div className="compare-scroll">
          <button type="button" aria-label="К первой позиции" disabled={!end} onClick={() => move(false)}><ChevronLeft size={17}/></button>
          <span aria-live="polite">{end ? 'Б–В' : 'А–Б'}</span>
          <button type="button" aria-label="К третьей позиции" disabled={end} onClick={() => move(true)}><ChevronRight size={17}/></button>
        </div>}
        <div className="compare-info" role="status">
          {filtered && <span className="compare-feedback">{feedback}</span>}
          {delta != null ? <span title={note}>Разброс цен <b>{delta.toLocaleString('ru-RU')} ₽/т</b></span> :
            note && <span className="compare-note"><Info size={15}/>{note}</span>}
        </div>
      </div>
      {!!columns.length && <div className="compare-window" ref={scroller} tabIndex={0} role="region"
        aria-label="Сравнение условий" onScroll={e => {
          const el = e.currentTarget
          setEnd(el.scrollLeft > (el.scrollWidth - el.clientWidth) / 2)
        }} onKeyDown={e => {
          if (e.target !== e.currentTarget || e.currentTarget.scrollWidth === e.currentTarget.clientWidth) return
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
          e.preventDefault()
          move(e.key === 'ArrowRight')
        }}>
        <table aria-label="Позиции и их условия">
          <thead><tr><th scope="col">
            <strong>Параметры</strong>
            <small>{filtered ? 'Различия, пропуски и спорные данные' : 'Прочерк означает отсутствие данных'}</small>
          </th>
            {columns.map(({ ref, offer }, i) => <th key={JSON.stringify(ref)} scope="col">
              <div className="compare-heading">
                <span>{letters[i]}</span>
                <b title={offer?.product}>{offer?.product || (offer ? 'Позиция ' + offer.ordinal : 'Недоступна')}</b>
                <button type="button" title="Убрать из сравнения" onClick={() => remove(ref)}
                  aria-label={'Убрать из сравнения · ' + letters[i] + ' · ' + (offer?.company ?? 'Недоступная позиция') +
                    (offer ? ' · № ' + offer.ordinal : '')}><X size={15}/></button>
              </div>
              {offer ? <>
                <span className="compare-company" title={offer.company}>{offer.company}{offer.product && ' · № ' + offer.ordinal}</span>
                {!!price.length && <div className="compare-rate" data-confirmed={price[i]?.kind === 'saved'}>
                  <small>{label}</small>
                  {reading(price[i], i)}
                </div>}
                <div className="compare-meta">
                  {!offer.active ? <small>Закрыто</small> :
                    offer.accepted && <span className="compare-accepted" title="Условия с места сохранены в CRM">
                      <CircleCheck size={14} aria-label="Условия сохранены"/><span>В CRM</span></span>}
                  {offer.call && <button className="compare-open" type="button" aria-label={'К разговору · ' + letters[i]}
                    onClick={() => open(offer.call!.id)}>К разговору <ArrowUpRight size={13}/></button>}
                </div>
              </> : <span>Карточка изменилась</span>}
            </th>)}
          </tr></thead>
          <tbody>{shown.map(row => <tr key={row.key} data-price={row.price}>
            <th scope="row">{row.label}{row.detail && <small>{row.detail}</small>}
              {columns.length === 3 && !row.cells[1] && !row.cells[end ? 2 : 0] &&
                <button className="compare-reveal" type="button" onClick={() => move(!end)}>
                  {end ? '← К первой' : 'К третьей →'}
                </button>}
            </th>
            {columns.map(({ ref }, i) => <td key={JSON.stringify(ref)}>{reading(row.cells[i], i)}</td>)}
          </tr>)}</tbody>
        </table>
        {!shown.length && <div role="status" className="compare-empty">
          {filtered && parameters.length ? <>Остальные параметры совпадают.
            <button type="button" onClick={() => setOnlyChanges(false)}>Показать все</button>
          </> : 'Других данных нет.'}
        </div>}
      </div>}
    </section>
  </Dialog>
}
