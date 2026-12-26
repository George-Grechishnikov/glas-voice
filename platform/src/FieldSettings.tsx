import type { ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { fieldRole, roleChoices } from '../field-roles.ts'
import type { Field } from '../shared.ts'
import './field-settings.css'

type Props = {
  field: Field
  children?: ReactNode
  warning?: string
  change: (patch: Partial<Field>) => void
}

function roleHint(role: string | undefined, custom: boolean) {
  if (role === 'item_anchor' || role === 'culture') {
    return 'Каждое новое значение начинает отдельную строку. Остальные поля относятся к этой позиции.'
  }
  if (role) return 'После публикации назначение сохранится при переименовании поля.'
  if (custom) return 'Автоматический подбор назначения отключён.'
  return 'Если название совпадёт с известным полем, назначение подберётся автоматически.'
}

export function FieldSettings({ field, warning, change, children }: Props) {
  const choices = roleChoices(field)
  const role = fieldRole(field)
  const title = (id?: string) => choices.find(option => option.id === id)?.label
  const automatic = title(fieldRole({ ...field, role: undefined }))
  const autoLabel = 'Авто · ' + (automatic ?? 'по названию поля')
  const label = field.role === 'custom' ? 'Своё поле' : title(field.role) ?? autoLabel

  return <div className="full field-settings">
    <details>
      <summary aria-label={`Заполнение поля «${field.label || 'Без названия'}». ${label}`}>
        <ChevronRight size={14} aria-hidden />
        <span>Заполнение</span>
        <span className="field-binding">{label}{field.question?.trim() && ' · с вопросом'}</span>
      </summary>
      <div className="field-options">
        <label className="field">
          <span>Назначение поля</span>
          <select value={field.role ?? ''} onChange={event => change({ role: event.target.value || undefined })}>
            <option value="">{autoLabel}</option>
            <option value="custom">Своё поле</option>
            {choices.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
          <small>{roleHint(role, field.role === 'custom')}</small>
        </label>
        <label className="field">
          <span>Вопрос-подсказка <small>необязательно</small></span>
          <input value={field.question ?? ''} maxLength={160} placeholder="Как спросить об этом в разговоре?"
            onChange={event => change({ question: event.target.value || undefined })} />
          <small>{!role || role === 'item_anchor'
            ? 'Укажите фразу из вопроса. По ней можно связать короткий ответ с полем.'
            : 'Менеджер может использовать вопрос по смыслу. Значение проверяется по правилам назначения.'}</small>
        </label>
      </div>
      {children}
    </details>
    {warning && <p className="field-warning" role="status">{warning}</p>}
  </div>
}
