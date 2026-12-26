import { useState } from 'react'
import { ArrowLeftRight, ArrowRight, ChevronRight, Plus, Search, X } from 'lucide-react'
import type { Field } from '../shared.ts'
import { fieldRole, roleChoices, roleProblem } from '../field-roles.ts'
import { changeFieldType, fieldWarnings } from './field-settings.ts'
import { copyField, editorLimits, fieldIssue, fieldTypes, normalized, replaced, ruleIssue, swapped } from './editor-model.ts'
import { EditorControls, focusEditor, type EditorProps } from './EditorControls.tsx'
import { FieldSettings } from './FieldSettings.tsx'
import { CrmBlocksEditor } from './CrmBlocks.tsx'
import { FieldOptions } from './FieldOptions.tsx'
import { uid } from './ui.tsx'

type Props = EditorProps & {
  showRules: (id?: string) => void
  addRule: (fieldId: string) => void
}

const labels = { item: 'Позиции', contact: 'Контакт' }
const rowKey = (id: string) => 'draft-field-' + id

export function FieldsEditor({ config, change, addRule, showRules }: Props) {
  const { fields, rules, crmBlocks: blocks = [] } = config
  const [scope, setScope] = useState<Field['scope']>(fields.length && !fields.some(f => f.scope === 'item') ? 'contact' : 'item')
  const [query, search] = useState('')
  const [filter, setFilter] = useState('all')
  const block = blocks.find(b => filter === 'block:' + b.id)
  const missingBlock = (!block && filter.startsWith('block:')) || (filter === 'unassigned' && !blocks.length)
  const subset = missingBlock ? 'all' : filter
  const [expanded, expand] = useState<string[]>([])
  const inBlocks = (f: Field) => blocks.filter(b => b.fields.includes(f.id))
  const [active, setActive] = useState<string>()
  const { warnings, hasAnchor } = fieldWarnings(fields)
  const issue = (f: Field) => fieldIssue(f) || warnings.get(f.id) || roleProblem([f])
  // Match the order of validation on publication, across both sections.
  const problemField = fields.find(fieldIssue) ?? fields.find(f => issue(f))
  const badRules = new Set(rules.filter(r => ruleIssue(config, r)).map(r => r.id))
  const linked = (f: Field) => rules.filter(r => r.field === f.id)
  const list = fields.filter(f => f.scope === scope)
  const key = normalized(query)
  const filtered = !!key || subset !== 'all'
  const invalid = (f: Field) => !!issue(f) || linked(f).some(r => badRules.has(r.id))
  const other = scope === 'item' ? 'contact' : 'item'
  const matches = (f: Field) => {
    if (f.id === active) return true
    if (subset === 'required' && !f.required) return false
    if (subset === 'rules' && !linked(f).length) return false
    if (subset === 'issues' && !invalid(f)) return false
    if (subset === 'unassigned' && inBlocks(f).length) return false
    if (block && !block.fields.includes(f.id)) return false
    if (!key) return true
    const role = fieldRole(f)
    const title = roleChoices(f).find(choice => choice.id === role)?.label
    const content = normalized([f.label, f.question, title, fieldTypes[f.type], ...(f.options ?? []),
      ...inBlocks(f).map(b => b.title)].join(' '))
    return key.split(' ').every(word => content.includes(word))
  }
  const shown = list.filter(matches)
  const elsewhere = filtered ? fields.filter(f => f.scope === other && matches(f)).length : 0
  const limit = fields.length >= editorLimits.fields

  function reset(target = scope) {
    setScope(target)
    setFilter('all')
    search('')
    setActive(undefined)
  }
  function revealProblem(field: Field) {
    reset(field.scope)
    expand(ids => ids.includes(field.id) ? ids : [...ids, field.id])
    requestAnimationFrame(() => {
      const row = document.getElementById(rowKey(field.id))
      if (!row) return
      let target = row.querySelector<HTMLElement>('.field-label')
      if (field.label.trim() && fieldIssue(field)) {
        const values = field.options?.map(value => value.trim()) ?? []
        const blank = values.indexOf('')
        const duplicate = values.findIndex((value, index) => values.indexOf(value) !== index)
        target = row.querySelectorAll<HTMLInputElement>('.list-options input')[Math.max(0, blank >= 0 ? blank : duplicate)]
      } else if (field.label.trim()) {
        const settings = row.querySelector('details')
        if (settings) settings.open = true
        target = row.querySelector('.field-settings select')
      }
      target?.focus({ preventScroll: true })
      target?.scrollIntoView({ block: 'center', inline: 'nearest' })
    })
  }
  function append(source?: Field) {
    if (limit) return
    const id = uid('field')
    const field: Field = source ? copyField(fields, source, id) : { id, label: '', type: 'text', required: false, scope }
    reset()
    change({ fields: fields.toSpliced(source ? fields.indexOf(source) + 1 : fields.length, 0, field) })
    expand(current => [...current, id])
    focusEditor(rowKey(id), true)
  }
  function update(f: Field, patch: Partial<Field>, nextRules = rules) {
    // Keep an edited row visible even when its new contents no longer match.
    if (filtered) setActive(f.id)
    const next = replaced(fields, f.id, patch)
    change(nextRules === rules ? { fields: next } : { fields: next, rules: nextRules })
  }
  function changeType(f: Field, type: Field['type']) {
    const patch = changeFieldType(f, type)
    const effects: string[] = []
    if (f.type === 'enum' && type !== 'enum') {
      if (f.options?.some(value => value.trim())) effects.push('Варианты списка будут удалены.')
      patch.options = undefined
    }
    if (fieldRole(f) && !fieldRole({ ...f, ...patch })) effects.push('Назначение этого поля сбросится.')
    if (linked(f).length) effects.push('Проверьте связанные условия после смены типа.')
    if (effects.length && !confirm(effects.join(' ') + ' Изменить тип поля?')) return
    update(f, patch)
  }
  function transfer(f: Field) {
    const next = f.scope === 'item' ? 'contact' : 'item'
    const effects = [fieldRole(f) && 'Назначение поля сбросится.', linked(f).length > 0 && 'Правила продолжат использовать это поле.'].filter(Boolean)
    if (!confirm('Перенести поле в раздел «' + labels[next] + '»? ' + effects.join(' '))) return
    change({ fields: replaced(fields, f.id, { scope: next, role: f.role === 'custom' ? 'custom' : undefined }) })
    reset(next)
    focusEditor(rowKey(f.id))
  }
  function remove(f: Field) {
    const count = linked(f).length
    const warning = count ? ' Связанные правила тоже будут удалены (' + count + ').' : ''
    const linkedBlocks = inBlocks(f)
    const blocksWarning = linkedBlocks.length ? ' Поле исчезнет из блоков (' + linkedBlocks.length + '). Пустые блоки будут удалены.' : ''
    if (!confirm('Удалить поле из черновика?' + warning + blocksWarning)) return
    const crmBlocks = config.crmBlocks?.map(b => ({ ...b, fields: b.fields.filter(id => id !== f.id) })).filter(b => b.fields.length)
    change({ crmBlocks, fields: fields.filter(x => x.id !== f.id), rules: rules.filter(r => r.field !== f.id) })
    const index = shown.indexOf(f)
    const neighbour = shown[index + 1] ?? shown[index - 1]
    expand(current => current.filter(id => id !== f.id))
    if (neighbour) requestAnimationFrame(() => document.getElementById(rowKey(neighbour.id) + '-toggle')?.focus())
    else requestAnimationFrame(() => document.getElementById('add-draft-field')?.focus())
  }

  return <div className="stack fields-editor">
    <div className="block-head"><div><h2 id="fields-heading" tabIndex={-1}>Поля CRM</h2>
      <p>У контакта одна карточка. Каждая позиция занимает отдельную строку.</p></div>
      <button id="add-draft-field" className="btn small" disabled={limit} onClick={() => append()}><Plus />Поле</button></div>
    {limit && <p className="hint">Достигнут лимит в {editorLimits.fields} полей на кампанию.</p>}
    {problemField && <button type="button" className="field-repair" onClick={() => revealProblem(problemField)}>
      <span>Исправить поле «{problemField.label.trim() || 'Без названия'}» · {labels[problemField.scope]}</span>
      <ArrowRight size={16} aria-hidden />
    </button>}
    <CrmBlocksEditor config={config} change={change} />
    <div className="fields-toolbar">
      <div className="tabs">{(['item', 'contact'] as const).map(x =>
        <button key={x} className={x === scope ? 'active' : ''} aria-pressed={x === scope} onClick={() => { setActive(undefined); setScope(x) }}>
          {labels[x]} · {fields.filter(f => f.scope === x).length}
          {fields.some(f => f.scope === x && invalid(f)) && <span className="draft-invalid-dot" aria-label="Есть ошибки" />}
        </button>)}</div>
      <div className="fields-search">
        <Search size={16} aria-hidden />
        <input type="search" aria-label="Поиск поля" placeholder="Поиск" title="Название, блок, тип, назначение, вопрос или вариант"
          value={query} onChange={event => { search(event.target.value); setActive(undefined) }}
          onKeyDown={event => { if (event.key === 'Escape') { search(''); setActive(undefined) } }} />
        {query && <button aria-label="Очистить поиск полей" onClick={() => { search(''); setActive(undefined) }}><X size={15} /></button>}
      </div>
      <select value={subset} aria-label="Фильтр полей" onChange={e => { setFilter(e.target.value); setActive(undefined) }}>
        <option value="all">Все поля</option>
        <option value="required">Обязательные</option>
        <option value="rules">С правилами</option>
        <option value="issues">С ошибками</option>
        {blocks.length > 0 && <optgroup label="Блоки CRM">
          {blocks.map(b => <option key={b.id} value={'block:' + b.id}>{b.title}</option>)}
          <option value="unassigned">Без блока</option>
        </optgroup>}
      </select>
    </div>
    {filtered && <div className="field-filter-result"><p className="editor-note" role="status">Показано {shown.length} из {list.length}</p>
      {!!elsewhere && <button className="draft-link" onClick={() => { setActive(undefined); setScope(other) }}>
        {labels[other]} · {elsewhere} <ArrowRight size={14} /></button>}
      <button className="draft-link" onClick={() => reset()}>Сбросить фильтры</button></div>}
    {!list.length ? <div className="empty">Добавьте первое поле в раздел «{labels[scope]}».</div> :
      !shown.length && <div className="empty">В этом разделе совпадений нет.</div>}
    {scope === 'item' && !hasAnchor && list.length > 0 &&
      <p className="hint">Чтобы различать позиции, откройте «Заполнение» у поля типа «Текст» или «Список» и выберите назначение «Начало отдельной позиции».</p>}
    <div className="field-rows">
      {shown.map(f => {
        const index = list.indexOf(f)
        const related = linked(f)
        const broken = related.find(r => badRules.has(r.id))
        const warning = issue(f)
        const open = expanded.includes(f.id)
        const linkedBlocks = inBlocks(f)
        const problem = warning || (broken && ruleIssue(config, broken))
        return <div className="field-edit" key={f.id} id={rowKey(f.id)} data-invalid={!!warning || !!broken}>
          <button type="button" className="field-summary" aria-expanded={open} id={rowKey(f.id) + '-toggle'}
            aria-controls={rowKey(f.id) + '-body'}
            onClick={() => {
              expand(open ? expanded.filter(id => id !== f.id) : [...expanded, f.id])
              if (open && active === f.id) setActive(undefined)
            }}>
            <ChevronRight size={16} aria-hidden />
            <span className="field-title">{f.label.trim() || 'Без названия'}</span>
            <span className="field-type">{fieldTypes[f.type]}{f.type === 'enum' && ' · ' + (f.options?.length ?? 0)}</span>
            <span className="field-use">{f.required ? 'Обязательное' : 'По ситуации'}</span>
            <span className="field-links">{related.length > 0 && 'Правила · ' + related.length}</span>
            {!open && problem && <span className="field-summary-error">{problem}</span>}
          </button>
          <div className="field-panel" id={rowKey(f.id) + '-body'} hidden={!open}>
            {open && <>
              <div className="field-core">
                <textarea className="field-label" rows={1} maxLength={200} aria-label="Название поля" placeholder="Название поля"
                  value={f.label} aria-invalid={!f.label.trim()}
                  onChange={e => update(f, { label: e.target.value.replace(/[\r\n]+/gu, ' ') })} />
                <select aria-label="Тип поля" value={f.type} onChange={e => changeType(f, e.target.value as Field['type'])}>
                  {Object.entries(fieldTypes).map(([v, n]) => <option key={v} value={v}>{n}</option>)}
                </select>
                <label className="check"><input type="checkbox" checked={f.required}
                  onChange={e => update(f, { required: e.target.checked })} />Обязательное</label>
                <EditorControls index={index} kind="поле" count={list.length} fixed={filtered} full={limit}
                  move={step => {
                    change({ fields: swapped(fields, f.id, list[index + step]?.id) })
                    focusEditor(rowKey(f.id))
                  }}
                  copy={() => append(f)} remove={() => remove(f)} />
              </div>
              {f.type === 'enum' && <FieldOptions field={f} rules={rules} update={(options, next) => update(f, { options }, next)} />}
              <FieldSettings field={f} warning={warning} change={patch => update(f, patch)}>
                <div className="block-links">
                  <button type="button" onClick={() => transfer(f)}><ArrowLeftRight size={14} />Перенести в «{f.scope === 'item' ? labels.contact : labels.item}»</button>
                  {config.stages.length > 0 && <button type="button" onClick={() => addRule(f.id)} disabled={rules.length >= editorLimits.rules}>
                    <Plus size={14} />Создать правило</button>}
                </div>
              </FieldSettings>
              {!!linkedBlocks.length && <small className="editor-note">Блоки CRM · {linkedBlocks.map(b => b.title).join(', ')}</small>}
              {!!related.length && <div className="related-rules">
                {broken && <span className="editor-issue">Проверьте условия после изменения поля.</span>}
                {related.map(r => <button className={badRules.has(r.id) ? 'draft-link invalid' : 'draft-link'} key={r.id}
                  onClick={() => showRules(r.id)}>Правило {rules.indexOf(r) + 1}<ArrowRight size={14} /></button>)}
              </div>}
            </>}
          </div>
        </div>
      })}
    </div>
    <div className="spread">
      <small className="editor-note">Всего полей · {fields.length} / {editorLimits.fields}</small>
      <button className="btn small" onClick={() => showRules()}>Этапы и правила <ArrowRight size={15} /></button>
    </div>
  </div>
}
