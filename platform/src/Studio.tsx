import { useLayoutEffect, useMemo } from 'react'
import {
  AlertCircle, ArrowRight, AudioLines, BookOpen, CheckCircle2, ChevronLeft, ChevronRight, Clock3,
  GitBranch, History, ListChecks, MessageSquareText, Plus, Rows3, UserRound, UsersRound, Workflow
} from 'lucide-react'
import { voiceName, type Campaign, type Config, type Contact } from '../shared.ts'
import { phoneDigits } from './filter-utils.ts'
import { Changes } from './CampaignReview.tsx'
import { changes, sections, type Area, type publicationIssues } from './campaign-review.ts'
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

type OverviewProps = {
  campaign: Campaign & { testArchive?: boolean }
  draft: Config
  issues: Issues
  missingVoice: boolean
  dirty: boolean
  contacts: Contact[]
  onContacts: () => void
  onVersions: () => void
  onReview: () => void
  jump: (area: Area) => void
  close: () => void
}

const areaIcons = {
  script: MessageSquareText, fields: Rows3, rules: GitBranch, knowledge: BookOpen, tools: Workflow, phone: Clock3
}

const plurals = new Intl.PluralRules('ru')
function quantity(value: number, one: string, few: string, many: string) {
  const form = plurals.select(value)
  return value.toLocaleString('ru-RU') + ' ' + (form === 'one' ? one : form === 'few' ? few : many)
}

// Count alternate numbers once, even when another contact uses one as its main line.
function countContacts(contacts: Contact[], campaignId: string) {
  const numbers = new Set<string>()
  const sip = new Set<string>()
  let total = 0
  for (const contact of contacts) {
    if (contact.campaignId !== campaignId) continue
    total++
    for (const phone of [contact.phone, ...(contact.alternatePhones ?? [])]) {
      const value = phone.trim()
      if (/^sips?:/i.test(value)) sip.add(value)
      else if (/^[+\d\s().-]+$/.test(value) && /\d/.test(value)) numbers.add(phoneDigits(value))
    }
  }
  return { total, numbers: numbers.size, sip: sip.size }
}

// Decorative voice motif, independent of call recordings or campaign metrics.
const voiceRibbon = <svg className="overview-ribbon" viewBox="0 0 260 150" fill="none" aria-hidden="true">
  {Array.from({ length: 23 }, (_, i) => <path key={i} stroke="currentColor" strokeWidth="1.35"
    d={`M-6 ${101 + i} C44 ${146 - i * 3} 78 ${-61 + i * 10} 137 ${65 + i * 2} S216 ${23 - i * 2} 275 ${71 + i * 3}`} />)}
</svg>

function CampaignBrief({ campaign, draft, dirty, onVersions }: Pick<OverviewProps, 'campaign' | 'draft' | 'dirty' | 'onVersions'>) {
  const { version, testArchive } = campaign
  const goal = draft.goal.trim()
  const longGoal = goal.length > 220 || goal.split('\n').length > 4
  const status = testArchive ? 'Тестовый архив' : dirty || !version ? 'Черновик' : 'Опубликовано'
  return <section className="studio-brief">
    {voiceRibbon}
    <div className="brief-version">
      <span data-published={!testArchive && !dirty && !!version}>{status}</span>
      {version > 0 && !testArchive && <button type="button" onClick={onVersions} aria-haspopup="dialog"
        aria-label={'История версий. Действует версия ' + version}>
        <History size={14}/>{dirty ? 'Действует версия ' : 'Версия '}{version}<ChevronRight size={13}/>
      </button>}
      {version > 0 && testArchive && <small>Версия {version}</small>}
    </div>
    <h3>{draft.name.trim() || 'Без названия'}</h3>
    {longGoal ? <details className="brief-goal">
      <summary><span>{goal}</span><b>Цель звонка <ChevronRight size={14}/></b></summary>
      <p>{goal}</p>
    </details> : goal && <p>{goal}</p>}
    <div className="brief-agent">
      {draft.manager.trim() && <span><UserRound size={15}/>{draft.manager.trim()}</span>}
      <span><AudioLines size={16}/>{voiceName(draft.phone.voice)}</span>
    </div>
  </section>
}

