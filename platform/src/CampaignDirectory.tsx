import { preference, setPreference } from './preferences.ts'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, Copy, FileClock, ListChecks, Search, SlidersHorizontal, Star, X } from 'lucide-react'
import type { State } from '../shared.ts'
import { campaignIndex, directoryRows, initialDirectory, orders, scopes, type DirectoryFilter } from './campaign-directory.ts'
import { pretty } from './ui.tsx'
import './campaign-directory.css'

export type CampaignTarget = 'summary' | 'script' | 'fields' | 'rules' | 'phone' | 'knowledge' | 'tools' | 'results' | 'history' | 'review' | 'tasks' | 'table' | 'answered' | 'contacts'
export type DirectoryActions = {
  activate: (id: string, target?: CampaignTarget) => void, duplicate: (id: string) => void
}
const goTo = {
  script: 'К сценарию', fields: 'К полям CRM', rules: 'К этапам и правилам',
  tools: 'К инструментам', knowledge: 'К базе знаний', phone: 'К телефонии'
}
const favoriteKey = 'glas.campaign.favorites'
function loadFavorites() {
  try {
    const list: unknown = JSON.parse(preference(favoriteKey) ?? '[]')
    if (Array.isArray(list)) return new Set<string>(list.filter(key => typeof key === 'string'))
  } catch { /* Continue in memory if storage is unavailable. */ }
  return new Set<string>()
}

// Keep the previous view while visiting a campaign. Search strings stay in this tab.
let lastView = initialDirectory
let returnTo: string | undefined
const options = (entries: Record<string, string>) =>
  Object.entries(entries).map(([id, name]) => <option key={id} value={id}>{name}</option>)

