import { useState } from 'react'
import { ArrowDown, ArrowRight, Plus } from 'lucide-react'
import type { Action, Rule, Stage } from '../shared.ts'
import { allowsComparison } from '../field-rules.ts'
import { EditorControls, focusEditor, type EditorProps } from './EditorControls.tsx'
import { copyLabel, earlierMatch, editorLimits, needsValue, normalized, replaced, ruleIssue, swapped } from './editor-model.ts'
import { RuleValue } from './RuleValue.tsx'
import { uid } from './ui.tsx'

export const names: Record<Action, string> = {
  complete: 'Завершить', manager_review: 'Проверка менеджером', schedule_date: 'Звонок по дате',
  retry: 'Повторить', callback_evening: 'Перезвонить вечером'
}
const ops: Record<Rule['op'], string> = { empty: 'Не заполнено', filled: 'Заполнено', eq: 'Равно', gt: 'Больше', lt: 'Меньше' }
const stageKey = (id: string) => 'draft-stage-' + id
export const ruleKey = (id: string) => 'draft-rule-' + id

type Props = EditorProps & { addRule: (fieldId?: string, stageId?: string) => void }

function Stages({ config, change, addRule }: Props) {
  const { stages, fields, rules } = config
  const [removing, setRemoving] = useState('')
  const [target, setTarget] = useState('')
  const full = stages.length >= editorLimits.stages
  function append(source?: Stage) {
    if (full) return
    const id = uid('stage')
    const stage = { id, label: source?.label.trim() ? copyLabel(stages, source.label) : '', description: source?.description ?? '' }
    change({ stages: stages.toSpliced(source ? stages.indexOf(source) + 1 : stages.length, 0, stage) })
    focusEditor(stageKey(id), true)
  }
  function remove(stage: Stage, destination = '') {
    const linked = rules.filter(r => r.stageId === stage.id)
    if (destination && !stages.some(s => s.id === destination && s.id !== stage.id)) return
    const warn = linked.length && !destination ? ' Связанные правила будут удалены (' + linked.length + ').' : ''
    if (!confirm('Удалить этап «' + (stage.label || 'Без названия') + '» из черновика?' + warn)) return
    change({
      stages: stages.filter(s => s.id !== stage.id),
      rules: destination ? rules.map(rule => rule.stageId === stage.id ? { ...rule, stageId: destination } : rule)
        : rules.filter(rule => rule.stageId !== stage.id)
    })
    setRemoving('')
    const index = stages.indexOf(stage)
    const next = stages[index + 1] ?? stages[index - 1]
    if (next) focusEditor(stageKey(next.id))
    else requestAnimationFrame(() => document.getElementById('add-stage')?.focus())
  }
  return <>
    <div className="block-head"><div><h2 tabIndex={-1} id="stages-heading">Этапы воронки</h2>
      <p>Опишите итоги разговора. Порядок этапов задаёт порядок колонок.</p></div>
      <button id="add-stage" className="btn small" disabled={full} onClick={() => append()}><Plus />Этап</button></div>
    {!!stages.length && <div className="draft-jump">
      <button type="button" className="draft-link" onClick={() => document.getElementById('rules-heading')?.focus()}>
        К правилам · {rules.length} <ArrowDown size={14} />
      </button>
      {(stages.length > 5 || rules.length > 2) &&
        <select aria-label="Перейти к этапу или правилу" value="" onChange={event => focusEditor(event.target.value)}>
          <option value="" disabled>Перейти к этапу или правилу</option>
          <optgroup label="Этапы">
            {stages.map((s, i) => <option key={s.id} value={stageKey(s.id)}>{i + 1}. {s.label || 'Без названия'}</option>)}
          </optgroup>
          {!!rules.length && <optgroup label="Правила">
            {rules.map((r, i) => <option key={r.id} value={ruleKey(r.id)}>
              {ruleIssue(config, r) ? 'Ошибка · ' : ''}{i + 1}. {fields.find(f => f.id === r.field)?.label || 'Без поля'} · {ops[r.op]}
            </option>)}
          </optgroup>}
        </select>}
    </div>}
    {full && <p className="hint">В воронке уже {editorLimits.stages} этапов.</p>}
    {!stages.length && <p className="empty">Создайте первый этап, чтобы настроить распределение карточек.</p>}
    <div className="stage-rows">
      {stages.map((s, i) => {
        const related = rules.filter(r => r.stageId === s.id)
        const duplicate = stages.some(other => other.id !== s.id && normalized(s.label) === normalized(other.label))
        return <div key={s.id} className="stage-edit" id={stageKey(s.id)}>
          <div className="stage-core">
            <span className="draft-index">{i + 1}</span>
            <textarea className="stage-label" rows={1} maxLength={200} aria-label="Название этапа"
              value={s.label} placeholder="Название этапа" onChange={e => change({ stages: replaced(stages, s.id, {
                label: e.target.value.replace(/[\r\n]+/gu, ' ')
              }) })} />
            <EditorControls kind="этап" index={i} count={stages.length} full={full}
              move={step => {
                change({ stages: swapped(stages, s.id, stages[i + step]?.id) })
                focusEditor(stageKey(s.id))
              }}
              copy={() => append(s)} remove={() => {
                if (!related.length) return remove(s)
                setTarget('')
                setRemoving(s.id)
                focusEditor('remove-' + stageKey(s.id))
              }} />
          </div>
          {!s.label.trim() ? <p className="editor-issue">Введите название этапа.</p> :
            duplicate && <p className="editor-note">Такое название уже есть. Уточните его, чтобы различать колонки.</p>}
          <textarea rows={1} maxLength={800} aria-label="Описание этапа" value={s.description}
            placeholder="При каком результате отправлять карточку сюда?"
            onChange={e => change({ stages: replaced(stages, s.id, { description: e.target.value }) })} />
          <div className="related-rules">
            {related.map(r => <button className="draft-link" key={r.id} onClick={() => focusEditor(ruleKey(r.id))}>
              Правило {rules.indexOf(r) + 1}<ArrowDown size={13} /></button>)}
            {!!fields.length && rules.length < editorLimits.rules && <button className="draft-link" onClick={() => addRule(undefined, s.id)}>
              <Plus size={14} />Связать с условием</button>}
          </div>
          {removing === s.id && <div className="remove-stage" id={'remove-' + stageKey(s.id)}>
            <p>У этапа есть связанные правила ({related.length}). Их можно перенести на другой этап перед удалением.</p>
            <select aria-label="Перенести правила" value={target} onChange={event => setTarget(event.target.value)}>
              <option value="">Удалить вместе с правилами</option>
              {stages.filter(x => x.id !== s.id).map(x => <option key={x.id} value={x.id}>Перенести в «{x.label || 'Без названия'}»</option>)}
            </select>
            <div className="row"><button className="btn small" onClick={() => { setRemoving(''); focusEditor(stageKey(s.id)) }}>Отмена</button>
              <button className="btn small danger" onClick={() => remove(s, target)}>Удалить этап</button></div>
          </div>}
        </div>
      })}
    </div>
  </>
}

