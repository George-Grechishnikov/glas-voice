import { useRef } from 'react'
import { optionRuleIds, renameOptionRules } from './field-settings.ts'
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react'
import type { Field, Rule } from '../shared.ts'
import { editorLimits } from './editor-model.ts'
import { focusEditor } from './EditorControls.tsx'

type Props = { field: Field, rules: Rule[], update: (options: string[], rules?: Rule[]) => void }

export function FieldOptions({ field, rules, update }: Props) {
  const values = field.options?.length ? field.options : ['']
  const key = (i: number) => 'option-' + i + '-' + field.id
  const full = values.length >= editorLimits.options
  const editingRules = useRef<string[]>([])
  function add() {
    if (full) return
    update([...values, ''])
    focusEditor(key(values.length))
  }
  function move(i: number, step: number) {
    update(values.toSpliced(i, 1).toSpliced(i + step, 0, values[i]))
    focusEditor(key(i + step))
  }
  function remove(index: number) {
    const count = optionRuleIds(field, values[index], rules).length
    if (count && !confirm('У этого варианта есть связанные правила (' + count + '). После удаления выберите для них другое значение. Удалить вариант?')) return
    update(values.toSpliced(index, 1))
    focusEditor(key(Math.max(0, Math.min(index, values.length - 2))))
  }
  return <div className="list-options">
    <div className="spread"><strong>Варианты списка</strong><small>{values.length} / {editorLimits.options}</small></div>
    {values.map((value, i) => {
      const count = optionRuleIds(field, value, rules).length
      return <div key={i} id={key(i)}>
        <input aria-label={'Вариант списка ' + (i + 1)} value={value} maxLength={200} placeholder="Введите значение"
          onFocus={() => { editingRules.current = optionRuleIds(field, value, rules) }}
          onChange={event => {
            const next = event.target.value
            update(values.with(i, next), renameOptionRules(rules, editingRules.current, value, next))
          }}
          onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            if (i === values.length - 1) add()
            else focusEditor(key(i + 1))
          } }} />
        <div className="editor-controls">
          <button type="button" className="iconbtn" title="Поднять вариант" disabled={!i} onClick={() => move(i, -1)}><ArrowUp size={14} /></button>
          <button type="button" className="iconbtn" title="Опустить вариант" disabled={i === values.length - 1} onClick={() => move(i, 1)}><ArrowDown size={14} /></button>
          <button type="button" className="iconbtn remove" title="Удалить вариант" onClick={() => remove(i)}><X size={15} /></button>
        </div>
        {!!count && <small>При переименовании обновятся правила · {count}</small>}
      </div>
    })}
    <button type="button" className="draft-link" disabled={full} onClick={add}><Plus size={14} />Добавить вариант</button>
  </div>
}
