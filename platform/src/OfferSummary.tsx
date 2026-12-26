import { useRef, useState } from 'react'
import { Check, ChevronDown, CircleCheck, Copy, Headphones } from 'lucide-react'
import type { Field, Result } from '../shared.ts'
import { managerSummary, offerSummary } from './offer-summary.ts'
import './offer-summary.css'

type Props = { result: Result, fields: Field[], seek?: (ms: number) => void }
type Reading = ReturnType<typeof offerSummary>[number]['price']

function Term({ value, label, seek }: { value: Reading, label: string, seek: Props['seek'] }) {
  if (!value) return <span className="offer-blank">Не заполнено</span>
  const { text, ms, provisional } = value
  const content = <span>{text}{provisional && <small>Вариант</small>}</span>
  if (!seek || ms == null) return content
  const time = [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60].map(n => String(n).padStart(2, '0')).join(':')
  const action = [label, text, provisional && 'сверить', 'к записи', time].filter(Boolean).join(' · ')
  return <button type="button" className="offer-clip" data-check={provisional} onClick={() => seek(ms)} aria-label={action} title={action}>
    {content}<span className="offer-time"><Headphones size={13} />{time}</span>
  </button>
}

function ManagerNote({ text }: { text: string }) {
  const [status, setStatus] = useState<'ready' | 'copied' | 'select'>('ready')
  const note = useRef<HTMLParagraphElement>(null)
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setStatus('copied')
    } catch {
      if (note.current) document.getSelection()?.selectAllChildren(note.current)
      setStatus('select')
    }
  }
  return <details className="offer-note" onToggle={() => setStatus('ready')}>
    <summary>Сводка для менеджера <ChevronDown size={16}/></summary>
    <div>
      <p ref={note}>{text}</p>
      <footer>
        <span role="status">{status === 'select' ? 'Выделите текст и скопируйте вручную' :
          status === 'copied' ? 'Текст скопирован' : 'Без номера телефона и записи'}</span>
        <button type="button" onClick={copy}>
          {status === 'copied' ? <Check size={15}/> : <Copy size={15}/>} Скопировать
        </button>
      </footer>
    </div>
  </details>
}

export function OfferSummary({ result, fields, seek }: Props) {
  const items = offerSummary(result, fields)
  if (!items.some(it => it.price || it.tax || it.weight && !it.weight.provisional)) return null
  const accepted = items.filter(it => it.accepted).length
  const text = managerSummary(result, fields)
  return <section className="offer-summary" aria-label="Объём, цена и НДС">
    <div className="offer-heading">
      <h4>Условия с места</h4>
      {accepted > 0 && <span><CircleCheck size={15} />{accepted === items.length
        ? 'Сохранено автоматически' : 'Автоматически · ' + accepted + ' из ' + items.length}</span>}
    </div>
    <div className="offer-grid offer-head" aria-hidden="true">
      <span>Партия</span><span>Цена с места</span><span>НДС в цене</span>
    </div>
    {items.map(it => <div key={it.id} className="offer-grid offer-lot">
      <div className="offer-crop">
        <strong>{it.name}</strong>
        {it.weight && <Term value={it.weight} label={it.name + ' · Объём'} seek={seek} />}
        {accepted > 0 && accepted < items.length && it.accepted &&
          <CircleCheck size={15} aria-label="Сохранено автоматически" />}
      </div>
      <div className="offer-price"><span className="offer-label">Цена с места</span>
        <Term value={it.price} label={it.name + ' · Цена с места'} seek={seek} /></div>
      <div><span className="offer-label">НДС в цене</span>
        <Term value={it.tax} label={it.name + ' · НДС'} seek={seek} /></div>
    </div>)}
    {text && <ManagerNote key={text} text={text}/>}
  </section>
}
