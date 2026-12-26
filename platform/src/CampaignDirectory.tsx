import { useMemo, useState } from 'react'
import { ChevronRight, Copy, FileClock, Search, SlidersHorizontal, Star, X } from 'lucide-react'
import type { State } from '../shared.ts'
import { campaignIndex, directoryRows, initialDirectory, orders, scopes, type DirectoryFilter } from './campaign-directory.ts'
import './campaign-directory.css'

export type CampaignTarget = 'script' | 'results' | 'history' | 'review'
export type DirectoryActions = {
  activate: (id: string, target?: CampaignTarget) => void, duplicate: (id: string) => void
}
const favoriteKey = 'glas.campaign.favorites'
function loadFavorites() {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(favoriteKey) ?? '[]')
    if (Array.isArray(list)) return new Set<string>(list.filter(key => typeof key === 'string'))
  } catch { /* Continue in memory if storage is unavailable. */ }
  return new Set<string>()
}

// Keep the previous view while visiting a campaign. Search strings stay in this tab.
let lastView = initialDirectory
const options = (entries: Record<string, string>) =>
  Object.entries(entries).map(([id, name]) => <option key={id} value={id}>{name}</option>)

export function CampaignDirectory({ state, activate, duplicate }: DirectoryActions & { state: State }) {
  const [filters, show] = useState(lastView)
  const [favorites, setFavorites] = useState(loadFavorites)
  const rows = useMemo(() => campaignIndex(state), [state])
  const visible = directoryRows(rows, filters, favorites)
  const filtered = filters.search || filters.scope !== 'all'
  function change(patch: Partial<DirectoryFilter>) {
    lastView = { ...filters, ...patch }
    show(lastView)
  }
  function toggle(id: string) {
    const next = new Set(favorites)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setFavorites(next)
    try { localStorage.setItem(favoriteKey, JSON.stringify([...next])) } catch { /* tab only */ }
  }
  return <section className="directory" aria-label="Список кампаний">
    <div className="dir-tools">
      <label><Search size={17}/><input aria-label="Поиск кампаний" placeholder="Название, цель или роль" type="search"
        value={filters.search} onChange={e => change({ search: e.target.value })}/></label>
      <select aria-label="Фильтр кампаний" value={filters.scope} onChange={e => change({ scope: e.target.value as DirectoryFilter['scope'] })}>
        {options(scopes)}</select>
      <select aria-label="Сортировка кампаний" value={filters.sort} onChange={e => change({ sort: e.target.value as DirectoryFilter['sort'] })}>
        {options(orders)}</select>
    </div>
    <div className="dir-summary"><span role="status">{filtered ? 'Найдено ' + visible.length + ' из ' + rows.length : 'Всего кампаний · ' + rows.length}</span>
      {filtered && <button onClick={() => change(initialDirectory)}>Сбросить <X size={14}/></button>}
    </div>
    {!visible.length && <div className="dir-empty">{filters.scope === 'favorites' && !favorites.size
      ? 'Отметьте нужные кампании звёздочкой, чтобы быстро вернуться к ним.' : 'По этим условиям кампаний нет.'}</div>}
    {visible.map(row => {
      const pinned = favorites.has(row.id)
      const star = pinned ? 'Убрать из избранного' : 'В избранное'
      return <article className="dir-card" aria-label={row.name} key={row.id}>
        <div className="dir-id">
          <button className="dir-star" title={star} aria-label={star + ' · ' + row.name} aria-pressed={pinned} onClick={() => toggle(row.id)}>
            <Star size={17} fill={pinned ? 'currentColor' : 'none'}/></button>
          <button className="dir-title" onClick={() => activate(row.id)}>
            <strong>{row.name}<ChevronRight size={17}/></strong>
            <span className="dir-badge" data-status={row.status}><i/>{row.label}</span>
            {!!row.version && row.dirty && <small>Есть черновик</small>}
          </button>
        </div>
        <div className="dir-stats">
          <div><small>Охват</small><b>{row.count ? row.tried + ' из ' + row.count : '—'}</b>
            {row.count > 0 && <progress max={row.count} value={row.tried} aria-label="Охват"/>}</div>
          <div><small>Ответили</small><b>{row.spoken}</b></div>
          <div><small>Позиции</small><b>{row.items}</b></div>
        </div>
        <div className="dir-actions">
          {!row.version && <button className="dir-resume" onClick={() => activate(row.id, 'script')}>Продолжить настройку</button>}
          {!!row.version && <button onClick={() => activate(row.id, 'results')}>CRM</button>}
          {row.review > 0 && <button className="dir-review" onClick={() => activate(row.id, 'review')}>На проверку · {row.review}</button>}
          {!!row.version && <button aria-label="Журнал" title="Журнал" onClick={() => activate(row.id, 'history')}><FileClock size={16}/><span>Журнал</span></button>}
          {!!row.version && <button aria-label="Настройки" title="Настройки" onClick={() => activate(row.id, 'script')}><SlidersHorizontal size={16}/><span>Настройки</span></button>}
          <button aria-label="Создать копию" title="Создать копию" onClick={() => duplicate(row.id)}><Copy size={16}/></button>
        </div>
      </article>
    })}
  </section>
}