function OverviewContacts({ campaign, contacts, onContacts, secondary }: Pick<OverviewProps,
    'campaign' | 'contacts' | 'onContacts'> & { secondary: boolean }) {
  const { total, numbers, sip } = useMemo(() => countContacts(contacts, campaign.id), [contacts, campaign.id])
  const label = total ? quantity(total, 'контакт', 'контакта', 'контактов') : 'База контактов'
  const details = total
    ? [quantity(numbers, 'номер', 'номера', 'номеров'), sip > 0 && ('SIP · ' + sip)].filter(Boolean).join(' · ')
    : 'Пока нет номеров'
  return <section className="studio-audience">
    <UsersRound size={21}/>
    <div><strong>{label}</strong><small>{details}</small></div>
    {!campaign.testArchive && <button type="button" className={'btn small' + (total || secondary ? '' : ' primary')} onClick={onContacts}>
      {total ? <>К контактам<ArrowRight size={15}/></> : <><Plus size={15}/>Добавить контакты</>}
    </button>}
  </section>
}

function SettingsMap({ draft, issues, missingVoice, jump, campaign, dirty, onReview }: Pick<OverviewProps,
    'draft' | 'issues' | 'missingVoice' | 'jump' | 'campaign' | 'dirty' | 'onReview'>) {
  const { instructions, fields, stages, rules, tools, knowledge, phone } = draft
  const errors = new Map(issues.map(i => [i.area, i.message]))
  if (missingVoice) errors.set('phone', [errors.get('phone'), 'Выберите голос для публикации.'].filter(Boolean).join(' '))
  const contact = fields.filter(f => f.scope === 'contact').length
  const summary: Record<Area, string> = {
    script: quantity(instructions.length, 'знак', 'знака', 'знаков'),
    fields: contact + ' в контакте · ' + (fields.length - contact) + ' в позиции',
    rules: quantity(stages.length, 'этап', 'этапа', 'этапов') + ' · ' + quantity(rules.length, 'правило', 'правила', 'правил'),
    knowledge: knowledge.length ? quantity(knowledge.length, 'источник', 'источника', 'источников') : 'Без источников',
    tools: tools.length ? 'Включено ' + tools.filter(t => t.enabled).length + ' из ' + tools.length : 'Без внешних действий',
    phone: [phone.start && phone.end && phone.start + '–' + phone.end, phone.timezone].filter(Boolean).join(' · ')
  }
  const archive = campaign.testArchive
  const areas = Object.keys(summary) as Area[]
  const firstIssue = !archive && areas.find(area => errors.has(area))
  return <section className="studio-settings">
    <div className="studio-check">
      <h3>Настройки</h3>
      {firstIssue ? <button type="button" data-warning onClick={() => jump(firstIssue)}
        aria-label={'Исправить настройки. Разделов с замечаниями — ' + errors.size + '. Перейти в раздел «' + sections[firstIssue] + '»'}>
        <AlertCircle size={15}/>Исправить · {errors.size}<ArrowRight size={15}/>
      </button> : !archive && (dirty || !campaign.version
        ? <button type="button" className="btn small primary" aria-haspopup="dialog" onClick={onReview}>
          К публикации<ArrowRight size={15}/></button>
        : <span><CheckCircle2 size={15}/>Нет замечаний</span>)}
    </div>
    <div className="studio-map">
      {areas.map(area => {
        const Icon = areaIcons[area]
        const error = !archive && errors.get(area)
        const content = <>
          <Icon size={19}/>
          <span>{sections[area]}<small>{summary[area]}</small>
            {error && <em>{error}</em>}
          </span>
        </>
        return archive ? <div key={area}>{content}</div> :
          <button type="button" key={area} onClick={() => jump(area)} data-incomplete={!!error}>
            {content}<ChevronRight size={16}/>
          </button>
      })}
    </div>
  </section>
}

export function StudioOverview(props: OverviewProps) {
  const { campaign, draft, dirty, close } = props
  const reviewFirst = !campaign.testArchive && (dirty || !campaign.version || props.issues.length > 0 || props.missingVoice)
  const audience = <OverviewContacts {...props} secondary={reviewFirst}/>
  const differences = campaign.version > 0 && dirty ? changes(campaign.config, draft).length : 0
  // React unmounts the dialog before its native close event can restore focus.
  useLayoutEffect(() => {
    const trigger = document.activeElement
    const route = location.hash
    return () => {
      requestAnimationFrame(() => {
        if (trigger instanceof HTMLElement && trigger.isConnected && document.activeElement === document.body && location.hash === route)
          trigger.focus({ preventScroll: true })
      })
    }
  }, [])
  return <Dialog title="Сводка кампании" onClose={close} wide>
    <div className="studio-overview">
      <CampaignBrief {...props} />
      {campaign.version > 0 && dirty && <details className="studio-diff">
        <summary><GitBranch size={16}/><span>Изменения к версии {campaign.version}</span>
          <b>{differences}</b><ChevronRight size={16}/></summary>
        <Changes before={campaign.config} after={draft}/>
      </details>}
      {!reviewFirst && audience}
      <SettingsMap {...props}/>
      {reviewFirst && audience}
    </div>
  </Dialog>
}
