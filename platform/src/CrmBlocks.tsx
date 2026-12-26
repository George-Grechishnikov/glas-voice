import { useState } from 'react'
import { ArrowDown, ArrowUp, ChevronDown, Layers3, Plus, Settings2, X } from 'lucide-react'
import type { Config, CrmBlock, Field } from '../shared.ts'
import { Dialog, uid } from './ui.tsx'
import { columnKey } from './position-fields.ts'
import { normalized } from './editor-model.ts'
import './crm-blocks.css'

const titleOf = (field: Field) => field.label.trim() || 'Поле без названия'
const sameKeys = (a: string[], b: string[]) => a.length === b.length && a.every((key, i) => key === b[i])

type EditorProps = { config: Config, change: (patch: Partial<Config>) => void }

export function CrmBlocksEditor({ config, change }: EditorProps) {
  const { fields, crmBlocks: blocks = [] } = config
  const [editing, setEditing] = useState<CrmBlock>()
  const [original, setOriginal] = useState<Config>()
  const [search, setSearch] = useState('')
  const [ordering, setOrdering] = useState(false)
  const byId = new Map(fields.map(f => [f.id, f]))
  const existing = blocks.find(b => b.id === editing?.id)
  const name = normalized(editing?.title ?? '')
  const duplicate = name === 'основные' || blocks.some(b => b.id !== editing?.id && normalized(b.title) === name)
  const selected = editing?.fields ?? []
  const sameLayout = blocks.find(b => b.id !== editing?.id && sameKeys(b.fields, selected))
  const changed = original && (JSON.stringify(original.fields) !== JSON.stringify(fields)
    || JSON.stringify(original.crmBlocks) !== JSON.stringify(config.crmBlocks))
  function start(block?: CrmBlock) {
    setOriginal(config)
    setSearch('')
    setOrdering(false)
    setEditing(block ?? { id: uid('block'), title: '', fields: [] })
  }
  function close() {
    if (editing && (editing.title !== (existing?.title ?? '') || !sameKeys(selected, existing?.fields ?? []))
      && !confirm('Закрыть без сохранения блока?')) return
    setEditing(undefined)
  }
  function save() {
    if (!editing?.title.trim() || !selected.length || duplicate || changed) return
    const block = { ...editing, title: editing.title.trim() }
    change({ crmBlocks: existing ? blocks.map(b => b.id === existing.id ? block : b) : [...blocks, block] })
    setEditing(undefined)
  }
  function remove() {
    if (!existing || changed || !confirm('Удалить блок «' + existing.title + '»? Поля и данные останутся в CRM.')) return
    change({ crmBlocks: blocks.filter(b => b.id !== existing.id) })
    setEditing(undefined)
  }
  const words = normalized(search).split(' ')
  const matches = fields.filter(f => {
    const content = normalized(titleOf(f) + ' ' + (f.scope === 'item' ? 'Позиция' : 'Контакт'))
    return words.every(word => content.includes(word))
  })
  return <div className="crm-blocks-editor">
    <div className="crm-block-heading">
      <b><Layers3 size={16}/>Блоки CRM</b>
      <button type="button" className="draft-link" onClick={() => start()} disabled={!fields.length || blocks.length >= 20}>
        <Plus size={16}/>Создать блок</button>
    </div>
    {blocks.length >= 20 && <p>Все 20 блоков заняты. Откройте любой блок для редактирования.</p>}
    {!fields.length && <p>Сначала добавьте поля. Из них можно собрать блоки для таблицы позиций.</p>}
    {blocks.length > 0 && <div className="crm-block-chips">{blocks.map(b =>
      <button type="button" key={b.id} onClick={() => start(b)} title={b.fields.map(id => byId.get(id)?.label).join(' · ')}>
        {b.title} · {b.fields.length}<ChevronDown size={14}/></button>)}</div>}
    {editing && <Dialog title={existing ? 'Редактировать блок' : 'Новый блок CRM'} onClose={close}>
      <label className="field"><span>Название блока</span><input autoFocus maxLength={80} value={editing.title}
        onChange={e => setEditing({ ...editing, title: e.target.value })} aria-invalid={duplicate}/>
        {duplicate && <small role="alert">{name === 'основные' ? 'Это название занято стандартным набором столбцов.' : 'Такой блок уже есть.'}</small>}</label>
      <div className="crm-block-mode" role="group" aria-label="Столбцы блока">
        <button type="button" aria-pressed={!ordering} onClick={() => setOrdering(false)}>Выбор полей</button>
        <button type="button" aria-pressed={ordering} onClick={() => setOrdering(true)}>
          Порядок <span aria-live="polite">{selected.length} из 6</span>
        </button>
      </div>
      <div className="crm-block-picker">
        {ordering ? <ol className="crm-block-order" aria-label="Порядок столбцов">
          {!selected.length && <li>Сначала выберите поля для блока.</li>}
          {selected.map((id, i) => {
            const label = byId.get(id)?.label || 'Без названия'
            function move(step: -1 | 1) {
              if (!editing || !selected[i + step]) return
              const next = [...selected]
              next[i] = selected[i + step]
              next[i + step] = id
              setEditing({ ...editing, fields: next })
            }
            return <li key={id}>
              <span>{i + 1}. {label}</span>
              {selected.length > 1 && <>
                <button type="button" aria-label={'Выше · ' + label} disabled={!i}
                  onClick={() => move(-1)}><ArrowUp size={15}/></button>
                <button type="button" aria-label={'Ниже · ' + label} disabled={i === selected.length - 1}
                  onClick={() => move(1)}><ArrowDown size={15}/></button>
              </>}
              <button type="button" aria-label={'Убрать из блока · ' + label}
                onClick={() => setEditing({ ...editing, fields: selected.filter(k => k !== id) })}><X size={15}/></button>
            </li>
          })}
        </ol> : <>
          {fields.length > 8 && <input type="search" placeholder="Найти поле" aria-label="Найти поле для блока"
            value={search} onChange={e => setSearch(e.target.value)}/>}
          <div className="crm-block-choices" role="group" aria-label="Поля блока">
            {matches.map(field => {
              const checked = selected.includes(field.id)
              return <label key={field.id}><input type="checkbox" checked={checked} disabled={!checked && selected.length >= 6}
                onChange={() => setEditing({ ...editing, fields: checked ? selected.filter(k => k !== field.id) : [...selected, field.id] })}/>
                <span>{checked && <b>{selected.indexOf(field.id) + 1}.</b>} {titleOf(field)}</span><small>{field.scope === 'item' ? 'Позиция' : 'Контакт'}</small></label>
            })}
            {!matches.length && <p>Нет подходящих полей. <button type="button" className="draft-link" onClick={() => setSearch('')}>Сбросить поиск</button></p>}
          </div>
        </>}
      </div>
      {changed ? <p role="alert">Состав полей изменился в другом окне. Откройте блок заново.</p> :
        <p role="status" className="crm-block-status">{sameLayout
          ? 'Такой же набор и порядок уже есть в блоке «' + sameLayout.title + '».'
          : selected.length === 6 && !ordering
            ? 'Выбрано 6 полей. Чтобы добавить другое, снимите одну отметку.'
            : 'Блок задаёт столбцы в «Позициях». Команда увидит его после публикации.'}</p>}
      <div className="crm-block-heading">
        {existing && <button className="btn small danger" onClick={remove} disabled={!!changed}>Удалить блок</button>}
        <button className="btn small primary" onClick={save} disabled={duplicate || !editing.title.trim() || !selected.length || !!changed}>В черновик</button>
      </div>
    </Dialog>}
  </div>
}

