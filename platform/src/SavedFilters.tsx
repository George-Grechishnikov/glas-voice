import { useEffect, useState } from 'react'
import { Bookmark, Trash2 } from 'lucide-react'
import { Dialog } from './ui.tsx'
import { filterCount, type Filters } from './crm-filters.ts'
import { applyFilter, filterStorageKey, parseFilters, saveFilter, type SavedFilter } from './saved-filters.ts'
import { normalize } from './filter-utils.ts'

type Props = {
  campaignId: string, timezone: string, value: Filters, invalid: boolean,
  change: (filters: Filters) => void
}

export function SavedFilters({ campaignId, timezone, value, invalid, change }: Props) {
  const key = filterStorageKey(campaignId)
  const [list, setList] = useState<SavedFilter[]>([])
  const [name, setName] = useState<string>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const duplicate = name && list.some(entry => normalize(entry.name) === normalize(name))

  useEffect(() => {
    function reload() {
      try {
        setList(parseFilters(localStorage.getItem(key)))
        setError('')
      } catch {
        setList([])
        setError('Сохранённые фильтры недоступны. Проверьте хранилище браузера.')
      }
    }
    const listen = (e: StorageEvent) => { if (!e.key || e.key === key) reload() }
    reload()
    window.addEventListener('storage', listen)
    return () => window.removeEventListener('storage', listen)
  }, [key])

  function update(next: (current: SavedFilter[]) => SavedFilter[], message: string) {
    try {
      const entries = next(parseFilters(localStorage.getItem(key)))
      localStorage.setItem(key, JSON.stringify(entries))
      setList(entries)
      setName(undefined)
      setError('')
      setNotice(message)
    } catch {
      setError('Не удалось сохранить изменения. Проверьте настройки фильтра и доступ к хранилищу браузера.')
    }
  }

  const canSave = !invalid && (!!filterCount(value) || value.sort !== 'latest')
  return <div className="cf-presets">
    <div className="cf-presets-list">
      {list.map(item => <span key={item.name}>
        <button type="button" title={item.name} onClick={() => {
          change({ ...applyFilter(item, timezone), query: value.query })
          setNotice('Применён фильтр «' + item.name + '»')
        }}>{item.name}</button>
        <button type="button" aria-label={'Удалить фильтр «' + item.name + '»'} onClick={() => {
          if (confirm('Удалить сохранённый фильтр «' + item.name + '» из этого браузера?')) {
            update(current => current.filter(entry => entry.name !== item.name), 'Фильтр удалён')
          }
        }}><Trash2 size={14}/></button>
      </span>)}
      <button type="button" className="cf-text" disabled={!canSave} onClick={() => {
        setError('')
        setName('')
      }}><Bookmark size={15}/>Сохранить фильтр</button>
    </div>
    {error && name === undefined && <small role="alert">{error}</small>}
    <span className="cf-live" role="status">{notice}</span>
    {name !== undefined && <Dialog title="Сохранить фильтр" onClose={() => setName(undefined)}>
      <form className="stack" onSubmit={e => {
        e.preventDefault()
        if (canSave && name.trim()) update(current => saveFilter(current, name, value), 'Фильтр сохранён')
      }}>
        <label className="field">Название<input autoFocus required maxLength={60} value={name} onChange={e => setName(e.target.value)}/></label>
        <p className="muted">Условия и сортировка сохранятся для этой кампании в этом браузере. Строка поиска не сохраняется. При применении останется текущий поисковый запрос.</p>
        {value.recent && <p>Период обновится при применении фильтра. {value.recent === 1 ? 'Будет выбран текущий день.' : 'Дней в периоде · ' + value.recent}</p>}
        {duplicate && <p role="status">Фильтр с таким названием уже есть. Его условия будут заменены.</p>}
        {error && <small role="alert">{error}</small>}
        <div className="end">
          <button type="button" className="btn" onClick={() => setName(undefined)}>Отмена</button>
          <button type="submit" className="btn primary" disabled={!canSave || !name.trim()}>{duplicate ? 'Заменить' : 'Сохранить'}</button>
        </div>
      </form>
    </Dialog>}
  </div>
}
