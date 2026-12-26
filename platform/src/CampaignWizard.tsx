import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, Check, Copy, FilePlus2, Sprout, Wheat } from 'lucide-react'
import { normalize as searchKey } from './filter-utils.ts'
import { api, Dialog, err, Spin } from './ui.tsx'
import type { Campaign } from '../shared.ts'
import type { creationInput, templateCatalog } from '../server/campaign-creation.ts'
import './campaign-wizard.css'

type Preset = ReturnType<typeof templateCatalog>[number]
export type Creation = ReturnType<typeof creationInput.parse>
type Props = {
  campaigns: Campaign[], source?: string, busy: boolean, info: ReactNode
  create: (input: Creation) => Promise<void>, close: () => void
}

const normalize = (s: string) => (s ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru')
function copyName(name: string, taken: Set<string>) {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? ' · копия' : ' · копия ' + n
    const prefix = name.slice(0, 100 - suffix.length).replace(/[\uD800-\uDBFF]$/u, '').trimEnd()
    const candidate = prefix + suffix
    if (!taken.has(normalize(candidate))) return candidate
  }
}

export function CampaignWizard({ campaigns, source, busy, info, create, close }: Props) {
  const submitting = useRef(false)
  const baseline = useRef({ manager: '', goal: '' })
  const [templates, setTemplates] = useState<Preset[]>([])
  const [error, setError] = useState('')
  const [retry, reload] = useState(0)
  const [choice, choose] = useState<Creation['template'] | undefined>(source ? 'copy' : undefined)
  const [query, setQuery] = useState('')
  const start = useRef<HTMLDivElement>(null)
  const [basis, setBasis] = useState(source ?? campaigns[0]?.id)
  const [draft, setDraft] = useState(false)
  const [input, setInput] = useState<Creation>()
  const [previous, keep] = useState<Creation>()
  const [summary, setSummary] = useState('')
  const [counts, setCounts] = useState({ tools: 0, docs: 0 })
  const [name, rename] = useState('')
  const [customName, setCustomName] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    setError('')
    api<Preset[]>('campaign-templates', undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]))
      .then(list => {
        if (!Array.isArray(list) || !list.length) throw new Error('Список шаблонов недоступен.')
        setTemplates(list)
      }).catch(e => { if (!controller.signal.aborted) setError(err(e)) })
    return () => controller.abort()
  }, [retry])

  const selected = choice ?? templates[0]?.template
  const matches = campaigns.filter(c => !query.trim() ||
    [c.config.name, c.draft.name].some(title => searchKey(title).includes(searchKey(query))))
  const from = campaigns.find(c => c.id === basis)
  const matched = matches.some(c => c.id === basis)
  const usePublished = !!from?.version && (!draft || !from.dirty)
  const config = usePublished ? from?.config : from?.draft
  const taken = new Set(campaigns.flatMap(c => c.version ? [normalize(c.config.name), normalize(c.draft.name)] : [normalize(c.draft.name)]))
  const stale = input?.template === 'copy' && (!from || (input.sourceVersion
    ? input.sourceVersion !== from.version : input.sourceUpdated !== from.updated))
  async function submit() {
    if (!input || stale || invalid || !name.trim() || busy || submitting.current) return
    submitting.current = true
    try { await create({ ...input, name: name.trim() }) }
    finally { submitting.current = false }
  }
  const invalid = !!name.trim() && taken.has(normalize(name))
  const format = (f: number, s: number, r: number) => ['Полей ' + f, 'Этапов ' + s, 'Правил ' + r].join(' · ')
  function next() {
    if (previous && previous.template === selected &&
      (selected !== 'copy' || previous.copyFrom === basis &&
        (usePublished ? previous.sourceVersion === from?.version :
          !previous.sourceVersion && previous.sourceUpdated === from?.updated))) {
      setInput(previous)
      return
    }
    if (selected === 'copy' && from && config) {
      // Preserve local edits when refreshing a stale source. An opt-in for
      // documents or actions only applies to the reviewed snapshot.
      const last = input ?? previous
      const same = last?.copyFrom === from.id
      const manager = same && last.manager !== baseline.current.manager ? last.manager : config.manager
      const goal = same && last.goal !== baseline.current.goal ? last.goal : config.goal
      baseline.current = { manager: config.manager, goal: config.goal }
      setInput({ name, template: selected, manager, goal, copyFrom: from.id,
        sourceVersion: usePublished ? from.version : undefined, sourceUpdated: from.updated,
        includeKnowledge: false, includeTools: false })
      const sourceName = config.name?.trim() || 'Без названия'
      setSummary((usePublished ? 'Версия ' + from.version : 'Черновик') + ' · ' + sourceName)
      setCounts({ tools: config.tools.length, docs: config.knowledge.length })
      if (!customName) rename(copyName(sourceName, taken))
    } else {
      const preset = templates.find(t => t.template === selected)
      if (!preset) return
      baseline.current = { manager: preset.manager, goal: preset.goal }
      setInput({ name, template: preset.template, manager: preset.manager, goal: preset.goal })
      if (!customName) rename('')
      setSummary(preset.name)
    }
  }
  const back = () => {
    keep(input)
    setInput(undefined)
    requestAnimationFrame(() => start.current?.querySelector<HTMLButtonElement>('button[aria-pressed=true]')?.focus())
  }
  const closeDraft = () => {
    const current = input ?? previous
    const touched = customName || current && (current.manager !== baseline.current.manager ||
      current.goal !== baseline.current.goal || current.includeKnowledge || current.includeTools)
    if (!touched || confirm('Закрыть окно и потерять введённые данные?')) close()
  }
  return <Dialog title="Новая кампания" onClose={closeDraft} locked={busy}>
    <div className="campaign-wizard">
      <div className="wizard-steps"><b aria-current={!input ? 'step' : undefined}>1. Основа</b><i/>
        <b aria-current={input ? 'step' : undefined}>2. Параметры</b></div>
      {!input ? <>
        <div ref={start} className="wizard-bases" role="group" aria-label="Основа кампании">
          {!error && !templates.length && <div role="status"><Spin/> Загружаем шаблоны</div>}
          {error && <div role="alert">{error} <button className="btn small" onClick={() => reload(retry + 1)}>Повторить</button></div>}
          {templates.map(t => {
            const Icon = t.template === 'empty' ? FilePlus2 : t.template === 'agro' ? Sprout : Wheat
            return <button key={t.template} aria-pressed={selected === t.template} onClick={() => choose(t.template)}>
              <Icon/><span>{t.name}
                {t.template !== 'empty' && t.goal && <small className="wizard-goal">{t.goal}</small>}
                <small>{t.template === 'empty' ? 'Свой сценарий, поля и этапы CRM' : format(t.fields,t.stages,t.rules)}</small>
              </span>
              {selected === t.template && <Check/>}</button>
          })}
          {campaigns.length > 0 && <button aria-pressed={selected === 'copy'} onClick={() => choose('copy')}>
            <Copy/><span>Из другой кампании<small>Опубликованная версия или сохранённый черновик</small></span>
            {selected === 'copy' && <Check/>}</button>}
        </div>
        {selected === 'copy' && <>
          {(campaigns.length > 8 || !!query) && <label className="field"><span>Поиск по названию</span>
            <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Найти кампанию"/>
          </label>}
          <label className="field"><span>Кампания-источник</span>
            <select disabled={!matches.length} value={matched ? basis : ''} onChange={e => { setBasis(e.target.value); setDraft(false) }}>
              {!matched && <option value="" disabled>{matches.length ? 'Выберите кампанию' : 'Ничего не найдено'}</option>}
              {matches.map(c => <option key={c.id} value={c.id}>{(c.version ? c.config.name : c.draft.name)?.trim() || 'Без названия · ' + c.id.slice(0, 8)}</option>)}
            </select></label>
          {matched && !!from?.version && from.dirty && <label className="field"><span>Настройки для копии</span>
            <select value={draft ? 'draft' : 'published'} onChange={e => setDraft(e.target.value === 'draft')}>
              <option value="published">Версия {from.version} · опубликована</option>
              <option value="draft">Сохранённый черновик</option></select></label>}
          {matched && config && <small>{format(config.fields.length, config.stages.length, config.rules.length)}</small>}
        </>}
        <div className="wizard-actions"><span>Новый черновик без контактов и звонков.</span>
          <button className="btn primary" disabled={!selected || selected === 'copy' && !matched} onClick={next}>Дальше <ArrowRight/></button></div>
      </> : <form onSubmit={e => { e.preventDefault(); void submit() }}>
        <p className="wizard-basis-label">{summary}</p>
        {stale && <div className="wizard-stale" role="alert">
          <p>{from ? 'Источник изменился. Обновите основу. Введённые вами роль и цель сохранятся. Справочники и инструменты нужно выбрать заново.' :
            'Источник больше недоступен. Вернитесь к выбору кампании.'}</p>
          {from && <button type="button" disabled={busy} className="btn small" onClick={next}>Обновить основу</button>}
        </div>}
        <label className="field"><span>Название кампании</span>
          <input autoFocus required value={name} disabled={busy} onChange={e => { rename(e.target.value); setCustomName(!!e.target.value.trim()) }}
            maxLength={100} placeholder="Как отличить эту кампанию от других?" aria-invalid={invalid || name.length > 0 && !name.trim()}/>
          {invalid && <small role="alert">Кампания с таким названием уже есть.</small>}
          {!!name && !name.trim() && <small role="alert">Название не может состоять из пробелов.</small>}</label>
        <label className="field"><span>Роль менеджера</span><input maxLength={150} disabled={busy}
          placeholder="Кто звонит от имени компании?" value={input.manager} onChange={e => setInput({ ...input, manager: e.target.value })} /></label>
        <label className="field"><span>Цель звонка</span><textarea rows={3} maxLength={2000} disabled={busy}
          value={input.goal} onChange={e => setInput({ ...input, goal: e.target.value })} placeholder="Что важно узнать у собеседника?" /></label>
        {input.template === 'copy' && !stale && <>
          {counts.docs > 0 && <label className="check"><input type="checkbox" checked={input.includeKnowledge} disabled={busy}
            onChange={e => setInput({ ...input, includeKnowledge: e.target.checked })}/>Копировать базу знаний ({counts.docs})</label>}
          {counts.tools > 0 && <label className="check"><input type="checkbox" checked={input.includeTools} disabled={busy}
            onChange={e => setInput({ ...input, includeTools: e.target.checked })}/>Скопировать инструменты выключенными, без привязки секретов ({counts.tools})</label>}
        </>}
        <p className="muted">{!input.manager?.trim() || !input.goal?.trim() ? 'Роль и цель можно заполнить в редакторе до публикации.' : 'После создания откроется редактор. Обзвон запускается отдельно.'}</p>
        {info}
        <div className="wizard-actions"><button className="btn" disabled={busy} type="button" onClick={back}><ArrowLeft/>Назад</button>
          <button className="btn primary" type="submit" disabled={busy || stale || invalid || !name.trim()}>{busy && <Spin/>}Создать черновик</button></div>
      </form>}
    </div>
  </Dialog>
}
