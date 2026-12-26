import { ArrowDown, ArrowUp, Copy, Trash2 } from 'lucide-react'
import type { Config } from '../shared.ts'

export type EditorProps = { config: Config, change: (patch: Partial<Config>) => void }

type Controls = {
  kind: 'поле' | 'блок' | 'этап' | 'правило'
  index: number
  count: number
  move: (step: number) => void
  copy: () => void
  remove: () => void
  fixed?: boolean
  full?: boolean
  last?: boolean
}

export function EditorControls({ kind, index, count, move, copy, remove, fixed, full, last }: Controls) {
  const order = (step: number) => {
    const direction = step === -1 ? 'вверх' : 'вниз'
    return <button type="button" className="iconbtn" onClick={() => move(step)}
      title={fixed ? 'Для сортировки сбросьте фильтры' : 'Переместить ' + kind + ' ' + direction}
      aria-label={'Переместить ' + kind + ' ' + (index + 1) + ' ' + direction}
      disabled={fixed || index + step < 0 || index + step >= count}>
      {step === -1 ? <ArrowUp size={15} /> : <ArrowDown size={15} />}
    </button>
  }
  return <div className="editor-controls">
    {order(-1)}{order(1)}
    <button type="button" className="iconbtn" disabled={full} onClick={copy}
      title={'Дублировать ' + kind} aria-label={'Дублировать ' + kind + ' ' + (index + 1)}><Copy size={15} /></button>
    <button type="button" className="iconbtn remove" disabled={last} onClick={remove}
      title={'Удалить ' + kind} aria-label={'Удалить ' + kind + ' ' + (index + 1)}><Trash2 size={15} /></button>
  </div>
}

// Focus after React commits the insertion, including after navigating between panes.
export function focusEditor(id: string, select = false) {
  requestAnimationFrame(() => {
    const row = document.getElementById(id)
    const input = row?.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('textarea, input, select')
    input?.focus({ preventScroll: true })
    if (select && (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement)) input.select()
    row?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
}
