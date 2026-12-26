import { ChevronRight, Columns3, Headphones, ListChecks, ListTodo, PanelsTopLeft, Table2 } from 'lucide-react'

type Go = () => void
type Props = { crm: boolean, hasContacts: boolean, board: Go, table: Go, review: Go, tasks: Go, history: Go, campaigns: Go }

export function WorkspaceGuide({ crm, hasContacts, board, table, review, tasks, history, campaigns }: Props) {
  const steps = [
    { icon: PanelsTopLeft, name: 'Выберите кампанию', hint: 'В списке можно открыть текущую кампанию или создать черновик со своим сценарием.', go: campaigns, hidden: crm },
    { icon: Columns3, name: 'Посмотрите итоги звонков', hint: 'Канбан можно сгруппировать по результатам или по этапам кампании. Смена вида не меняет очередь звонков.', go: board },
    { icon: Table2, name: 'Сравните предложения', hint: 'В «Позициях» выберите товар или найдите условия поиском. Нажмите «Сравнить» и отметьте две или три партии.', go: table },
    { icon: ListChecks, name: 'Посмотрите, что записал ИИ', hint: 'После звонка данные попадают в CRM автоматически. В «Разборах» у показателя можно открыть цитату и перейти к реплике по времени.', go: review },
    { icon: ListTodo, name: 'Разберите задачи', hint: 'Сначала посмотрите, что требует решения менеджера. Для перезвона проверьте время и статус очереди.', go: tasks, hidden: !hasContacts },
    { icon: Headphones, name: 'Откройте журнал', hint: 'В журнале видны отдельные попытки звонков, расшифровки и доступные записи выбранной кампании.', go: history }
  ]
  return <div className="crm-formats guide-steps">
    {steps.filter(step => !step.hidden).map(({ icon: Icon, name, hint, go }) =>
      <button type="button" key={name} onClick={go}>
        <Icon size={20}/><span><strong>{name}</strong><small>{hint}</small></span><ChevronRight size={16}/>
      </button>)}
  </div>
}
