import { useRef, useState } from 'react'
import { ArrowDown, ArrowUp, X } from 'lucide-react'
import { findInScript, type ScriptBlock } from './script-blocks.ts'

type Hit = ReturnType<typeof findInScript>[number]

export function ScriptSearch({ blocks, show, close }: { blocks: ScriptBlock[], show: (hit: Hit) => void, close: () => void }) {
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<Hit>()
  const timer = useRef(0)
  const hits = findInScript(blocks, query)
  const current = hits.findIndex(hit => hit.id === found?.id && hit.start === found.start && hit.end === found.end)
  function next(forward: boolean) {
    if (!hits.length) return
    const index = current < 0 ? (forward ? 0 : hits.length - 1) : (current + (forward ? 1 : -1) + hits.length) % hits.length
    const hit = hits[index]
    setFound(hit)
    cancelAnimationFrame(timer.current)
    show(hit)
    timer.current = requestAnimationFrame(() => {
      const textarea = document.getElementById(hit.id === 'full-script' ? hit.id : 'script-block-' + hit.id)?.querySelector('textarea')
      if (!textarea) return
      textarea.focus({ preventScroll: true })
      textarea.setSelectionRange(hit.start, hit.end)
      textarea.scrollIntoView({ block: 'nearest' })
    })
  }
  return <div className="script-search">
    <input autoFocus type="search" aria-label="Поиск по сценарию" placeholder="Найти в сценарии"
      value={query} onChange={e => { setQuery(e.target.value); setFound(undefined) }}
      onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); next(!e.shiftKey) }
        if (e.key === 'Escape') { e.preventDefault(); close() }
      }}/>
    <span role="status">{!query.trim() ? '' : !hits.length ? 'Нет' : current < 0 ? 'Всего ' + hits.length : (current + 1) + ' / ' + hits.length}</span>
    <button type="button" aria-label="Предыдущее совпадение" disabled={!hits.length} onClick={() => next(false)}><ArrowUp size={16}/></button>
    <button type="button" aria-label="Следующее совпадение" disabled={!hits.length} onClick={() => next(true)}><ArrowDown size={16}/></button>
    <button type="button" aria-label="Закрыть поиск" onClick={close}><X size={16}/></button>
  </div>
}
