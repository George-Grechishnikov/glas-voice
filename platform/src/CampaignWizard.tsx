import { useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, Check, Copy, FilePlus2, Sprout, Wheat } from 'lucide-react'
import { api, Dialog, err, Spin } from './ui.tsx'
import type { Campaign } from '../shared.ts'
import type { creationInput, templateCatalog } from '../server/campaign-creation.ts'
import './campaign-wizard.css'

type Preset = ReturnType<typeof templateCatalog>[number]
export type Creation = ReturnType<typeof creationInput.parse>
type Props = {
  campaigns: Campaign[], source?: string, busy: boolean, info: ReactNode
  create: (input: Creation) => void, close: () => void
}

const normalize = (s: string) => s.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru')
function copyName(name: string, taken: Set<string>) {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? ' · копия' : ' · копия ' + n
    const candidate = name.slice(0, 100 - suffix.length).trimEnd() + suffix
    if (!taken.has(normalize(candidate))) return candidate
  }
}

export function CampaignWizard({ campaigns, source, busy, info, create, close }: Props) {
  const [templates, setTemplates] = useState<Preset[]>([])
  const [error, setError] = useState('')
  const [retry, reload] = useState(0)
  const [choice, choose] = useState<Creation['template'] | undefined>(source ? 'copy' : undefined)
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
      .then(setTemplates).catch(e => { if (!controller.signal.aborted) setError(err(e)) })
    return () => controller.abort()
  }, [retry])

  const selected = choice ?? templates[0]?.template
  const from = campaigns.find(c => c.id === basis)
  const usePublished = !!from?.version && !draft
  const config = usePublished ? from?.config : from?.draft
  const taken = new Set(campaigns.flatMap(c => [normalize(c.config.name), normalize(c.draft.name)]))
  const invalid = !!name.trim() && taken.has(normalize(name))
  const format = (f: number, s: number, r: number) => ['Полей ' + f, 'Этапов ' + s, 'Правил ' + r].join(' · ')
  function next() {
    if (previous && previous.template === selected &&
      (selected !== 'copy' || previous.copyFrom === basis && previous.sourceUpdated === from?.updated &&
        previous.sourceVersion === (usePublished ? from?.version : undefined))) {
      setInput(previous)
      return
    }
    if (selected === 'copy' && from && config) {
      setInput({ name, template: selected, manager: config.manager, goal: config.goal, copyFrom: from.id,
        sourceVersion: usePublished ? from.version : undefined, sourceUpdated: from.updated,
        includeKnowledge: false, includeTools: false })
      setSummary((usePublished ? 'Версия ' + from.version : 'Черновик') + ' · ' + config.name)
      setCounts({ tools: config.tools.length, docs: config.knowledge.length })
      if (!customName) rename(copyName(config.name, taken))
    } else {
      const preset = templates.find(t => t.template === selected)
      if (!preset) return
      setInput({ name, template: preset.template, manager: preset.manager, goal: preset.goal })
      if (!customName) rename('')
      setSummary(preset.name)
    }
  }
  const back = () => { keep(input); setInput(undefined) }
  const closeDraft = () => {
    if ((!name.trim() && !input && !previous) || confirm('Закрыть окно? Кампания ещё не создана.')) close()
  }
  return <Dialog title="Новая кампания" onClose={closeDraft} locked={busy}>
    <div className="campaign-wizard">
      <div className="wizard-steps"><b aria-current={!input ? 'step' : undefined}>1. Основа</b><i/>
        <b aria-current={input ? 'step' : undefined}>2. Параметры</b></div>
      {!input ? <>
        <div className="wizard-bases" role="group" aria-label="Основа кампании">
          {!error && !templates.length && <div role="status"><Spin/> Загружаем шаблоны</div>}
          {error && <div role="alert">{error} <button className="btn small" onClick={() => reload(retry + 1)}>Повторить</button></div>}
          {templates.map(t => {
            const Icon = t.template === 'empty' ? FilePlus2 : t.template === 'agro' ? Sprout : Wheat
            return <button key={t.template} aria-pressed={selected === t.template} onClick={() => choose(t.template)}>
              <Icon/><span>{t.name}<small>{t.template === 'empty' ? 'Свой сценарий, поля и этапы CRM' : format(t.fields,t.stages,t.rules)}</small></span>
              {selected === t.template && <Check/>}</button>
          })}
          {campaigns.length > 0 && <button aria-pressed={selected === 'copy'} onClick={() => choose('copy')}>
            <Copy/><span>Из другой кампании<small>Опубликованная версия или сохранённый черновик</small></span>
            {selected === 'copy' && <Check/>}</button>}
        </div>
        {selected === 'copy' && from && config && <>
          <label className="field"><span>Кампания-источник</span>
            <select value={basis} onChange={e => { setBasis(e.target.value); setDraft(false) }}>
              {campaigns.map(c => <option key={c.id} value={c.id}>{c.version ? c.config.name : c.draft.name}</option>)}
            </select></label>
          {!!from.version && from.dirty && <label className="field"><span>Настройки для копии</span>
            <select value={draft ? 'draft' : 'published'} onChange={e => setDraft(e.target.value === 'draft')}>
              <option value="published">Версия {from.version} · опубликована</option>
              <option value="draft">Сохранённый черновик</option></select></label>}
          <small>{format(config.fields.length, config.stages.length, config.rules.length)}</small>
        </>}
        <div className="wizard-actions"><span>Контакты и история будут пустыми.</span>
          <button className="btn primary" disabled={!selected || selected === 'copy' && !from} onClick={next}>Дальше <ArrowRight/></button></div>
      </> : <form onSubmit={e => { e.preventDefault(); if (!invalid && name.trim() && !busy) create({ ...input, name: name.trim() }) }}>
        <p className="wizard-basis-label">{summary}</p>
        <label className="field"><span>Название кампании</span>
          <input autoFocus required value={name} disabled={busy} onChange={e => { rename(e.target.value); setCustomName(!!e.target.value.trim()) }}
            maxLength={100} placeholder="Как отличить эту кампанию от других?" aria-invalid={invalid}/>
          {invalid && <small role="alert">Кампания с таким названием уже есть.</small>}</label>
        <label className="field"><span>Роль менеджера</span><input maxLength={150} disabled={busy}
          value={input.manager} onChange={e => setInput({ ...input, manager: e.target.value })} /></label>
        <label className="field"><span>Цель звонка</span><textarea rows={3} maxLength={2000} disabled={busy}
          value={input.goal} onChange={e => setInput({ ...input, goal: e.target.value })} placeholder="Что важно узнать у собеседника?" /></label>
        {input.template === 'copy' && <>
          {counts.docs > 0 && <label className="check"><input type="checkbox" checked={input.includeKnowledge} disabled={busy}
            onChange={e => setInput({ ...input, includeKnowledge: e.target.checked })}/>Копировать базу знаний ({counts.docs})</label>}
          {counts.tools > 0 && <label className="check"><input type="checkbox" checked={input.includeTools} disabled={busy}
            onChange={e => setInput({ ...input, includeTools: e.target.checked })}/>Скопировать инструменты выключенными ({counts.tools})</label>}
        </>}
        <p className="muted">Откроется черновик сценария. Вы сможете изменить настройки до публикации.</p>
        {info}
        <div className="wizard-actions"><button className="btn" disabled={busy} type="button" onClick={back}><ArrowLeft/>Назад</button>
          <button className="btn primary" type="submit" disabled={busy || invalid || !name.trim()}>{busy && <Spin/>}Создать черновик</button></div>
      </form>}
    </div>
  </Dialog>
}