export function BlockSwitcher({ config, columns, setColumns, edit }: {
  config: Config, columns: string[], setColumns: (ids?: string[]) => void, edit?: () => void
}) {
  const byId = new Map(config.fields.map(f => [f.id, columnKey(f)]))
  const blocks = (config.crmBlocks ?? []).map(b => ({ ...b, keys: b.fields.flatMap(id => byId.get(id) ?? []) }))
  if (!blocks.length && !edit) return null
  const active = blocks.find(b => sameKeys(b.keys, columns))
  return <div className="crm-block-chips cf-block-choices" role="group" aria-label="Блоки CRM">
    {blocks.length > 0 && <label>Блок CRM
      <select value={active?.id ?? (columns.length ? ':custom' : '')}
        onChange={e => setColumns(blocks.find(b => b.id === e.target.value)?.keys)}>
        <option value="">Основные</option>
        {columns.length > 0 && !active && <option disabled value=":custom">Свои столбцы</option>}
        {blocks.map(b => <option key={b.id} value={b.id} disabled={!b.keys.length || b.keys.length !== b.fields.length}>
          {b.title}
        </option>)}
      </select>
    </label>}
    {edit && <button type="button" className="blocks-edit" onClick={edit}><Settings2 size={15}/>Настроить блоки</button>}
  </div>
}
