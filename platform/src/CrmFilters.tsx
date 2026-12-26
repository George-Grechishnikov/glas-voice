import { useId, useMemo, useState } from 'react'
import { ArrowDownWideNarrow, Check, Columns3, Plus, Search, SlidersHorizontal, X } from 'lucide-react'
import type { Campaign, Field } from '../shared.ts'
import { fieldRole } from '../field-roles.ts'
import type { Card } from './activity.ts'
import { BlockSwitcher } from './CrmBlocks.tsx'
import { columnKey } from './position-fields.ts'
import {
  callLabels, conditionLabels, conditionProblem, filterCount, initialFilters,
  fieldProblem, isProduct, modes, operatorsFor, productGroups, resultLabels, sortLabels, taxField, type Condition, type Filters
} from './crm-filters.ts'
import { normalize, recentDates } from './filter-utils.ts'
import { SavedFilters } from './SavedFilters.tsx'
import './crm-filters.css'

type Props = {
  value: Filters, change: (filters: Filters) => void, campaign: Campaign,
  fields: Field[], count: number, total: number, positionCards?: Card[],
  picked?: string[], editFields?: () => void, columns?: string[], setColumns: (keys?: string[]) => void
}

const options = (labels: Record<string, string>) =>
  Object.entries(labels).map(([key, name]) => <option key={key} value={key}>{name}</option>)

const fieldLabel = (f: Field) => (f.scope === 'contact' ? 'Контакт · ' : '') + f.label
const shortDate = (value: string) => value.split('-').reverse().join('.')
function rangeText(a: string, b: string) {
  return a && b ? a === b ? a : a + ' — ' + b : a ? 'от ' + a : 'до ' + b
}
function summary(condition: Condition) {
  const { mode, value, upper } = condition
  if (conditionProblem(condition)) return 'проверьте условие'
  if ((mode === 'range' || mode === 'contains') && !value.trim() && !upper.trim()) return 'заполнено'
  if (mode === 'range') return rangeText(value, upper)
  if (mode === 'product') return value
  return conditionLabels[mode].toLowerCase() + (value ? ' ' + value : '')
}

type RowProps = { condition: Condition, field?: Field, update: (c: Condition) => void, remove: () => void }
function ConditionRow({ condition, field, update, remove }: RowProps) {
  const { mode, value, upper } = condition
  const problem = fieldProblem(condition, field)
  const operators = operatorsFor(field)
  const id = useId()
  const label = field ? fieldLabel(field) : 'Поле отсутствует в текущей версии'
  const values = mode === 'product' ? undefined : field?.type === 'boolean' ? ['Да', 'Нет'] : field?.type === 'enum' ? field.options ?? [] : undefined
  return <div className="cf-rule" role="group" aria-labelledby={id}>
    <span id={id}>{label}</span>
    <select disabled={!field} value={mode} aria-label={'Условие · ' + label}
      onChange={e => update({ ...condition, mode: e.target.value as Condition['mode'], value: '', upper: '' })}>
      {!operators.includes(mode) && <option disabled value={mode}>{conditionLabels[mode]} · недоступно</option>}
      {operators.map(key =>
        <option key={key} value={key}>{conditionLabels[key]}</option>)}
    </select>
    <div>
      {mode === 'range' && <>
        <input inputMode="decimal" placeholder="От" aria-label={label + ' от'} value={value}
          onChange={e => update({ ...condition, value: e.target.value })}/>
        <input inputMode="decimal" placeholder="До" aria-label={label + ' до'} value={upper}
          onChange={e => update({ ...condition, upper: e.target.value })}/>
      </>}
      {(mode === 'equals' || mode === 'contains' || mode === 'product') && (values ?
        <select aria-label={label + ' · значение'} value={value} onChange={e => update({ ...condition, value: e.target.value })}>
          <option value="">Выберите значение</option>
          {value && !values.includes(value) && <option disabled value={value}>{value} · недоступно</option>}
          {values.map(s => <option key={s}>{s}</option>)}
        </select> :
        <input type={field?.type === 'date' ? 'date' : 'text'} placeholder="Значение" aria-label={label + ' · значение'}
          value={value} onChange={e => update({ ...condition, value: e.target.value })}/>)}
    </div>
    <button type="button" className="iconbtn" aria-label={'Убрать условие · ' + label} onClick={remove}><X size={16}/></button>
    {problem && <small role="alert">{problem}</small>}
  </div>
}