export function RulesEditor(props: Props & { showFields: () => void }) {
  const { config, change, addRule } = props
  const { fields, stages, rules } = config
  const full = rules.length >= editorLimits.rules
  const invalid = rules.filter(r => ruleIssue(config, r))
  function update(rule: Rule, patch: Partial<Rule>) {
    change({ rules: replaced(rules, rule.id, patch) })
  }
  function duplicate(rule: Rule, index: number) {
    if (full) return
    const id = uid('rule')
    change({ rules: rules.toSpliced(index + 1, 0, { ...rule, id }) })
    focusEditor(ruleKey(id))
  }
  function remove(rule: Rule) {
    if (!confirm('Удалить правило из черновика?')) return
    change({ rules: rules.filter(r => r.id !== rule.id) })
    const index = rules.indexOf(rule)
    const next = rules[index + 1] ?? rules[index - 1]
    if (next) focusEditor(ruleKey(next.id))
    else requestAnimationFrame(() => document.getElementById('rules-heading')?.focus())
  }
  return <div className="stack rules-editor">
    <Stages {...props} />
    <div className="block-head rule-heading"><div><h2 tabIndex={-1} id="rules-heading">Правила переходов</h2>
      <p>Действует первое совпадение. Для поля позиции достаточно совпадения в одной строке.</p></div>
      <button className="btn small" disabled={!fields.length || !stages.length || full} onClick={() => addRule()}><Plus />Правило</button>
    </div>
    {!!invalid.length && <button type="button" className="draft-link invalid" onClick={() => focusEditor(ruleKey(invalid[0].id))}>
      Исправить ошибки в правилах · {invalid.length}<ArrowDown size={14} /></button>}
    {!fields.length && <button className="draft-link" onClick={props.showFields}>Добавить поля CRM<ArrowRight size={15} /></button>}
    {full && <p className="hint">Достигнут лимит в {editorLimits.rules} правил.</p>}
    {!rules.length && !!fields.length && !!stages.length && <p className="empty">Добавьте правило для автоматического перехода по значению поля.</p>}
    {rules.map((r, i) => {
      const field = fields.find(f => f.id === r.field)
      const issue = ruleIssue(config, r)
      const earlier = earlierMatch(config, i)
      return <div className="rule-editor" data-invalid={!!issue} key={r.id} id={ruleKey(r.id)}>
        <div className="spread"><strong>Правило {i + 1}</strong>
          <EditorControls kind="правило" index={i} count={rules.length} full={full}
            move={step => {
              change({ rules: swapped(rules, r.id, rules[i + step]?.id) })
              focusEditor(ruleKey(r.id))
            }}
            copy={() => duplicate(r, i)} remove={() => remove(r)} />
        </div>
        <div className="rule-grid">
          <label className="field"><span>Если поле</span>
            <select value={r.field} onChange={e => {
              const selected = fields.find(f => f.id === e.target.value)
              update(r, { field: e.target.value, value: '', op: allowsComparison(selected, r.op) ? r.op : 'empty' })
            }}>
              {!field && <option value={r.field}>Выберите поле</option>}
              {(['contact', 'item'] as const).map(scope => <optgroup key={scope} label={scope === 'item' ? 'Позиции' : 'Контакт'}>
                {fields.filter(f => f.scope === scope).map(f => <option key={f.id} value={f.id}>{f.label || 'Без названия'}</option>)}
              </optgroup>)}
            </select>
          </label>
          <label className="field"><span>Условие</span>
            <select value={r.op} onChange={e => {
              const op = e.target.value as Rule['op']
              update(r, { op, value: needsValue(op) ? r.value : '' })
            }}>
              {Object.entries(ops).map(([key, title]) => <option disabled={!allowsComparison(field, key)} key={key} value={key}>{title}</option>)}
            </select>
          </label>
          {needsValue(r.op) && <label className="field"><span>Значение</span>
            <RuleValue field={field} value={r.value} change={value => update(r, { value })} />
          </label>}
        </div>
        <div className="rule-grid">
          <label className="field"><span>Перевести на этап</span>
            <select value={r.stageId} onChange={e => update(r, { stageId: e.target.value })}>
              <option value="">Сохранить определённый этап</option>
              {r.stageId && !stages.some(s => s.id === r.stageId) && <option value={r.stageId} disabled>Этап недоступен</option>}
              {stages.map(s => <option key={s.id} value={s.id}>{s.label || 'Без названия'}</option>)}
            </select>
          </label>
          <label className="field"><span>Действие</span>
            <select value={r.action} onChange={e => update(r, { action: e.target.value as Action })}>
              {Object.entries(names).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
            </select>
          </label>
        </div>
        {issue && <p className="editor-issue" role="status">{issue}</p>}
        {earlier >= 0 && <p className="editor-note">Условие уже подходит под правило {earlier + 1}. Уточните его или измените порядок.</p>}
        {r.action === 'schedule_date' && <p className="editor-note">Если время перезвона не удастся определить, карточка уйдёт на проверку.</p>}
      </div>
    })}
  </div>
}
