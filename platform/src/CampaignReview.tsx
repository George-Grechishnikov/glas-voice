import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ChevronRight, History } from 'lucide-react'
import type { Campaign, Config } from '../shared.ts'
import { api, Dialog, err, pretty, Spin } from './ui.tsx'
import { changes, changeDetails, firstDifference, sections, type publicationIssues, type Area } from './campaign-review.ts'
import './campaign-review.css'

export function PublicationChecks({ issues, jump }: {
  issues: ReturnType<typeof publicationIssues>, jump: (area: Area) => void
}) {
  return <div className="publish-checks" role="alert">
    <b>До публикации осталось исправить</b>
    {issues.map(({ area, message }) => <button key={area} onClick={() => jump(area)}>
      <span>{sections[area]}<small>{message}</small></span><ChevronRight size={17}/>
    </button>)}
  </div>
}

function Difference({ detail, previous }: { detail: string, previous?: string }) {
  if (previous === undefined) return <>{detail}</>
  if (detail.length <= 160 && previous.length <= 160) return <>
    {previous && <span className="change-before">{previous}</span>}
    <span>{detail || 'Очищено'}</span>
  </>
  const diff = firstDifference(previous, detail)
  return <details>
    <summary>Первое отличие на строке {diff.line}</summary>
    <p tabIndex={0} className="change-before"><b>Было</b>{diff.before || 'Пусто'}</p>
    <p tabIndex={0}><b>Станет</b>{diff.after || 'Пусто'}</p>
    {(previous !== diff.before || detail !== diff.after) && <details>
      <summary>Оба текста целиком</summary>
      <p tabIndex={0}><b>Было</b>{previous || 'Пусто'}</p>
      <p tabIndex={0}><b>Станет</b>{detail || 'Пусто'}</p>
    </details>}
  </details>
}

export function Changes({ before, after }: { before: Config, after: Config }) {
  const list = changes(before, after)
  if (!list.length) return <p className="muted">Настройки совпадают.</p>
  const labels = changeDetails(before, after)
  return <dl className="changes">{list.map(({ title, detail, previous }) =>
    <div key={title}><dt>{title}</dt><dd>
      {labels.has(title) ? <details>
        <summary>{detail}</summary>
        <ul>{labels.get(title)?.map((line, i) => <li key={i}>{line}</li>)}</ul>
      </details> : <Difference detail={detail} previous={previous}/>}
    </dd></div>)}</dl>
}

type Props = {
  versions: { number: number, published: string }[], busy: boolean, info: ReactNode,
  campaign: Campaign, draft: Config, close: () => void, restore: (config: Config) => void
}

export function VersionHistory({ versions, busy, info, campaign, draft, close, restore }: Props) {
  const [selected, setSelected] = useState<{ number: number, config: Config, revision: string }>()
  const pending = useRef<AbortController | null>(null)
  const changed = selected && selected.revision !== campaign.updated
  useEffect(() => () => pending.current?.abort(), [])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  async function inspect(number: number) {
    pending.current?.abort()
    const request = new AbortController()
    pending.current = request
    setError('')
    setLoading(true)
    try {
      const config = await api<Config>('campaigns/' + campaign.id + '/versions/' + number,
        undefined, AbortSignal.any([request.signal, AbortSignal.timeout(12000)]))
      if (!request.signal.aborted) setSelected({ number, config, revision: campaign.updated })
    } catch (e) {
      if (!request.signal.aborted) setError(err(e))
    } finally {
      if (!request.signal.aborted) setLoading(false)
    }
  }
  return <Dialog title={selected ? 'Версия ' + selected.number : 'История версий'} onClose={close}>
    {selected ? <>
      <p className="muted">Как изменится текущий черновик, если загрузить эту версию в редактор</p>
      {changed && <div className="revision-warning" role="alert">
        <p>Кампания изменилась в другом окне. Проверьте сравнение с текущим черновиком перед переносом версии.</p>
        <button type="button" className="btn small" onClick={() => setSelected({ ...selected, revision: campaign.updated })}>Сравнение проверено</button>
      </div>}
      <Changes before={draft} after={selected.config}/>
      <p className="muted">Действующая версия сохранится до следующей публикации.</p>
      <div className="spread">
        <button className="btn small" onClick={() => setSelected(undefined)}><ArrowLeft/>Назад</button>
        <button className="btn small primary" disabled={busy || changed || !changes(draft, selected.config).length}
          onClick={() => restore(selected.config)}>В редактор</button>
      </div>
    </> : <>
      {!busy && !info && !versions.length ? <p>Опубликованных версий пока нет.</p> :
        <p className="muted">Выберите версию для сравнения с черновиком.</p>}
      {!busy && !loading && versions.length > 0 && campaign.version > versions[0].number &&
        <p role="status" className="revision-warning">Появилась новая версия. Откройте историю заново, чтобы увидеть её.</p>}
      {busy || loading ? <Spin/> : <div className="pick-list">{versions.map(v =>
        <button key={v.number} onClick={() => inspect(v.number)}>
          <History size={18}/><span><b>Версия {v.number}{v.number === campaign.version ? ' · действующая' : ''}</b>
          <small>{pretty(v.published, campaign.config.phone.timezone)}</small></span><ChevronRight size={16}/>
        </button>)}</div>}
      {error && <p className="notice error" role="alert">{error}</p>}
      {info}
    </>}
  </Dialog>
}
