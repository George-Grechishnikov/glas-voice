import { useState, type ReactNode } from 'react'
import { ArrowLeft, ChevronRight, History } from 'lucide-react'
import type { Campaign, Config } from '../shared.ts'
import { api, Dialog, err, pretty, Spin } from './ui.tsx'
import { changes, sections, type publicationIssues, type Area } from './campaign-review.ts'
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

export function Changes({ before, after }: { before: Config, after: Config }) {
  const list = changes(before, after)
  if (!list.length) return <p className="muted">Настройки совпадают.</p>
  return <dl className="changes">{list.map(({ title, detail }) =>
    <div key={title}><dt>{title}</dt><dd>{detail.length > 160
      ? <details><summary>Посмотреть текст</summary><p>{detail}</p></details> : detail}</dd></div>)}</dl>
}

type Props = {
  versions: { number: number, published: string }[], busy: boolean, info: ReactNode,
  campaign: Campaign, draft: Config, close: () => void, restore: (config: Config) => void
}

export function VersionHistory({ versions, busy, info, campaign, draft, close, restore }: Props) {
  const [selected, setSelected] = useState<{ number: number, config: Config }>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  async function inspect(number: number) {
    setError('')
    setLoading(true)
    try {
      const config = await api<Config>('campaigns/' + campaign.id + '/versions/' + number,
        undefined, AbortSignal.timeout(12000))
      setSelected({ number, config })
    } catch (e) { setError(err(e)) }
    finally { setLoading(false) }
  }
  return <Dialog title={selected ? 'Версия ' + selected.number : 'История версий'} onClose={close}>
    {selected ? <>
      <p className="muted">Как изменится текущий черновик, если загрузить эту версию в редактор</p>
      <Changes before={draft} after={selected.config}/>
      <p className="muted">Действующая версия сохранится до следующей публикации.</p>
      <div className="spread">
        <button className="btn small" onClick={() => setSelected(undefined)}><ArrowLeft/>Назад</button>
        <button className="btn small primary" disabled={!changes(draft, selected.config).length}
          onClick={() => restore(selected.config)}>В редактор</button>
      </div>
    </> : <>
      {!busy && !info && !versions.length ? <p>Опубликованных версий пока нет.</p> :
        <p className="muted">Выберите версию для сравнения с черновиком.</p>}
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
