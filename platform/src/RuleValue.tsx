import type { Field } from '../shared.ts'
import { logicalValue } from '../field-rules.ts'

type Props = { field?: Field, value: string, change: (value: string) => void }

export function RuleValue({ field, value, change }: Props) {
  if (field?.type === 'enum' || field?.type === 'boolean') {
    const yesNo = field.type === 'boolean'
    const options = yesNo ? ['Да', 'Нет'] : field.options ?? []
    const selected = yesNo ? logicalValue(value) : undefined
    const literal = selected == null ? value : selected ? 'Да' : 'Нет'
    return <select value={options.includes(literal) ? literal : ''} onChange={e => change(e.target.value)}>
      <option value="">Выберите значение</option>
      {options.map((option, i) => <option key={i} value={option}>{option}</option>)}
    </select>
  }
  return <input type={field?.type === 'date' ? 'date' : 'text'}
    inputMode={field?.type === 'number' ? 'decimal' : undefined}
    placeholder={field?.type === 'datetime' ? 'ISO 8601 с часовым поясом' : undefined}
    value={value} onChange={e => change(e.target.value)} />
}
