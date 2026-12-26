import { readingText, readingNote } from './indicator-copy.ts'
import { useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Headphones, X } from 'lucide-react'
import type { Field } from '../shared.ts'
import { Dialog } from './ui.tsx'
import { compareOffers, type OfferRef } from './compare-offers.ts'
import type { ProjectedCard } from './position-export.ts'
import type { Indicator } from './position-data.ts'
import { timestamp } from './position-export.ts'
import './compare-offers.css'

export type { OfferRef }
type Props = {
  selected: OfferRef[], cards: ProjectedCard[], fields: Field[], remove: (ref: OfferRef) => void,
  close: () => void, openCall: (id: string, ms?: number) => void
}

function Reading({ cell, play }: { cell?: Indicator, play?: (ms: number) => void }) {
  if (!cell) return <span className="compare-absent" aria-label="Нет данных для этой строки">—</span>
  const ms = cell.ms ?? cell.clips[0]?.ms
  const check = cell.kind === 'check' || cell.basis === 'unclear'
  return <>
    <span className="compare-reading">{readingText(cell)}</span>
    {check && <small className="compare-check" title={readingNote(cell)}>Неоднозначно</small>}
    {play && ms != null && Number.isFinite(ms) && ms >= 0 &&
      <button type="button" className="compare-clip" onClick={() => play(ms)}
        aria-label={'К записи · ' + cell.label + ' · ' + timestamp(ms)}>
        <Headphones size={13}/>{timestamp(ms)}</button>}
  </>
}

export function CompareOffers({ selected, cards, fields, remove, close, openCall }: Props) {
  const { columns, rows, separated } = compareOffers(selected, cards, fields)
  const scroller = useRef<HTMLDivElement>(null)
  const [end, setEnd] = useState(false)
  const move = (right: boolean) => {
    const el = scroller.current
    if (el) el.scrollTo({ left: right ? el.scrollWidth : 0 })
  }
  function open(id: string, ms?: number) {
    close()
    openCall(id, ms)
  }
  return <Dialog wide title="Сравнение позиций" onClose={close}>
    <section className="compare-offers" data-count={columns.length}>
      <div className="compare-caption">
        <p>{columns.length < 2 ? 'Выберите ещё одну позицию в таблице.' :
          separated ? 'Цены сгруппированы по товару, доставке и НДС. Спорные суммы стоят отдельно.' :
          'Данные из карточек CRM. Прочерк означает, что значения в этой строке нет.'}</p>
        {columns.length > 2 && <div className="compare-scroll">
          <button type="button" aria-label="К первой позиции" disabled={!end} onClick={() => move(false)}><ChevronLeft size={17}/></button>
          <span aria-live="polite">{end ? '2–3' : '1–2'}</span>
          <button type="button" aria-label="К третьей позиции" disabled={end} onClick={() => move(true)}><ChevronRight size={17}/></button>
        </div>}
      </div>
      {!!columns.length && <div className="compare-window" ref={scroller} tabIndex={0} role="region"
        aria-label="Сравнение условий" onScroll={e => {
          const el = e.currentTarget
          setEnd(el.scrollLeft > (el.scrollWidth - el.clientWidth) / 2)
        }}>
        <table aria-label="Позиции и их условия">
          <thead><tr><th scope="col">Параметр</th>
            {columns.map(({ ref, offer }) => <th key={JSON.stringify(ref)} scope="col">
              <div className="compare-heading">
                <b>{offer?.product || (offer ? 'Позиция ' + offer.ordinal : 'Недоступна')}</b>
                <button type="button" title="Убрать из сравнения" onClick={() => remove(ref)}
                  aria-label={'Убрать из сравнения · ' + (offer?.company ?? 'Недоступная позиция') +
                    (offer ? ' · № ' + offer.ordinal : '')}><X size={15}/></button>
              </div>
              {offer ? <>
                <span title={offer.company}>{offer.company}{offer.product && ' · № ' + offer.ordinal}</span>
                {!offer.active ? <small>Разговор закрыт</small> :
                  offer.accepted && <small className="compare-accepted">Условия с места приняты</small>}
                {offer.call && <button className="compare-open" type="button"
                  onClick={() => open(offer.call!.id)}>К разговору</button>}
              </> : <span>Карточка изменилась</span>}
            </th>)}
          </tr></thead>
          <tbody>{rows.map(row => <tr key={row.key} data-price={row.price}>
            <th scope="row">{row.label}{row.detail && <small>{row.detail}</small>}
              {columns.length === 3 && !row.cells[1] && !row.cells[end ? 2 : 0] &&
                <button className="compare-reveal" type="button" onClick={() => move(!end)}>
                  {end ? '← К первой' : 'К третьей →'}
                </button>}
            </th>
            {columns.map(({ ref, offer }, i) => {
              const call = offer?.call
              return <td key={JSON.stringify(ref)}>
                <Reading cell={row.cells[i]} play={call?.recording ? ms => open(call.id, ms) : undefined}/>
              </td>
            })}
          </tr>)}</tbody>
        </table>
      </div>}
      {!rows.length && !!columns.length && <p role="status">Доступных значений нет.</p>}
    </section>
  </Dialog>
}