function ProductBar({ cards, campaign, fields, conditions, update }: {
  cards: Card[], campaign: Campaign, fields: Field[], conditions: Condition[], update: (next: Condition[]) => void
}) {
  const product = fields.find(isProduct)
  const groups = useMemo(() => product ? productGroups(cards, campaign, product) : [], [cards, campaign, product])
  const key = product && columnKey(product)
  const current = conditions.find(c => c.field === key && c.mode === 'product')
  const rate = fields.find(f => fieldRole(f) === 'price')
  const price = rate && columnKey(rate)
  const priceRule = conditions.find(c => c.field === price)
  const withPrice = priceRule?.mode === 'saved'
  function select(title: string) {
    if (!key) return
    const next = conditions.filter(c => c !== current)
    if (title) next.push({ field: key, mode: 'product', value: title, upper: '' })
    update(next)
  }
  if (!groups.length || !product) return null
  return <div className="cf-products" role="group" aria-label="Товары по всей кампании">
    <select aria-label="Товар · число позиций в кампании" value={current?.value ?? ''}
      data-active={!!current} onChange={e => select(e.target.value)}>
      <option value="">Все товары</option>
      {current && !groups.some(g => g.title === current.value) && <option value={current.value}>{current.value}</option>}
      {groups.map(g => <option key={g.title} value={g.title}>{g.title} · всего {g.count}</option>)}
    </select>
    {groups.slice(0, 3).map(g => <button type="button" key={g.title} aria-pressed={g.title === current?.value}
      title={g.title + ' · позиций в кампании ' + g.count} onClick={() => select(g.title === current?.value ? '' : g.title)}>
      <span>{g.title}</span><b>{g.count}</b>
    </button>)}
    {price && (!priceRule || withPrice) && <button type="button" className="cf-price" aria-pressed={withPrice}
      title="Только сохранённые цены с места в ₽/т"
      onClick={() => update(withPrice ? conditions.filter(c => c !== priceRule) :
        [...conditions, { field: price, mode: 'saved', value: '', upper: '' }])}>
      {withPrice && <Check size={14}/>}С ценой
    </button>}
  </div>
}

