import { useState, type ReactNode } from 'react'
import { ArrowDownToLine, CheckCheck, ChevronRight, CircleHelp, Columns3, FileJson, FileSpreadsheet, ListChecks, PhoneOff, Table2 } from 'lucide-react'
import { useTabMarker } from './useTabMarker.ts'
import { Dialog } from './ui.tsx'

export type CrmView = 'board' | 'tasks' | 'table' | 'review' | 'refusals'
export type ExportFormat = 'csv' | 'json' | 'columns'

const pages = [
  ['board', 'Канбан', 'Доска', Columns3],
  ['table', 'Позиции', 'Позиции', Table2],
  ['review', 'Разборы', 'Разборы', ListChecks],
  ['tasks', 'Задачи', 'Задачи', CheckCheck],
  ['refusals', 'Отказы', 'Отказы', PhoneOff]
] as const

type Props = {
  children?: ReactNode
  current: CrmView, exportCount: number, counts: Record<CrmView, number>, tasksAvailable: boolean,
  open: (view: CrmView) => void, help: () => void,
  download: (format: ExportFormat) => void, allowExport: boolean
}

export function CrmHeader({ current, exportCount, counts, tasksAvailable, open, help, download, allowExport, children }: Props) {
  const marker = useTabMarker(current)
  const [exporting, setExporting] = useState(false)
  const tabs = pages.filter(([id]) => id !== 'tasks' || tasksAvailable || current === id)
  const title = tabs.find(([id]) => current === id)![1]
  const formats = [
    ['columns', 'Таблица CSV', 'Только выбранные столбцы и сохранённые значения', Table2],
    ['csv', 'Полный CSV', 'Все поля, цитаты и ссылки на исходные данные', FileSpreadsheet],
    ['json', 'JSON', 'Карточки с позициями и источниками для интеграции', FileJson]
  ] as const
  return <header className="crm-head">
    <div className="crm-heading">
      <h1>CRM</h1>
      <button className="crm-help" type="button" aria-label="Как работать в CRM" title="Как работать в CRM" onClick={help}><CircleHelp size={17}/></button>
      {children}
      {allowExport && <button type="button" className="btn small crm-download" aria-label="Экспорт" title="Экспорт" aria-haspopup="dialog"
        disabled={!exportCount} onClick={() => setExporting(true)}><ArrowDownToLine size={16}/>Экспорт</button>}
    </div>
    <nav className="crm-nav" aria-label="Разделы CRM">
      {tabs.map(([id, label, short, Icon]) => <button key={id} type="button" aria-label={label + ' · ' + counts[id]}
        aria-current={current === id ? 'page' : undefined} onClick={() => open(id)}>
        <Icon size={17}/><span>{label}</span><span>{short}</span>
        <b data-attention={id === 'tasks' && counts[id] > 0}>{counts[id]}</b>
        {current === id && <i ref={marker} aria-hidden="true" className="tab-marker"/>}
      </button>)}
    </nav>
    {exporting && allowExport && <Dialog title="Экспорт данных" onClose={() => setExporting(false)}>
      <p className="muted">{title} · {current === 'table' ? 'Позиций' : 'Карточек'} в выборке — {exportCount}. Учитываются поиск и фильтры.</p>
      <div className="crm-formats">
        {formats.filter(([format]) => format !== 'columns' || current === 'table').map(([format, label, detail, Icon]) =>
          <button type="button" key={format} disabled={!exportCount} onClick={() => { download(format); setExporting(false) }}>
            <Icon size={20}/><span><strong>{label}</strong><small>{detail}</small></span><ChevronRight size={17}/>
          </button>)}
      </div>
      <small className="muted">Файл может содержать имена, телефоны и сведения из разговоров.</small>
    </Dialog>}
  </header>
}
