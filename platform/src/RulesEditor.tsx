import { useState } from 'react'
import { ArrowDown, ArrowRight, ArrowUp, Plus } from 'lucide-react'
import type { Action, Rule, Stage } from '../shared.ts'
import { allowsComparison } from '../field-rules.ts'
import { EditorControls, focusEditor, type EditorProps } from './EditorControls.tsx'
import { copyLabel, editorLimits, needsValue, normalized, replaced, ruleIssue, swapped } from './editor-model.ts'
import { RuleValue } from './RuleValue.tsx'
import { uid } from './ui.tsx'
import { actionLabel, conditionLabel, limitedToOffers, names, ops, precedingRule, priceGuard, prioritize, switchField } from './rule-routing.ts'
import './rules-editor.css'

export { names } from './rule-routing.ts'
const stageKey = (id: string) => 'draft-stage-' + id
export const ruleKey = (id: string) => 'draft-rule-' + id

type Props = EditorProps & { addRule: (fieldId?: string, stageId?: string) => void }

function Stages({ config, change, addRule }: Props) {
  const { stages, fields, rules } = config
  const [removing, setRemoving] = useState('')
  const [target, setTarget] = useState('')
  const full = stages.length >= editorLimits.stages
  const validTarget = target === '!delete' || stages.some(s => s.id === target && s.id !== removing)
  function append(source?: Stage) {
    if (full) return
    const id = uid('stage')
    const stage = { id, label: source?.label.trim() ? copyLabel(stages, source.label) : '', description: source?.description ?? '' }
    change({ stages: stages.toSpliced(source ? stages.indexOf(source) + 1 : stages.length, 0, stage) })
    focusEditor(stageKey(id), true)
  }
  function remove(stage: Stage, destination = '') {
    if (stages.length < 2) return
    const linked = rules.filter(r => r.stageId === stage.id)
    if (destination && !stages.some(s => s.id === destination && s.id !== stage.id)) return
    const nextStage = stages.find(s => s.id === destination)
    const warn = nextStage ? ' Перенести правила (' + linked.length + ') на этап «' + nextStage.label + '»?' :
      linked.length ? ' Связанные правила будут удалены (' + linked.length + ').' : ''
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
      <p>Расположите этапы в том порядке, в котором они должны идти на доске CRM.</p></div>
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
              {ruleIssue(config, r) ? 'Ошибка · ' : ''}{i + 1}. {conditionLabel(fields.find(f => f.id === r.field), r)}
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
            <EditorControls kind="этап" index={i} count={stages.length} full={full} last={stages.length === 1}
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
            <textarea className="stage-description" rows={1} maxLength={800} aria-label="Описание этапа" value={s.description}
              placeholder="При каком результате выбрать этот этап?"
              onChange={e => change({ stages: replaced(stages, s.id, { description: e.target.value }) })} />
            {!!fields.length && rules.length < editorLimits.rules && <button className="draft-link stage-add-rule"
              aria-label={'Создать правило для этапа ' + (s.label || i + 1)} onClick={() => addRule(undefined, s.id)}>
              <Plus size={14} />Условие</button>}
          </div>
          {!s.label.trim() ? <p className="editor-issue">Введите название этапа.</p> :
            duplicate && <p className="editor-note">Такое название уже есть. Уточните его, чтобы различать колонки.</p>}
          {!!related.length && <div className="related-rules">
            {related.map(r => <button className="draft-link" key={r.id} onClick={() => focusEditor(ruleKey(r.id))}>
              <span>Правило {rules.indexOf(r) + 1} · {conditionLabel(fields.find(f => f.id === r.field), r)}</span>
              <ArrowDown size={13} /></button>)}
          </div>}
          {removing === s.id && <div className="remove-stage" id={'remove-' + stageKey(s.id)}>
            <p>У этапа есть связанные правила ({related.length}). Их можно перенести на другой этап перед удалением.</p>
            <select aria-label="Перенести правила" value={validTarget ? target : ''} onChange={event => setTarget(event.target.value)}>
              <option value="" disabled>Выберите, что делать с правилами</option>
              {stages.filter(x => x.id !== s.id).map(x => <option key={x.id} value={x.id}>Перенести в «{x.label || 'Без названия'}»</option>)}
              <option value="!delete">Удалить вместе с правилами</option>
            </select>
            <div className="row"><button className="btn small" onClick={() => { setRemoving(''); focusEditor(stageKey(s.id)) }}>Отмена</button>
              <button className="btn small danger" disabled={!validTarget} onClick={() => validTarget && remove(s, target === '!delete' ? '' : target)}>Удалить этап</button></div>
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
  const offer = stages.find(s => s.id === 'offer')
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
    const field = fields.find(f => f.id === rule.field)
    if (!confirm('Удалить правило ' + (rules.indexOf(rule) + 1) + ' из черновика? ' + conditionLabel(field, rule))) return
    change({ rules: rules.filter(r => r.id !== rule.id) })
    const index = rules.indexOf(rule)
    const next = rules[index + 1] ?? rules[index - 1]
    if (next) focusEditor(ruleKey(next.id))
    else requestAnimationFrame(() => document.getElementById('rules-heading')?.focus())
  }
  return <div className="stack rules-editor">
    <Stages {...props} />
    <div className="block-head rule-heading"><div><h2 tabIndex={-1} id="rules-heading">Правила переходов</h2>
      <p>Первое совпадение задаёт результат для всей карточки. Отказ от звонков имеет приоритет.</p></div>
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
      const earlier = precedingRule(config, i)
      const stage = stages.find(s => s.id === r.stageId)
      const autoPrice = priceGuard(r) && r.action === 'manager_review'
      const appointment = r.action === 'schedule_date' || r.action === 'callback_evening'
      return <div className="rule-editor" data-invalid={!!issue} key={r.id} id={ruleKey(r.id)}>
        <div className="spread"><strong>Правило {i + 1}</strong>
          <EditorControls kind="правило" index={i} count={rules.length} full={full}
            move={step => {
              change({ rules: swapped(rules, r.id, rules[i + step]?.id) })
              focusEditor(ruleKey(r.id))
            }}
            copy={() => duplicate(r, i)} remove={() => remove(r)} />
        </div>
        <div className="rule-route">
          <span>{field ? (field.scope === 'item' ? 'Позиция' : 'Контакт') + ' · ' + conditionLabel(field, r) : 'Выберите поле'}</span>
          <ArrowRight size={15} aria-hidden />
          {stage ? <button type="button" className="draft-link" onClick={() => focusEditor(stageKey(stage.id))}>
            <span>{stage.label || 'Этап без названия'}</span><ArrowUp size={14} />
          </button> : <span>{r.stageId ? 'Этап недоступен' : 'Сохранить этап'}</span>}
          <span className="rule-outcome">{actionLabel(r)}</span>
        </div>
        <div className="rule-grid">
          <label className="field"><span>Если поле</span>
            <select value={r.field} onChange={e => {
              const selected = fields.find(f => f.id === e.target.value)
              if (selected) update(r, switchField(selected, r.op))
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
              <option value="">Оставить этап из разбора</option>
              {r.stageId && !stages.some(s => s.id === r.stageId) && <option value={r.stageId} disabled>Этап недоступен</option>}
              {stages.map(s => <option key={s.id} value={s.id}>{s.label || 'Без названия'}</option>)}
            </select>
          </label>
          <label className="field"><span>Действие</span>
            <select value={r.action} onChange={e => update(r, { action: e.target.value as Action })}>
              {(Object.keys(names) as Action[]).map(key => <option key={key} value={key}>{actionLabel(r, key)}</option>)}
            </select>
          </label>
        </div>
        {issue && <p className="editor-issue" role="status">{issue}</p>}
        {earlier >= 0 && <div className="editor-note rule-overlap">
          <p>Условия пересекаются. Если подходят оба правила, приоритет у правила {earlier + 1}.</p>
          <div>
            <button className="draft-link" onClick={() => focusEditor(ruleKey(rules[earlier].id))}>К правилу {earlier + 1}<ArrowUp size={14} /></button>
            <button className="draft-link" onClick={() => {
              change({ rules: prioritize(rules, i, earlier) })
              focusEditor(ruleKey(r.id))
            }}>Поставить это правило выше</button>
          </div>
        </div>}
        {field?.scope === 'item' && <p className="editor-note">Достаточно одной подходящей позиции. Без позиций условие не сработает.</p>}
        {limitedToOffers(config, r) && (offer
          ? <p className="editor-note">Встроенное правило действует только на этапе «{offer.label || 'Без названия'}».</p>
          : <p className="editor-issue">Этап предложения удалён. Чтобы условие действовало на любых этапах, создайте обычное правило.</p>)}
        {autoPrice && <p className="editor-note">Если цену не назвали, CRM оставит поле пустым без задачи менеджеру.
          {r.stageId === 'offer' && ' Согласованный перезвон важнее этого условия.'}</p>}
        {appointment && <p className="editor-note">Для автоперезвона нужно согласованное время.
          Часовой пояс кампании — {config.phone.timezone}.{r.action === 'callback_evening' && ' Вечер по расписанию — ' + config.phone.evening + '.'}</p>}
        {r.action === 'retry' && <p className="editor-note">Перед повтором система учитывает расписание и лимит попыток.
          Интервал — {config.phone.interval} мин. Лимит — {config.phone.attempts}.</p>}
      </div>
    })}
  </div>
}
