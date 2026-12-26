import { useMemo, useState } from 'react'
import { ArrowUpRight, ChevronDown, ChevronRight, FileAudio2, Search } from 'lucide-react'
import type { Contact } from '../shared.ts'
import type { WorkItem } from '../work-plan.ts'
import { normalize, phoneDigits } from './filter-utils.ts'
import './work-queue.css'

type Props = {
  campaignId: string
  items: WorkItem[]
  contacts: Contact[]
  timezone: string
  open: (item: WorkItem) => void
  sources: ReadonlySet<string>
  openSource: (callId: string) => void
}

type Owner = WorkItem['owner'] | 'results'
function group(item: WorkItem): Owner {
  return item.owner === 'closed' && (item.kind === 'review' || item.kind === 'conflict' ||
    item.kind === 'accepted' || item.kind === 'done' && !!item.callId) ? 'results' : item.owner
}
function initialOwner(items: WorkItem[]): Owner {
  const owners = new Set(items.map(group))
  return categories.find(([id]) => owners.has(id))?.[0] ?? 'manager'
}
const categories = [
  ['manager', 'Менеджер', 'Сейчас нет задач, требующих вашего участия.'],
  ['results', 'Итоги ИИ', 'Завершённых разборов пока нет.'],
  ['system', 'В работе', 'Нет задач в автоматической обработке.'],
  ['pending', 'Ожидают', 'Нет задач в ожидании.'],
  ['closed', 'Закрыто', 'Закрытых задач пока нет.']
] as const
const pageSize = 15
type View = { owner: Owner, query: string, limit: number }
const views = new Map<string, View>()
const urgent = (item: WorkItem) => item.owner === 'manager' && item.priority <= 1

export function WorkQueue({ campaignId, items, contacts, timezone, open, sources, openSource }: Props) {
  const [view, setView] = useState<View>(() => views.get(campaignId) ?? { owner: initialOwner(items), query: '', limit: pageSize })
  const { owner, limit, query } = view
  function change(update: Partial<View>) {
    const next = { ...view, limit: pageSize, ...update }
    views.set(campaignId, next)
    setView(next)
  }
  const term = normalize(query)
  const digits = /^[+()\s\d-]+$/u.test(query) && phoneDigits(query)

  // Keep the plan's priority order. Drop stale tasks as soon as their
  // contact disappears, including the shortcut to the first open task.
  const { groups, managerTotal, urgentTotal } = useMemo(() => {
    const people = new Map(contacts.filter(c => c.campaignId === campaignId).map(c => [c.id, c]))
    const current = items.flatMap(item => {
      const contact = people.get(item.contactId)
      return contact ? [{ item, contact }] : []
    })
    const matches = !term ? current : current.filter(({ item, contact }) =>
      normalize([contact.company, contact.phone, item.reason].join(' ')).includes(term) ||
      digits && phoneDigits(contact.phone).includes(digits))
    return {
      groups: Map.groupBy(matches, row => group(row.item)),
      managerTotal: current.filter(row => row.item.owner === 'manager').length,
      urgentTotal: current.filter(row => urgent(row.item)).length
    }
  }, [campaignId, items, contacts, term, digits])
  const manager = groups.get('manager') ?? []
  const first = manager[0]?.item
  const urgentCount = manager.filter(row => urgent(row.item)).length
  const hidden = managerTotal - (owner === 'manager' ? manager.length : 0)
  const hiddenUrgent = urgentTotal - (owner === 'manager' ? urgentCount : 0)
  const selected = groups.get(owner) ?? []
  const visible = selected.slice(0, limit)
  const remaining = selected.length - visible.length
  const showZone = visible.some(({ item }) => item.dueAt && Number.isFinite(Date.parse(item.dueAt)))
  const stamp = useMemo(() => new Intl.DateTimeFormat('ru-RU', {
    timeZone: timezone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
  }), [timezone])

  return <section className="work-queue" aria-label="Задачи менеджера">
    <div className="wq-head">
      <label className="wq-search"><Search size={17}/>
        <input type="search" placeholder="Контакт, номер или задача" aria-label="Поиск в задачах"
          value={query} onChange={e => change({ query: e.target.value })}/>
      </label>
      {owner === 'manager' && first && <button type="button" className="wq-first" onClick={() => open(first)}
        title={'Открыть первую задачу менеджера · ' + first.reason}>
        {urgentCount > 0 && <span className="wq-urgent">Срочно · {urgentCount}</span>}
        Открыть первую <ArrowUpRight size={14}/>
      </button>}
    </div>
    <div>
        <div className="wq-groups" role="group" aria-label="Группы задач">
          {categories.map(([key, label]) => <button type="button" key={key} aria-pressed={owner === key}
            onClick={() => change({ owner: key })}>
            {label}<b>{groups.get(key)?.length ?? 0}</b>
          </button>)}
        </div>
        {hidden > 0 && (hiddenUrgent > 0 || term) && <button type="button" className="wq-hidden"
          onClick={() => change({ owner: 'manager', query: '' })}>
          {hiddenUrgent ? <span className="wq-urgent">Срочно · {hiddenUrgent}</span> :
            <span>Вне поиска · {hidden}</span>}
          Все задачи менеджера <ArrowUpRight size={14}/>
        </button>}
        {!visible.length && <p className="wq-empty" role="status">{query ? <>В этой группе совпадений нет. <button onClick={() => change({query: ''})}>Очистить поиск</button></> : categories.find(([key]) => key === owner)?.[2]}</p>}
        {!!visible.length && <ol className="wq-list">
          {visible.map(({ item, contact }) => {
            const at = item.dueAt ? Date.parse(item.dueAt) : NaN
            const source = (item.owner === 'manager' && item.kind !== 'error' || owner === 'results') &&
              item.callId && sources.has(item.callId) ? item.callId : undefined
            return <li key={item.id} data-kind={item.kind}>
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
          {remaining > 0 && <button type="button" onClick={() => change({ limit: limit + pageSize })}>
            Показать ещё {Math.min(remaining, pageSize)} <ChevronDown size={14}/>
          </button>}
          {showZone && <small>Время кампании · {timezone}</small>}
        </div>}
    </div>
  </section>
}
