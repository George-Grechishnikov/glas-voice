import { useEffect, useRef, useState } from 'react'
import { Layers3, Plus, Search, Trash2, X } from 'lucide-react'
import type { Config, Field } from '../shared.ts'
import { roleProblem } from '../field-roles.ts'
import { changeFieldType, fieldWarnings } from './field-settings.ts'
import { FieldSettings } from './FieldSettings.tsx'
import { uid } from './ui.tsx'

type Props = { config: Config, change: (patch: Partial<Config>) => void }
const types: Record<Field['type'], string> = {
  text: 'Текст', number: 'Число', boolean: 'Да / нет', date: 'Дата', datetime: 'Дата и время', enum: 'Список'
}
const normalized = (s: string) => s.trim().toLowerCase().replaceAll('ё', 'е')

export function FieldsEditor({ config, change }: Props) {
  const { fields, rules } = config
  const [scope, setScope] = useState<Field['scope']>('item')
  const [query, search] = useState('')
  const [added, focusNew] = useState<string>()
  const [active, setActive] = useState<string>()
  const editing = useRef<HTMLTextAreaElement>(null)
  const { warnings, hasAnchor } = fieldWarnings(fields)
  const problem = warnings.size === 0 && roleProblem(fields)
  const list = fields.filter(f => f.scope === scope)
  const key = normalized(query)
  const shown = list.filter(f => f.id === active || !key || normalized([f.label, f.question, types[f.type]].join(' ')).includes(key))
  const limit = fields.length >= 80

  useEffect(() => {
    if (!added || !editing.current) return
    editing.current.focus({ preventScroll: true })
    editing.current.scrollIntoView({ block: 'center' })
    focusNew(undefined)
  }, [added, fields])

  function filter(text: string) {
    search(text)
    setActive(undefined)
  }
  function append() {
    if (limit) return
    const id = uid('field')
    filter('')
    change({ fields: [...fields, { id, label: '', type: 'text', required: false, scope }] })
    focusNew(id)
  }
  function update(f: Field, patch: Partial<Field>) {
    // Keep an edited row visible when the new label no longer matches.
    if (key) setActive(f.id)
    change({ fields: fields.map(row => row.id === f.id ? { ...row, ...patch } : row) })
  }
  function remove(f: Field) {
    const linked = rules.filter(rule => rule.field === f.id).length
    const warning = linked ? ' Связанные правила тоже будут удалены (' + linked + ').' : ''
    if (!confirm('Удалить поле из черновика?' + warning)) return
    change({ fields: fields.filter(x => x.id !== f.id), rules: rules.filter(r => r.field !== f.id) })
  }
  return <div className="stack fields-editor">
    {problem && <p className="field-warning" role="alert">{problem}</p>}
    <div className="block-head"><div><h2>Сбор данных</h2>
      <p>Контакт заполняется один раз. Для каждой позиции создаётся отдельная строка.</p></div>
      <button className="btn small" disabled={limit} onClick={append}><Plus />Поле</button></div>
    {limit && <p className="hint">В схеме уже 80 полей. Для нового поля освободите место.</p>}
    <div className="fields-toolbar">
      <div className="tabs">{(['item', 'contact'] as const).map(x =>
        <button key={x} className={x === scope ? 'active' : ''} aria-pressed={x === scope}
          onClick={() => { setScope(x); filter('') }}>
          {x === 'contact' ? 'Контакт' : 'Позиции 1:N'} · {fields.filter(f => f.scope === x).length}
        </button>)}</div>
      {(list.length > 5 || query) && <div className="fields-search">
        <Search size={16} aria-hidden />
        <input type="search" aria-label="Поиск поля" placeholder="Название, тип или вопрос"
          value={query} onChange={event => filter(event.target.value)}
          onKeyDown={event => { if (event.key === 'Escape') filter('') }} />
        {query && <button aria-label="Очистить поиск полей" onClick={() => filter('')}><X size={15} /></button>}
      </div>}
    </div>
    {!list.length && <div className="empty">Добавьте первое поле для сбора данных.</div>}
    {key && <p className="fields-found" role="status">{shown.length
      ? 'Показано ' + shown.length + ' из ' + list.length : 'Совпадений нет. Измените запрос или выберите другой раздел.'}</p>}
    {scope === 'item' && !hasAnchor && list.length > 0 &&
      <p className="hint">Для разбора нескольких позиций выберите, с какого поля начинать строку. Откройте «Заполнение» у поля типа «Текст» или «Список».</p>}
    {shown.map(f => <div className="field-edit" key={f.id}>
      <textarea className="field-label" rows={1} maxLength={200} aria-label="Название поля" placeholder="Название поля"
        ref={f.id === added ? editing : undefined} value={f.label}
        onChange={e => update(f, { label: e.target.value.replace(/[\r\n]+/gu, ' ') })} />
      <select aria-label="Тип поля" value={f.type}
        onChange={e => update(f, changeFieldType(f, e.target.value as Field['type']))}>
        {Object.entries(types).map(([v, n]) => <option key={v} value={v}>{n}</option>)}
      </select>
      <label className="check"><input type="checkbox" checked={f.required}
        onChange={e => update(f, { required: e.target.checked })} />Обязательное</label>
      <button className="iconbtn remove" onClick={() => remove(f)} title="Удалить поле"
        aria-label={'Удалить поле «' + (f.label || 'Без названия') + '»'}><Trash2 size={16} /></button>
      {f.type === 'enum' && <input className="full" aria-label="Варианты списка" placeholder="Варианты через запятую"
        value={f.options?.join(',') || ''} onChange={e => update(f, { options: e.target.value.split(',') })} />}
      <FieldSettings field={f} warning={warnings.get(f.id)} change={patch => update(f, patch)} />
    </div>)}
    {!!shown.length && <div className="hint"><Layers3 size={17} />Каждую позицию можно исправлять независимо. Значения без источника останутся пустыми.</div>}
  </div>
}
