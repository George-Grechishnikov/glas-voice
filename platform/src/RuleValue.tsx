import type { Field } from '../shared.ts'
import { logicalValue } from '../field-rules.ts'

type Props = { field?: Field, value: string, change: (value: string) => void }

export function RuleValue({ field, value, change }: Props) {
  if (field?.type === 'enum' || field?.type === 'boolean') {
    const yesNo = field.type === 'boolean'
    const options = yesNo ? ['Да', 'Нет'] : [...new Set(field.options?.map(s => s.trim()).filter(Boolean))]
    const selected = yesNo ? logicalValue(value) : undefined
    const literal = selected == null ? value : selected ? 'Да' : 'Нет'
    return <select value={literal} onChange={e => change(e.target.value)}>
      <option value="">Выберите значение</option>
      {literal && !options.includes(literal) && <option value={literal} disabled>Недоступно · {literal}</option>}
      {options.map(option => <option key={option} value={option}>{option}</option>)}
    </select>
  }
  return <input type={field?.type === 'date' ? 'date' : 'text'} maxLength={200}
    inputMode={field?.type === 'number' ? 'decimal' : undefined}
    placeholder={field?.type === 'datetime' ? 'ISO 8601 с часовым поясом' : field?.type === 'number' ? 'Введите число' : undefined}
    value={value} onChange={e => change(e.target.value)} />
}
