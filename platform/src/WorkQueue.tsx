import { useId, useMemo, useState } from 'react'
import { ArrowUpRight, ChevronDown, ChevronRight, FileAudio2, ListChecks } from 'lucide-react'
import type { Contact } from '../shared.ts'
import type { WorkItem } from '../work-plan.ts'
import './work-queue.css'

type Props = {
  initiallyOpen?: boolean
  items: WorkItem[]
  contacts: Contact[]
  timezone: string
  open: (item: WorkItem) => void
  sources: ReadonlySet<string>
  openSource: (callId: string) => void
}

type Owner = WorkItem['owner']
const categories = [
  ['manager', 'Менеджер', 'Сейчас нет задач, требующих вашего участия.'],
  ['system', 'Автоматически', 'Нет задач в автоматической обработке.'],
  ['pending', 'Ожидают', 'Нет задач в ожидании.'],
  ['closed', 'Закрыто', 'Закрытых задач пока нет.']
] as const
const pageSize = 5
const urgent = (item: WorkItem) => item.owner === 'manager' && item.priority <= 1

export function WorkQueue({ initiallyOpen = false, items, contacts, timezone, open, sources, openSource }: Props) {
  const id = useId()
  const [expanded, setExpanded] = useState(initiallyOpen)
  const [owner, setOwner] = useState<Owner>('manager')
  const [limit, setLimit] = useState(pageSize)

  // Keep the plan's priority order. Drop stale tasks as soon as their
  // contact disappears, including the shortcut to the first open task.
  const groups = useMemo(() => {
    const people = new Map(contacts.map(c => [c.id, c]))
    const tasks = items.flatMap(item => {
      const contact = item.contactId && people.get(item.contactId)
      return contact ? [{ item, contact }] : []
    })
    return Map.groupBy(tasks, row => row.item.owner)
  }, [items, contacts])
  const manager = groups.get('manager') ?? []
  const first = manager[0]?.item
  const urgentCount = manager.filter(row => urgent(row.item)).length
  const selected = groups.get(owner) ?? []
  const visible = selected.slice(0, limit)
  const remaining = selected.length - visible.length
  const showZone = visible.some(({ item }) => item.dueAt && Number.isFinite(Date.parse(item.dueAt)))
  const stamp = useMemo(() => new Intl.DateTimeFormat('ru-RU', {
    timeZone: timezone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
  }), [timezone])

  return <section className="work-queue" aria-label="Задачи менеджера">
    <div className="wq-head">
      <button type="button" className="wq-toggle" aria-expanded={expanded} aria-controls={id}
        onClick={() => setExpanded(!expanded)}>
        <ListChecks size={17} />
        <span>Задачи<span className="wq-long"> менеджера</span></span>
        <b>{manager.length}</b>
        {urgentCount > 0 && <span className="wq-urgent">Срочно · {urgentCount}</span>}
        <ChevronDown size={15}/>
      </button>
      {first && <button type="button" className="wq-first" onClick={() => open(first)}
        title={'Открыть первую задачу менеджера · ' + first.reason}>
        Открыть первую <ArrowUpRight size={14}/>
      </button>}
    </div>
    <div id={id} hidden={!expanded}>
      {expanded && <>
        <div className="wq-groups" role="group" aria-label="Группы задач">
          {categories.map(([key, label]) => <button type="button" key={key} aria-pressed={owner === key}
            onClick={() => { setOwner(key); setLimit(pageSize) }}>
            {label}<b>{groups.get(key)?.length ?? 0}</b>
          </button>)}
        </div>
        {!visible.length && <p className="wq-empty" role="status">{categories.find(([key]) => key === owner)?.[2]}</p>}
        {!!visible.length && <ol className="wq-list">
          {visible.map(({ item, contact }) => {
            const at = item.dueAt ? Date.parse(item.dueAt) : NaN
            const source = item.owner === 'manager' && item.kind !== 'error' &&
              item.callId && sources.has(item.callId) ? item.callId : undefined
            return <li key={item.id}>
              <button type="button" className="wq-task" onClick={() => open(item)}>
                <strong>{contact.company || contact.phone || 'Без названия'}</strong>
                <span className="wq-reason">{urgent(item) && <span className="wq-urgent">Срочно</span>}{item.reason}</span>
                {Number.isFinite(at) && <time dateTime={item.dueAt}>{stamp.format(at)}</time>}
                <ChevronRight size={16}/>
              </button>
              {source && <button type="button" className="wq-source" onClick={() => openSource(source)}
                aria-label={'Открыть исходный разговор · ' + (contact.company || contact.phone)}
                title="Открыть исходный разговор в журнале"><FileAudio2 size={17}/></button>}
            </li>
          })}
        </ol>}
        {(remaining > 0 || showZone) && <div className="wq-footer">
          {remaining > 0 && <button type="button" onClick={() => setLimit(n => n + pageSize)}>
            Показать ещё {Math.min(remaining, pageSize)} <ChevronDown size={14}/>
          </button>}
          {showZone && <small>Время кампании · {timezone}</small>}
        </div>}
      </>}
    </div>
  </section>
}