export function CrmFilters({ value, change, campaign, fields, count, total, positionCards, picked, editFields, columns, setColumns }: Props) {
  const [open, setOpen] = useState<'filters' | 'columns'>()
  const id = useId()
  const [columnSearch, setColumnSearch] = useState('')
  const columnOptions = fields.length > 9 && columnSearch.trim()
    ? fields.filter(field => normalize(fieldLabel(field)).includes(normalize(columnSearch)))
    : fields
  const { stages, phone } = campaign.config
  const { query, stage, status, outcome, from, to, sort, conditions } = value
  const active = filterCount(value)
  const filtering = !!active || !!query.trim()
  const changeSome = (patch: Partial<Filters>) => change({ ...value, ...patch })
  const stageLabel = stages.find(s => s.id === stage)?.label ?? (stage === ':missing' ? 'Без этапа' : 'Прежний этап')
  const badDate = !!(from && to && from > to)
  const staleStage = !!stage && stage !== ':missing' && !stages.some(s => s.id === stage)
  const invalid = badDate || staleStage || conditions.some(c => fieldProblem(c, fields.find(f => columnKey(f) === c.field)))
  const priceSort = sort === 'priceLow' || sort === 'priceHigh'
  const allowPrice = fields.some(f => f.scope === 'item' && fieldRole(f) === 'price')
  const add = (key: string) => {
    const field = fields.find(f => columnKey(f) === key)
    if (!field) return
    const first = modes[field.type][0]
    const mode = first === 'equals' || taxField(field) ? 'saved' : first
    changeSome({ conditions: [...conditions, { field: key, mode, value: '', upper: '' }] })
  }
  const without = (index: number) => ({ conditions: conditions.filter((_, i) => i !== index) })
  const chip = (label: string, reset: Partial<Filters>) => <button type="button" title={label}
    aria-label={'Снять фильтр · ' + label} onClick={() => changeSome(reset)}><span>{label}</span><X size={13}/></button>
  const quick = fields.filter(f => ['price', 'volume', 'vat', 'culture'].includes(fieldRole(f) ?? '') &&
    !conditions.some(c => c.field === columnKey(f)))
  function toggle(panel: 'filters' | 'columns') {
    setColumnSearch('')
    setOpen(open === panel ? undefined : panel)
  }
  const showFilters = open === 'filters'
  const sorting = <label className="cf-sort" title={sortLabels[sort]}>
    <ArrowDownWideNarrow size={16}/>
    <select aria-label="Сортировка CRM" value={sort} onChange={e => changeSome({ sort: e.target.value as Filters['sort'] })}>
      {Object.entries(sortLabels).map(([key, label]) =>
        !allowPrice && key !== sort && (key === 'priceLow' || key === 'priceHigh') ? null :
          <option key={key} value={key}>{label}</option>)}
    </select>
  </label>
  return <section className="cf-tools" aria-label="Поиск и фильтры CRM">
    <div className="cf-toolbar" data-table={!!columns}>
      <label className="fn-search"><Search size={16}/>
        <input type="search" value={query} placeholder="Товар, цена, контакт" aria-label="Поиск по товару, показателям и контакту"
          onChange={e => changeSome({ query: e.target.value })}/></label>
      <button type="button" className="btn cf-toggle" aria-expanded={showFilters} aria-controls={id}
        aria-label={active ? 'Фильтры · ' + active : 'Фильтры'} data-active={!!active} onClick={() => toggle('filters')}>
        <SlidersHorizontal size={16}/><span>Фильтры</span>{active > 0 && <b>{active}</b>}
      </button>
      {columns && <button type="button" className="btn cf-columns" aria-expanded={open === 'columns'}
        aria-label="Вид таблицы и столбцы" title="Вид таблицы, сортировка и столбцы" onClick={() => toggle('columns')}>
        <Columns3 size={16}/><span>Вид</span>
      </button>}
      {sorting}
    </div>
    {positionCards && columns && <ProductBar cards={positionCards} campaign={campaign} fields={fields}
      conditions={conditions} update={conditions => changeSome({ conditions })}/>}

    {open === 'columns' && columns && <div className="cf-panel cf-appearance panel">
      <div className="cf-order"><strong>Сортировка</strong>{sorting}</div>
      <BlockSwitcher config={campaign.config} columns={picked ?? []} edit={editFields} setColumns={setColumns}/>
      <div className="cf-row">
        <strong>Столбцы таблицы · {columns.length} из 6</strong>
        <button type="button" className="cf-text" onClick={() => setColumns()}>По умолчанию</button>
      </div>
      {fields.length > 9 && <label className="cf-find-column">
        <Search size={15}/>
        <input type="search" placeholder="Найти столбец" aria-label="Найти столбец"
          value={columnSearch} onChange={e => setColumnSearch(e.target.value)}/>
      </label>}
      <div className="cf-pick">
        {!columnOptions.length && <small role="status">Нет столбцов по этому запросу.</small>}
        {columnOptions.map(f => {
          const key = columnKey(f)
          const selected = columns.includes(key)
          return <label key={key}>
            <input type="checkbox" checked={selected} disabled={selected ? columns.length === 1 : columns.length >= 6}
              onChange={() => setColumns(selected ? columns.filter(k => k !== key) : [...columns, key])}/>
            {fieldLabel(f)}
          </label>
        })}
      </div>
      <small>{columns.length === 6 && 'Чтобы добавить новый столбец, снимите один из выбранных. '}
        В «Таблицу CSV» попадут контакт, номер позиции и выбранные столбцы.</small>
      <div className="cf-end">
        <button type="button" className="btn small" onClick={() => setOpen(undefined)}><Check size={15}/>Готово</button>
      </div>
    </div>}

    {showFilters && <div className="cf-panel panel" id={id}>
      <SavedFilters key={campaign.id} campaignId={campaign.id} timezone={phone.timezone} value={value}
        change={change} invalid={invalid}/>
      <div className="cf-grid">
        <label>Этап<select value={stage} onChange={e => changeSome({ stage: e.target.value })}>
          <option value="">Все этапы</option>
          {staleStage && <option disabled value={stage}>Прежний этап</option>}
          {stages.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
          <option value=":missing">Без этапа</option>
        </select></label>
        <label>Результат<select value={outcome} onChange={e => changeSome({ outcome: e.target.value as Filters['outcome'] })}>
          <option value="">Все результаты</option>{options(resultLabels)}
        </select></label>
        <label>Последняя попытка<select value={status} onChange={e => changeSome({ status: e.target.value as Filters['status'] })}>
          <option value="">Все статусы</option>{options(callLabels)}
        </select></label>
      </div>
      {staleStage && <small role="alert">Этап больше недоступен. Выберите другой.</small>}
      <div className="cf-dates">
        <span>Дата последней попытки <small>{phone.timezone}</small></span>
        <div>
          <input aria-label="С даты" type="date" max={to} value={from} onChange={e => changeSome({ from: e.target.value, recent: undefined })}/>
          <span>—</span>
          <input aria-label="По дату" type="date" min={from} value={to} onChange={e => changeSome({ to: e.target.value, recent: undefined })}/>
        </div>
        <div>{([1, 7, 30] as const).map(n => <button type="button" key={n} className="cf-link"
          aria-pressed={value.recent === n} onClick={() => changeSome({ ...recentDates(phone.timezone, n), recent: n })}>{n === 1 ? 'Сегодня' : n + ' дней'}</button>)}</div>
        {badDate && <small role="alert">Начало периода позже его окончания.</small>}
      </div>
      {(fields.length > 0 || conditions.length > 0) && <div className="cf-data">
        <div className="cf-row">
          <strong>Поля CRM</strong>
          <label><Plus size={15}/><select disabled={!fields.length} value="" aria-label="Добавить условие по полю" onChange={e => add(e.target.value)}>
            <option value="">Добавить условие</option>
            {fields.map(f => <option key={columnKey(f)} value={columnKey(f)}>{fieldLabel(f)}</option>)}
          </select></label>
        </div>
        {quick.length > 0 && <div className="cf-shortcuts">{quick.map(f =>
          <button type="button" key={columnKey(f)} className="cf-link" title={f.label} onClick={() => add(columnKey(f))}>
            <Plus size={13}/>{{ price: 'Цена с места', culture: 'Культура', vat: 'НДС', volume: 'Объём' }[fieldRole(f)!]}
          </button>)}</div>}
        {conditions.map((condition, index) => <ConditionRow key={index} field={fields.find(f => columnKey(f) === condition.field)}
          condition={condition} remove={() => changeSome(without(index))}
          update={updated => changeSome({ conditions: conditions.map((c, i) => index === i ? updated : c) })}/>)}
        {conditions.length > 0 && <small>Все условия относятся к одной позиции. Пустой диапазон или строка поиска по полю показывают все сохранённые значения.</small>}
      </div>}
      <div className="cf-end">
        <button type="button" className="cf-text" disabled={!filtering && sort === 'latest'} onClick={() => change(initialFilters)}>Сбросить всё</button>
        <button type="button" className="btn primary" disabled={invalid}
          onClick={() => setOpen(undefined)}>Показать · {count}</button>
      </div>
    </div>}

    {invalid && !showFilters && <button type="button" className="cf-warning" onClick={() => setOpen('filters')}>
      Проверьте условия фильтра
    </button>}
    {(filtering || sort !== 'latest') && <div className="cf-active">
      {sort !== 'latest' && chip(sortLabels[sort], { sort: 'latest' })}
      <strong role="status">{columns ? 'Позиций' : 'Найдено'} {count} из {total}</strong>
      {stage && chip(stageLabel, { stage: '' })}
      {outcome && chip(resultLabels[outcome], { outcome: '' })}
      {status && chip(callLabels[status], { status: '' })}
      {(from || to) && chip(rangeText(shortDate(from), shortDate(to)), { from: '', to: '', recent: undefined })}
      {conditions.map((c, index) => <span key={index}>{chip(
        (c.mode === 'product' ? '' : (fields.find(f => columnKey(f) === c.field)?.label ?? 'Прежнее поле') + ' · ') + summary(c), without(index)
      )}</span>)}
      {!showFilters && <button type="button" className="cf-text" onClick={() => change(initialFilters)}>Сбросить всё</button>}
    </div>}
    {priceSort && <small className="cf-sort-note">{allowPrice ?
      'Позиции одного контакта идут вместе. Сравниваются сохранённые цены с места в ₽/т, без пересчёта НДС. Карточки без цены в конце.' :
      'В этой кампании нет поля цены с места. Выберите другую сортировку.'}</small>}
  </section>
}