export function CampaignDirectory({ state, activate: visit, duplicate }: DirectoryActions & { state: State }) {
  const [filters, show] = useState(lastView)
  const [favorites, setFavorites] = useState(loadFavorites)
  const rows = useMemo(() => campaignIndex(state), [state])
  const visible = directoryRows(rows, filters, favorites)
  const filtered = filters.search.trim() || filters.scope !== 'all'
  const favoriteCount = rows.filter(row => favorites.has(row.id)).length
  const attention = rows.filter(r => r.tasks > 0)
  const urgent = attention.filter(r => r.urgent).length
  const drafts = rows.filter(r => r.dirty).length
  const list = useRef<HTMLElement>(null)
  function activate(id: string, target?: CampaignTarget) {
    returnTo = id
    visit(id, target)
  }
  useEffect(() => {
    // Re-find the same campaign even if new calls have changed the order.
    if (!returnTo) return
    const frame = requestAnimationFrame(() => {
      const row = Array.from(list.current?.querySelectorAll<HTMLElement>('.dir-card') ?? [])
        .find(r => r.dataset.id === returnTo)
      returnTo = undefined
      if (!row) return
      row.querySelector<HTMLButtonElement>('.dir-title')?.focus({ preventScroll: true })
      const box = row.getBoundingClientRect()
      if (box.bottom > innerHeight - 85 || box.top < 0) row.scrollIntoView({ block: 'center' })
    })
    return () => cancelAnimationFrame(frame)
  }, [])
  function change(patch: Partial<DirectoryFilter>) {
    lastView = { ...filters, ...patch }
    show(lastView)
  }
  function toggle(id: string) {
    const next = new Set(favorites)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setFavorites(next)
    setPreference(favoriteKey, JSON.stringify([...next]))
  }
  return <section ref={list} className="directory" aria-label="Список кампаний">
    {(attention.length > 0 || drafts > 0 || favoriteCount > 0 || ['attention', 'draft', 'favorites'].includes(filters.scope)) &&
    <div className="dir-quick" role="group" aria-label="Быстрый отбор кампаний">
      <button aria-pressed={filters.scope === 'all'} onClick={() => change({ scope: 'all' })}>Все <b>{rows.length}</b></button>
      {(favoriteCount > 0 || filters.scope === 'favorites') &&
        <button aria-pressed={filters.scope === 'favorites'} onClick={() => change({ scope: 'favorites' })}>
          <Star size={14}/>Избранные <b>{favoriteCount}</b>
        </button>}
      {(attention.length > 0 || filters.scope === 'attention') && <button className="dir-attention"
        aria-pressed={filters.scope === 'attention'} data-urgent={!!urgent}
        title={urgent ? 'Кампаний со срочными задачами · ' + urgent : 'Кампании с задачами менеджера'}
        onClick={() => change({ scope: 'attention' })}>
        {urgent > 0 && <i/>}С задачами <b>{attention.length}</b></button>}
      {(drafts > 0 || filters.scope === 'draft') && <button aria-pressed={filters.scope === 'draft'}
        onClick={() => change({ scope: 'draft' })}>Черновики <b>{drafts}</b></button>}
    </div>}
    <div className="dir-tools">
      <label><Search size={17}/><input aria-label="Поиск кампаний" placeholder="Название, цель или роль" type="search"
        value={filters.search} onChange={e => change({ search: e.target.value })}/></label>
      <select aria-label="Фильтр кампаний" value={filters.scope} onChange={e => change({ scope: e.target.value as DirectoryFilter['scope'] })}>
        {options(scopes)}</select>
      <select aria-label="Сортировка кампаний" value={filters.sort} onChange={e => change({ sort: e.target.value as DirectoryFilter['sort'] })}>
        {options(orders)}</select>
    </div>
    {(filtered || filters.sort !== initialDirectory.sort) && <div className="dir-summary">
      <span role="status">{filtered ? 'Найдено ' + visible.length + ' из ' + rows.length : orders[filters.sort]}</span>
      <button onClick={() => change(initialDirectory)}>Сбросить <X size={14}/></button>
    </div>}
    {!visible.length && <div className="dir-empty">{filters.scope === 'favorites' && !rows.some(row => favorites.has(row.id))
      ? 'Отметьте нужные кампании звёздочкой, чтобы быстро вернуться к ним.' : 'По этим условиям кампаний нет.'}</div>}
    {visible.map(row => {
      const pinned = favorites.has(row.id)
      const longest = Math.max(1, ...row.durations)
      const star = pinned ? 'Убрать из избранного' : 'В избранное'
      return <article className="dir-card" data-id={row.id} aria-label={row.name} key={row.id}>
        <div className="dir-id">
          <button className="dir-star" title={star} aria-label={star + ' · ' + row.name} aria-pressed={pinned} onClick={() => toggle(row.id)}>
            <Star size={17} fill={pinned ? 'currentColor' : 'none'}/></button>
          <button className="dir-title" onClick={() => activate(row.id)}>
            <strong>{row.name}<ChevronRight size={17}/></strong>
            <span className="dir-badge" data-status={row.status}><i/>{row.label}</span>
            {!!row.version && row.dirty && <small>Есть черновик</small>}
            {row.lastCall && <time dateTime={row.lastCall}>Последний звонок · {pretty(row.lastCall, row.zone)}</time>}
          </button>
        </div>
        {row.lastCall && <button type="button" className="dir-trail"
          title={'Длительность последних звонков · ' + row.durations.length}
          aria-label={'Открыть активность кампании «' + row.name + '»'} onClick={() => activate(row.id)}>
          {row.durations.map((ms, i) => <i key={i} aria-hidden="true" style={{height: Math.max(3, Math.round(34 * ms / longest))}} />)}
        </button>}
        <div className="dir-stats">
          {row.version ? <>
            {row.callCounts ? <button title="История звонков" onClick={() => activate(row.id, 'history')}>
              <small>Звонки</small><b>{row.callCounts.total}</b>
            </button> : <button title="Контакты кампании" onClick={() => activate(row.id, 'contacts')}>
              <small>Охват</small><b>{row.count ? row.tried + ' из ' + row.count : '—'}</b>
              {row.count > 0 && <progress max={row.count} value={row.tried} aria-label="Охват"/>}
            </button>}
            <button title={row.callCounts ? 'Звонки с ответом' : 'Ответившие контакты'} onClick={() => activate(row.id, 'answered')}>
              <small>{row.callCounts ? 'С ответом' : 'Ответили'}</small><b>{row.callCounts?.answered ?? row.spoken}</b>
            </button>
            <button title="Таблица позиций" onClick={() => activate(row.id, 'table')}><small>Позиции</small><b>{row.items}</b></button>
          </> : <>
            <button onClick={() => activate(row.id, 'fields')}><small>Поля CRM</small><b>{row.fields}</b></button>
            <button onClick={() => activate(row.id, 'rules')}><small>Этапы</small><b>{row.stages}</b></button>
            <button onClick={() => activate(row.id, 'rules')}><small>Правила</small><b>{row.rules}</b></button>
          </>}
        </div>
        <div className="dir-actions">
          {!row.version && <button className="dir-resume" onClick={() => activate(row.id, row.steps[0]?.area)}
            title={row.steps[0]?.message ?? 'Открыть обзор перед публикацией'}>
            {row.steps.length ? goTo[row.steps[0].area] : 'Проверить черновик'}
            <ChevronRight size={14}/></button>}
          {!!row.version && <button onClick={() => activate(row.id, 'results')}>CRM</button>}
          {row.tasks > 0 ? <button className="dir-review" data-urgent={row.urgent > 0}
            title="Задачи менеджера" onClick={() => activate(row.id, 'tasks')}>
            {row.urgent ? 'Срочно · ' + row.urgent : 'Задачи · ' + row.tasks}
            <span className="dir-reason">{row.next}</span>
          </button> : row.results > 0 && <button className="dir-review" onClick={() => activate(row.id, 'review')}>Разборы · {row.results}</button>}
          {!!row.version && <button aria-label="Журнал" title="Журнал" onClick={() => activate(row.id, 'history')}><FileClock size={16}/><span>Журнал</span></button>}
          <button type="button" aria-label="Сводка кампании" aria-haspopup="dialog" title="Сводка кампании"
            onClick={() => activate(row.id, 'summary')}><ListChecks size={16}/><span>Сводка</span></button>
          {!!row.version && <button aria-label={row.dirty ? "Черновик · настройки" : "Студия · настройки"} title="Открыть Студию" onClick={() => activate(row.id, row.steps[0]?.area ?? 'script')}><SlidersHorizontal size={16}/><span>{row.dirty ? 'Черновик' : 'Студия'}</span></button>}
          <button aria-label="Создать копию" title="Создать копию" onClick={() => duplicate(row.id)}><Copy size={16}/><span>Копия</span></button>
        </div>
      </article>
    })}
  </section>
}
