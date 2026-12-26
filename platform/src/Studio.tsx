import { AlertCircle, ChevronLeft, ChevronRight, History, ListChecks } from 'lucide-react'
import type { Campaign, Config } from '../shared.ts'
import { Changes } from './CampaignReview.tsx'
import { sections, type Area, type publicationIssues } from './campaign-review.ts'
import { Dialog } from './ui.tsx'
import './studio.css'

type Issues = ReturnType<typeof publicationIssues>

export function StudioHeader({ name, version, dirty, back, overview, versions, attention }: {
  name: string, version: number, dirty: boolean, back: () => void, overview: () => void,
  versions: () => void, attention: boolean
}) {
  return <header className="studio-head">
    <button className="studio-back" type="button" title="К кампании" onClick={back} aria-label="К кампании">
      <ChevronLeft size={19} /><span>{name || 'К кампании'}</span><span>К кампании</span>
    </button>
    <div className="studio-actions">
      <button type="button" aria-label="История версий" title="История версий" onClick={versions}>
        <History size={17}/><span>История версий</span>
      </button>
      <button type="button" className="studio-summary" onClick={overview} aria-haspopup="dialog">
        {attention ? <AlertCircle color="#a74a19" size={17}/> : <ListChecks size={17}/>}Сводка
      </button>
    </div>
    <div className="studio-title"><h1>Студия</h1>
      <span>{dirty || !version ? 'Черновик' : 'Версия ' + version}</span>
    </div>
  </header>
}

export function StudioOverview({ campaign, draft, issues, missingVoice, dirty, jump, close }: {
  campaign: Campaign, draft: Config, issues: Issues, missingVoice: boolean,
  dirty: boolean, jump: (area: Area) => void, close: () => void
}) {
  const { name, instructions, fields, stages, rules, tools, knowledge, phone } = draft
  const errors = new Map(issues.map(i => [i.area, i.message]))
  if (missingVoice && !errors.has('phone')) errors.set('phone', 'Выберите голос для публикации.')
  const contact = fields.filter(f => f.scope === 'contact').length
  const summary: Record<Area, string> = {
    script: 'Знаков в сценарии — ' + instructions.length.toLocaleString('ru-RU'),
    fields: 'Контакт — ' + contact + ' · Позиции — ' + (fields.length - contact),
    rules: 'Этапов — ' + stages.length + ' · Правил — ' + rules.length,
    knowledge: knowledge.length ? 'Источников — ' + knowledge.length : 'Без дополнительных материалов',
    tools: tools.length ? 'Включено — ' + tools.filter(t => t.enabled).length + ' из ' + tools.length : 'Без внешних действий',
    phone: phone.start + '–' + phone.end + ' · ' + phone.timezone
  }
  const { version } = campaign
  return <Dialog title="Сводка кампании" onClose={close}>
    <div className="studio-status">
      <b>{name.trim() || 'Без названия'}</b>
      <p>{version ? 'Действует версия ' + version + (dirty ? '. Изменения пока в черновике.' : '.') : 'Кампания ещё не опубликована.'}</p>
    </div>
    <div className="studio-map">
      {(Object.keys(summary) as Area[]).map(area => <button type="button" key={area} onClick={() => jump(area)}
        data-incomplete={errors.has(area)}>
        <span>{sections[area]}<small>{errors.get(area) ?? summary[area]}</small></span>
        {errors.has(area) ? <AlertCircle size={17}/> : <ChevronRight size={17}/>}
      </button>)}
    </div>
    {version > 0 && dirty && <details className="studio-diff">
      <summary>Изменения относительно версии {version}</summary>
      <Changes before={campaign.config} after={draft}/>
    </details>}
    <button type="button" className="btn" onClick={close}>Закрыть сводку</button>
  </Dialog>
}
