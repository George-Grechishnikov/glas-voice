import { preference, setPreference } from './preferences.ts'
import React, { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { PhoneOff, PhoneOutgoing, Plus, ChevronDown, ArrowUpRight, CheckCircle2, ArrowRight, UploadCloud, AlertCircle, Radio, ChevronRight, ChevronLeft, X, Undo2, Save } from 'lucide-react'
import { Switcher, targets, type Jump } from './Switcher.tsx'
import { ThemeSwitch, ThemePreference } from './ThemeSwitch.tsx'
import { StudioHeader, StudioOverview } from './Studio.tsx'
import { WorkspaceGuide } from './WorkspaceGuide.tsx'
import { workspaceHash, campaignFromHash } from './workspace-link.ts'
import type { CampaignTarget } from './CampaignDirectory.tsx'
import { DraftMerge } from './DraftMerge.tsx'
import { equal, publicationIssues } from './campaign-review.ts'
import { Changes, PublicationChecks, VersionHistory } from './CampaignReview.tsx'
import { CampaignWizard, type Creation } from './CampaignWizard.tsx'
import { Overview } from './Overview.tsx'
import { CallLaunchDialog } from './CallLaunchDialog.tsx'
import { snapshotReader, latestCampaign, appliesTo, updateDraft } from './workspace-state.ts'
import { AnalysisProgress } from './AnalysisProgress.tsx'
import { crmNotice } from './analysis-status.ts'
import { dialState, blockedNumbers, journalAnswers } from './activity.ts'
import { LayoutGrid, Phone, ChartNoAxesColumn, FileClock, CircleHelp, Play } from 'lucide-react'
import type { State, Campaign, Config } from '../shared.ts'
import { isCampaignVoice, voiceName, voiceProblem, voiceNotice } from '../shared.ts'
import { api, Dialog, err, Spin, lineStatus, pretty, zoiperSetup } from './ui.tsx'
import { SchemaPreview } from './SchemaPreview.tsx'
import type { Section } from './Builder.tsx'
import { Builder, Funnel, Journal } from './screens.tsx'
import PhoneView from './Phone.tsx'
import './journal.css'
import './main.css'
import './workspace.css'
import './crm-space.css'
import './theme.css'
import './theme-studio.css'
import './theme-crm.css'
import './theme-calls.css'

const pages = [['campaigns', 'Кампании'], ['phone', 'Телефония'], ['results', 'CRM'], ['history', 'Журнал звонков']] as const
type Page = typeof pages[number][0]
const icons = { campaigns: LayoutGrid, phone: Phone, results: ChartNoAxesColumn, history: FileClock }
type Modal = 'resume' | 'new' | 'test' | 'help' | 'history' | 'publish' | 'pick' | 'discard' | 'merge' | 'menu' | 'config' | null
const pageOf = () => pages.find(a => location.hash.split('/')[0] === '#' + a[0])?.[0] ?? 'campaigns'
type Destination = Section | 'all' | 'overview' | 'import' | 'contacts' | 'answered' | 'tasks' | 'table' | 'review' | 'refusals'
const detailOf = () => location.hash.split('/')[1] || ''
// Bookmarks contain only a local call identifier and the playback position.
// Resolving the fragment must not start audio or change the saved campaign.
function contactLink(s: State) {
  const id = /^#(?:phone\/contacts|results\/(?:board|task))\/([a-z0-9-]+)$/i.exec(location.hash)?.[1]
  return id ? s.contacts.find(p => p.id === id) : undefined
}
function resultCampaign(s: State) {
  const id = campaignFromHash(location.hash)
  return id && s.campaigns.find(c => c.id === id)?.id || undefined
}
function journalLink(s: State) {
  const parsed = /^#history\/([a-z0-9-]+)(?:\/(\d{1,8}))?$/i.exec(location.hash)
  if (!parsed) return
  const call = s.calls.find(c => c.id === parsed[1])
  if (!call || !s.campaigns.some(c => c.id === call.campaignId)) return
  const ms = parsed[2] && call.recording && Number(parsed[2]) < call.durationMs ? Number(parsed[2]) : undefined
  return { campaignId: call.campaignId, id: call.id, ms }
}
const callHash = (id: string, ms?: number) => '#history/' + id + (ms == null ? '' : '/' + Math.round(ms))
const sectionOf = () => targets.slice(0, 5).find(([key]) => pageOf() === 'campaigns' && detailOf() === key)?.[0] as Section | undefined
const narrow = matchMedia('(max-width: 800px)')
const listen = (f: () => void) => { narrow.addEventListener('change', f); return () => narrow.removeEventListener('change', f) }
function App() {
  const [data, setData] = useState<State>()
  const [error, setError] = useState('')
  const [{ refresh, poll, cancel }] = useState(() => snapshotReader(
    signal => api<State>('state', undefined, AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
    response => { setData(response); setError('') },
    failure => setError(err(failure))
  ))
  const channel = React.useRef<BroadcastChannel | null>(null)
  useEffect(() => { poll(); return cancel }, [poll, cancel])
  useEffect(() => {
    // Send only a change notification. Campaigns and contacts stay out of the channel.
    try { channel.current = new BroadcastChannel('glas-queue') } catch { /* polling still works */ }
    const sync = () => { void refresh() }
    channel.current?.addEventListener('message', sync)
    window.addEventListener('focus', poll)
    return () => { channel.current?.close(); channel.current = null; window.removeEventListener('focus', poll) }
  }, [refresh, poll])
  const pollMs = data?.calls.some(c => c.analysisProgress) ? 1200 : data?.active ? 1800 : 14000
  useEffect(() => {
    const timer = setInterval(poll, pollMs)
    return () => clearInterval(timer)
  }, [pollMs, poll])
  if (!data) return <div className="loader"><img src="/mark.svg" alt="Глас" />{error || 'Открываем кампании…'}{error && <button className="btn" onClick={refresh}>Повторить</button>}</div>
  return <Workspace state={data} refresh={refresh} notify={() => channel.current?.postMessage('campaign')} offline={error} />
}
function Workspace({ state: s, refresh, notify, offline }: { state: State, refresh: () => Promise<void>, notify: () => void, offline: string }) {
  const mobile = React.useSyncExternalStore(listen, () => narrow.matches)
  const [panel, setPanel] = useState(sectionOf)
  const [detail, setDetail] = useState(detailOf)
  const editing = !!panel
  const [initialLink] = useState(() => journalLink(s))
  const [focusId, setFocusId] = useState(() => contactLink(s)?.id)
  // A mobile user can return to the list and open the same URL again.
  // A new request must focus the detail even when the hash hasn't changed.
  const [focusCall, setFocusCall] = useState(initialLink ? 1 : 0)
  const [paused, setPaused] = useState(() => preference('glas.paused') === 'true')
  function pauseMotion() { setPreference('glas.paused', String(!paused)); setPaused(!paused); close() }
  const [page, setPage] = useState<Page>(pageOf)
  const [compact, shrink] = useState(() => preference('glas.compact') === 'true')
  function toggle() {
    setPreference('glas.compact', String(!compact)); shrink(!compact)
  }
  const [cid, setCid] = useState(() => initialLink?.campaignId ?? contactLink(s)?.campaignId ?? resultCampaign(s) ?? s.campaigns.find(a => a.id === preference('glas.campaign'))?.id ?? s.campaigns[0].id)
  const [section, setSection] = useState<Section>(() => sectionOf() || 'script')
  const [modal, open] = useState<Modal>(null)
  const [selection, selectCall] = useState<{ id: string, ms?: number }>(initialLink ?? { id: '' })
  const [note, setNote] = useState('')
  const [issue, warn] = useState('')
  const [busy, working] = useState(false)
  const [versionList, setVersions] = useState<{ number: number, published: string }[]>([])
  const [copyId, setCopyId] = useState<string>()
  const [launchMode, setLaunchMode] = useState(false)
  const [approval, setApproval] = useState<Pick<Campaign, 'id' | 'version'>>()
  const [publishing, setPublishing] = useState<{ campaign: string, updated: string, edits: Config | null }>()

  const initial = s.campaigns.find(c => c.id === cid)
  const [edits, setEdits] = useState<Config | null>(null)
  const [baseline, setBaseline] = useState<Pick<Campaign, 'draft' | 'updated'>>()
  const [committed, setCommitted] = useState<Campaign | null>(null)
  const c = latestCampaign(initial, committed, cid) ?? s.campaigns[0]
  const approved = appliesTo(approval, c)
  const revision = baseline?.updated ?? c.updated
  const outdated = !!edits && revision !== c.updated
  const stalePublish = publishing?.campaign !== c.id || publishing.updated !== c.updated ||
    publishing.edits !== edits || outdated
  const d = edits ?? c.draft
  const dirty = !!edits || c.dirty
  const problems = React.useMemo(() => publicationIssues(d), [d])
  const calls = s.calls.filter(a => a.campaignId === c.id)
  const contacts = s.contacts.filter(a => a.campaignId === c.id)
  const active = s.calls.find(a => a.id === s.active)
  const analyzing = s.calls.filter(a => a.analysisProgress)
  const processing = React.useRef<string | undefined>(undefined)
  useEffect(() => {
    const previous = processing.current
    processing.current = s.calls.find(a => a.analysisProgress && !a.ended)?.id
    if (!previous || previous === processing.current) return
    const finished = s.calls.find(a => a.id === previous && a.campaignId === c.id)
    const notice = finished && crmNotice(finished, s.contacts)
    if (notice) setNote(notice)
  }, [s, c.id])
  const { scheduled } = dialState(c, contacts, calls, s.active)
  const bans = blockedNumbers(s.contacts, s.calls)
  // The mobile destination and its stop-list check belong to the server.
  const t2 = s.phone.transport === 't2'
  const blocked = !t2 && bans.has('sip:labuser')
  const onHold = !t2 && contacts.some(p => p.phone === 'sip:labuser' && p.result?.conversationDeclined)
  const voice = c.config.phone.voice
  const draftVoice = d.phone.voice
  const hasVoice = isCampaignVoice(voice)
  const hasDraftVoice = isCampaignVoice(draftVoice)
  const warning = voiceProblem(voice, s.phone)
  const missingVoice = !!warning
  const voiceHint = <>
    <p role="status" className={missingVoice ? 'notice error' : 'muted'}>{!hasVoice && hasDraftVoice
      ? 'Опубликуйте черновик с голосом «' + voiceName(draftVoice) + '», чтобы запустить звонок.'
      : warning || voiceNotice(voice, !!s.phone.vpnHost)}</p>
    {!hasVoice && <button className="btn small" disabled={busy} onClick={() => hasDraftVoice ? show('publish') : jump('phone')}>
      {hasDraftVoice ? 'К публикации' : 'Выбрать голос'}</button>}
  </>
  const draftHint = [voiceNotice(draftVoice, !!s.phone.vpnHost), voiceProblem(draftVoice, s.phone)].filter(Boolean).join(' ')
  const selected = calls.find(a => a.id === selection.id)
  function change(p: Partial<Config>) {
    if (!edits) setBaseline({ draft: c.draft, updated: c.updated })
    const original = edits && baseline ? baseline.draft : c.draft
    setEdits(current => updateDraft(current, p, original, busy))
  }
  function applyMerge(merged: Config) {
    const unchanged = equal(merged, c.draft)
    setBaseline({ draft: c.draft, updated: c.updated })
    setEdits(unchanged ? null : merged)
    close()
    setNote(unchanged ? 'Открыта сохранённая версия' : 'Правки объединены. Проверьте и сохраните черновик.')
  }
  function navigate(next: Page, sub?: Destination, id = c.id) {
    setFocusId(undefined); setDetail(sub ?? '')
    setFocusCall(0)
    const hash = workspaceHash(next, sub, id)
    if (location.hash !== hash) history.pushState(null, '', hash)
    setPage(next); setPanel(sectionOf()); window.scrollTo(0, 0)
  }
  function show(m: Modal) {
    if (m === 'publish' && outdated) m = 'merge'
    if (m === 'test' || m === 'resume') setApproval({ id: c.id, version: c.version })
    else setApproval(undefined)
    setPublishing(m === 'publish' ? { campaign: c.id, updated: c.updated, edits } : undefined)
    warn(''); open(m)
  }
  function close() { show(null) }
  function test(launch = false) {
    setLaunchMode(launch)
    show('test')
    void api('phone').then(refresh).catch(() => { })
  }
  async function busyAction(fn: () => Promise<void>) {
    if (busy) return
    working(true); warn('')
    try { await fn() } catch (e) { warn(err(e)) } finally { working(false) }
  }
  async function save(publish: boolean) {
    if (outdated) return show('merge')
    if (publish && (stalePublish || problems.length)) return
    await busyAction(async () => {
      const submitted = edits
      // Keep old drafts editable without assigning a replacement voice.
      const config = publish || hasDraftVoice ? d : { ...d, phone: { ...d.phone, voice: undefined } }
      const saved = await api<Campaign>('campaigns/' + c.id + '/save', { config, publish, updated: edits ? revision : c.updated })
        .catch(async error => {
          if (error.status === 409) {
            await refresh()
            close()
          }
          throw error
        })
      notify()
      setCommitted(saved)
      setEdits(now => now === submitted ? null : now)
      setBaseline({ draft: saved.draft, updated: saved.updated })
      close()
      setNote(publish ? 'Версия ' + saved.version + ' опубликована' : 'Черновик сохранён')
      await refresh()
    })
  }
  function choose(id: string, target?: CampaignTarget) {
    if (busy) return
    if (id !== c.id && edits && !confirm('Перейти без сохранения текущих изменений?')) return
    if (id !== c.id) { setFocusCall(0); setEdits(null); setCid(id); setPreference('glas.campaign', id); selectCall({ id: '' }); setSection('script') }
    if (target === 'summary') {
      show('config')
      return true
    }
    if (target === 'script' || target === 'fields' || target === 'rules' || target === 'tools' || target === 'knowledge') {
      setSection(target); navigate('campaigns', target, id)
    } else if (target === 'history' || target === 'answered') {
      selectCall({ id: '' }); navigate('history', target === 'answered' ? target : undefined, id)
    } else if (target === 'contacts') navigate('phone', 'contacts', id)
    else if (target === 'phone') navigate('phone', undefined, id)
    else if (target === 'review' || target === 'results' || target === 'table' || target === 'tasks') navigate('results', target === 'results' ? undefined : target, id)
    else if (page === 'campaigns' && (!editing || id !== c.id)) navigate('campaigns', 'overview', id)
    else if (id !== c.id && page !== 'campaigns') {
      const tab = page === 'results' && (detail === 'table' || detail === 'review' || detail === 'refusals' || detail === 'tasks') ? detail : undefined
      navigate(page, tab, id)
    }
    close()
    return true
  }
  function setPause(value: boolean) {
    if (!value && !approved) return
    void busyAction(async () => {
      await api('campaigns/' + c.id + '/pause', { paused: value, version: c.version })
      await refresh()
      close()
      setNote(value ? 'Новые попытки на паузе' : 'Перезвоны возобновлены')
    })
  }
  function openCall(id: string, ms?: number) {
    selectCall({ id, ms }); setFocusCall(n => n + 1)
    location.hash = callHash(id, ms); setPage('history'); setDetail(id); setPanel(undefined); window.scrollTo(0, 0)
  }
  function selectInJournal(id: string, ms?: number) {
    selectCall({ id, ms })
    if (detail !== 'answered') history.replaceState(history.state, '', callHash(id, ms))
  }
  async function create(input: Creation) {
    if (edits && !confirm('Создать кампанию без сохранения изменений текущего черновика?')) return
    await busyAction(async () => {
      const saved = await api<Campaign>('campaigns', input)
      notify()
      await refresh(); setCommitted(saved); setEdits(null); setCid(saved.id); setPreference('glas.campaign', saved.id); setSection('script')
      close(); navigate('campaigns', 'script', saved.id); setNote('Кампания создана в черновике')
    })
  }
  function newCampaign() { setCopyId(undefined); show('new') }
  function duplicate(id: string) { setCopyId(id); show('new') }
  function versions() { setVersions([]); show('history'); void busyAction(async () => setVersions(await api('campaigns/' + c.id + '/versions'))) }
  useEffect(() => {
    function back(event: HashChangeEvent) {
      const route = pageOf(), sub = sectionOf()
      const contact = contactLink(s), link = journalLink(s)
      const destination = link?.campaignId ?? contact?.campaignId ?? resultCampaign(s)
      if (destination && destination !== c.id) {
        // A history entry can belong to a different campaign with the
        // same version. Never carry a dial consent or a draft across.
        if (busy || edits && !confirm('Перейти без сохранения текущих изменений?')) {
          history.replaceState(history.state, '', event.oldURL)
          return
        }
        close()
        setCid(destination); setPreference('glas.campaign', destination); setEdits(null); selectCall({ id: '' }); setSection('script')
      }
      setFocusId(contact?.id)
      if (link) { selectCall(link); setFocusCall(n => n + 1) }
      if (!link) { setFocusCall(0); if (route === 'history') selectCall({ id: '' }) }
      setDetail(detailOf()); setPage(route); setPanel(sub); if (sub) setSection(sub); window.scrollTo(0, 0)
    }
    window.addEventListener('hashchange', back)
    return () => window.removeEventListener('hashchange', back)
  }, [s, c.id, edits, busy])
  useEffect(() => { if (!note) return; const t = setTimeout(() => setNote(''), 3400); return () => clearTimeout(t) }, [note])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || document.querySelector('dialog[open]')) return
      if (e.code === 'KeyK') { e.preventDefault(); show('pick') }
      if (e.code === 'KeyS' && edits) { e.preventDefault(); if (!busy) void save(false) }
    }
    const leave = (e: BeforeUnloadEvent) => { if (edits) { e.preventDefault(); e.returnValue = true } }
    window.addEventListener('keydown', onKey); window.addEventListener('beforeunload', leave)
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('beforeunload', leave) }
  }, [modal, edits, busy, c.updated, revision])
  useEffect(() => {
    document.title = t2 || s.phone.vpnHost ? 'Глас · Сервер' : 'Глас · Голосовые кампании'
  }, [t2, s.phone.vpnHost])
  const phoneText = lineStatus(s.phone)
  const action = <button className="btn call-btn" disabled={!!active} onClick={() => test()}><PhoneOutgoing size={18} />Тестовый звонок</button>
  const nameOnCover = (c.version ? c.config.name : c.draft.name) || 'Кампания'
  const goHome = () => { close(); navigate('campaigns') }
  const answeredOnly = page === 'history' && detail === 'answered'
  const list = detail === 'all' || (!detail && s.campaigns.length > 1)
  const picker = <button className="current-campaign" onClick={() => show('pick')} title="Выбрать кампанию (⌘K)"><span>{nameOnCover}</span><ChevronDown size={16} /></button>
  function jump(target: Jump) {
    close()
    if (target === 'phone' || target === 'results' || target === 'history') { navigate(target); return }
    setSection(target); navigate('campaigns', target)
  }
  const draftBar = dirty && (editing || page === 'phone' || edits) ? <div className="draft-dock" role="region" aria-label="Действия с черновиком">
    <span className="draft-state"><i className={'dot ' + (edits ? 'warm' : '')} />{outdated ? 'Есть новая версия' : edits ? 'Есть изменения' : 'Черновик сохранён'}</span>
    {edits && <button className="undo" aria-label="Отменить несохранённые изменения" disabled={busy} title="Отменить изменения" onClick={() => show('discard')}><Undo2 size={16} /></button>}
    {outdated ? <button className="btn small primary" disabled={busy} onClick={() => show('merge')}>Сверить изменения</button> : <>
    {edits && <button className="btn small" disabled={busy} title="Сохранить черновик (⌘S)" onClick={() => save(false)}><Save size={15} />Сохранить</button>}
    <button className="btn small primary" disabled={busy} onClick={() => show('publish')}><UploadCloud size={16} />Опубликовать</button>
    </>}
  </div> : null
  const info = (modal && issue) ? <div role="alert" className="notice error"><AlertCircle size={18} />{issue}</div> : null
  return <>
    <header className="app-rail">
      <a href="#campaigns" className="brand" onClick={e => { e.preventDefault(); goHome() }}><img src="/mark.svg" alt="" />Глас{(t2 || s.phone.vpnHost) && <span className="server-mark" title="Изменения сохраняются только на сервере">Сервер</span>}</a>
      {(!mobile || page !== 'campaigns' || editing) && picker}
      <nav className="app-tabs" aria-label="Основная навигация">{pages.map(([key, title]) => {
        const Icon = icons[key]
        return <a key={key} href={'#' + key} aria-current={page === key ? 'page' : undefined} onClick={e => {
          if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
          e.preventDefault(); close(); setFocusCall(0); navigate(key)
        }}><Icon size={20} /><span>{key === 'history' ? 'Журнал' : title}</span></a>
      })}</nav>
      <ThemeSwitch/>
      <div className="rail-foot">
        <button className="line-indicator" onClick={() => navigate('phone')}><i className={'dot ' + (s.phone.registered && s.phone.online ? '' : 'off')} />{phoneText}</button>
        <button onClick={() => show('help')}><CircleHelp size={17} />Как работать</button>
      </div>
    </header>
    <main className="workspace">
      {offline && <div className="notice error">Сервер недоступен. Данные могут устареть.<button className="btn small" onClick={refresh}>Повторить</button></div>}
      {active && !active.analysisProgress && <div className="notice active-call">
        <Radio size={17} />
        <button onClick={() => { if (choose(active.campaignId)) openCall(active.id) }}>
          {active.status === 'answered' ? 'Идёт разговор' :
            active.status === 'dialing' && isCampaignVoice(active.profile)
              ? 'Подготовка голоса «' + voiceName(active.profile) + '»'
              : active.metrics.transport === 't2' ? 'Вызов через Т2' : 'Вызов на внутреннюю линию'} · Открыть журнал
        </button>
        <button className="btn small danger" onClick={() => busyAction(async () => {
          await api('calls/' + active.id + '/stop', {})
          await refresh()
        })}><PhoneOff />Завершить</button>
      </div>}
      {analyzing.map(call => {
        if (!call.analysisProgress) return null
        return <div key={call.id} className="notice analysis-notice" data-only-job={analyzing.length === 1}>
          <AnalysisProgress job={call.analysisProgress} repeat={!!call.ended} />
          <button type="button" onClick={() => { if (choose(call.campaignId)) openCall(call.id) }}>
            К звонку <ArrowUpRight size={15} />
          </button>
        </div>
      })}
      {!modal && issue && !outdated && <div className="notice error save-error" role="alert">{issue}<button className="iconbtn" aria-label="Закрыть сообщение об ошибке" onClick={() => warn('')}><X size={15} /></button></div>}
      {page === 'campaigns' && !editing &&
        <Overview draft={d} reviewDraft={() => show('publish')} list={list} all={() => navigate('campaigns', 'all')} campaign={c} state={s} busy={busy} dirty={dirty} compact={compact} pausedMotion={paused}
          activate={choose} duplicate={duplicate} edit={() => jump('script')} create={newCampaign} more={() => show('menu')} summary={() => show('config')}
          launch={() => test(true)} pause={() => setPause(true)} resume={() => { show('resume') }}
          phone={() => navigate('phone', contacts.length ? 'contacts' : 'import')}
          results={view => navigate('results', view)} history={filter => navigate('history', filter)} openCall={openCall} />}
      {page === 'campaigns' && editing && <section className="editor-page">
          <StudioHeader name={d.name} version={c.version} dirty={dirty} attention={!!problems.length || !hasDraftVoice}
            back={() => navigate('campaigns', 'overview')} overview={() => show('config')} versions={versions}/>
          <Builder key={c.id} config={d} change={change} section={section} setSection={jump}
            actions={section === 'fields' || section === 'rules'
              ? <SchemaPreview campaignId={c.id} config={d} calls={calls} /> : null} />
      </section>}
      {page !== 'campaigns' && <section className="pagebody" key={page}>
        {(page === 'history' || page === 'results') && <button className="campaign-parent" onClick={() => navigate('campaigns', 'overview')}>
          <ChevronLeft size={15}/><span>{nameOnCover}</span></button>}
        {page !== 'results' && <div className="page-title"><h1>{page === 'phone' ? 'Телефония' : 'Журнал звонков'}</h1>{page === 'phone' && (!mobile ? action : <button className="round-call" aria-label="Тестовый звонок" onClick={() => test()} disabled={!!active}><PhoneOutgoing size={18} /></button>)}</div>}
        {answeredOnly && <div className="history-scope"><span>Только звонки кампании с ответом</span><button onClick={() => navigate('history')}>Весь журнал <X size={15} /></button></div>}
        {page === 'phone' && <PhoneView
          key={c.id + (focusId ?? '')}
          focusId={focusId}
          bans={bans}
          target={detail === 'import' || detail === 'contacts' ? detail : undefined}
          campaign={c}
          config={d}
          change={change}
          contacts={contacts}
          analyzing={analyzing}
          phone={s.phone}
          refresh={refresh}
        />}
        {page === 'results' && <Funnel
          showTasks={detail === 'tasks'}
          help={() => show('help')}
          contactsPage={() => navigate('phone','contacts')}
          key={c.id + (focusId ?? '')}
          focusId={focusId}
          phoneStatus={s.phone}
          bans={bans}
          view={detail === 'task' && focusId ? 'review' : detail === 'table' || detail === 'review' || detail === 'refusals' ? detail : 'board'}
          setView={v => navigate('results', v === 'board' ? undefined : v)}
          campaign={c}
          contacts={contacts}
          calls={calls}
          editStages={() => jump('rules')}
          editFields={() => jump('fields')}
          openCall={openCall}
          refresh={refresh}
        />}
        {page === 'history' && <Journal
          answeredOnly={answeredOnly}
          refresh={refresh}
          contacts={contacts}
          key={detail + String(!!focusCall)}
          focusCall={focusCall}
          campaign={c}
          calls={answeredOnly ? journalAnswers(c, contacts, calls) : calls}
          selected={selected?.id || ''}
          at={selection.ms}
          select={selectInJournal}
        />}
      </section>}
      {draftBar}
    </main>
    {note && <div className="toast" role="status"><CheckCircle2 size={18} />{note}</div>}
    {modal === 'menu' && <Dialog title="Кампания" onClose={close}>
      <div className="simple-menu">
        <div className="menu-items">
          <button onClick={() => { close(); navigate('campaigns', 'all') }}>Список кампаний <ChevronRight /></button>
          <button onClick={() => show('pick')}>Быстрый переход {mobile ? <ChevronRight /> : <kbd>⌘ K</kbd>}</button>
          <button onClick={() => duplicate(c.id)}>Создать копию <Plus /></button>
          <button onClick={() => show('config')}>Сводка кампании <ChevronRight /></button>
          <button onClick={versions}>История версий <span>{c.version ? 'Версия ' + c.version : 'Черновик'}</span></button>
        </div>
        <div className="menu-items">
          {page === 'campaigns' && !editing && <button onClick={() => { toggle(); close() }}>{compact ? 'Показать трубку' : 'Скрыть трубку'}</button>}
          {page === 'campaigns' && !editing && !compact && <button onClick={pauseMotion}>{paused ? 'Включить анимацию' : 'Приостановить анимацию'}</button>}
          <button onClick={() => show('help')}>Как работать <ArrowUpRight /></button>
        </div>
        <ThemePreference/>
      </div>
    </Dialog>}
    {modal === 'config' && <StudioOverview campaign={c} draft={d} issues={problems} contacts={s.contacts} onVersions={versions} onReview={() => show('publish')}
      onContacts={() => { close(); navigate('phone', contacts.length ? 'contacts' : 'import') }}
      missingVoice={!hasDraftVoice} dirty={dirty} jump={jump} close={close}/>}
    {modal === 'pick' && <Switcher campaigns={s.campaigns} id={c.id} choose={choose} create={newCampaign} jump={jump} close={close} />}
    {modal === 'merge' && baseline && edits && <DraftMerge key={c.id + ':' + c.updated}
      base={baseline.draft} local={edits} server={c.draft} apply={applyMerge} close={close}/>}
    {modal === 'discard' && <Dialog title="Отменить изменения?" onClose={close}>
      <p>В редактор вернётся последняя сохранённая конфигурация кампании «{c.draft.name}». Несохранённые правки во всех разделах будут потеряны.</p>
      <div className="end"><button className="btn" onClick={close}>Назад</button><button className="btn danger" onClick={() => { setEdits(null); close(); setNote('Возвращены сохранённые настройки') }}>Отменить изменения</button></div>
    </Dialog>}
    {modal === 'new' && <CampaignWizard campaigns={s.campaigns} source={copyId}
      busy={busy} info={info} create={create} close={close} />}
    {modal === 'history' && <VersionHistory key={c.id} versions={versionList} campaign={c} draft={d} busy={busy}
      close={close} info={info} restore={config => {
        if (edits && !confirm('Заменить несохранённые изменения в редакторе?')) return
        change({ ...config, crmBlocks: config.crmBlocks }); jump('script')
      }} />}
    {modal === 'publish' && <Dialog title={problems.length ? "Проверка черновика" : "Опубликовать изменения?"} onClose={close} locked={busy}>
      {problems.length ? <PublicationChecks issues={problems} jump={jump}/> : <>
      <p>Следующие звонки будут использовать версию {c.version + 1}. Текущие разговоры сохранят прежние настройки. Автоповторы прошлой версии встанут на паузу.</p>
      {draftHint && <p className="muted">{draftHint}</p>}
      <div className="subcard stack"><b>{d.name}</b><span>Полей — {d.fields.length} · Этапов — {d.stages.length} · Правил — {d.rules.length}</span><span>Справочников — {d.knowledge.length} · Включённых API — {d.tools.filter(t => t.enabled).length}</span></div>
      {c.version > 0 && <Changes before={c.config} after={d}/>}
      </>}{info}
      {stalePublish && <p role="alert">Настройки изменились. Закройте окно и проверьте актуальный черновик перед публикацией.</p>}
      <div className="end"><button className="btn" onClick={close} disabled={busy}>Отмена</button>
        {problems.length ? <button className="btn primary" onClick={() => jump(problems[0].area)}>Исправить</button>
          : hasDraftVoice ? <button className="btn primary" disabled={busy || stalePublish} onClick={() => save(true)}>{busy ? <Spin /> : <UploadCloud />}Опубликовать</button> :
          <button className="btn primary" onClick={() => jump('phone')}>Выбрать голос</button>}</div></Dialog>}
    {modal === 'resume' && !t2 && <Dialog title="Возобновить перезвоны?" onClose={close} locked={busy}>
      <p>Кампания «{c.config.name}» снова сможет звонить на внутреннюю SIP-линию по ранее разрешённому расписанию. Расходы API возобновятся при звонке. Внешние номера отключены.</p>
      {voiceHint}
      {!approved && <p role="alert">Версия изменилась. Откройте окно возобновления заново.</p>}
      {scheduled[0]?.scheduled ? <p>Ближайшая попытка · {pretty(scheduled[0].scheduled, c.config.phone.timezone)} ({c.config.phone.timezone})</p> : <p>Запланированных попыток больше нет.</p>}{info}
      <div className="end"><button className="btn" onClick={close} disabled={busy}>Отмена</button>
        <button className="btn primary" disabled={missingVoice || busy || blocked || !scheduled.length || !!offline || !approved || !c.paused} onClick={() => setPause(false)}><Play size={16} />Возобновить</button></div>
    </Dialog>}
    {modal === 'test' && <CallLaunchDialog
      key={c.id + ':' + (s.phone.transport ?? 'sip')}
      context={{ campaign: c, phone: s.phone, active: !!active, busy, approved, blocked, onHold, offline: !!offline }}
      launchMode={launchMode}
      draftVoice={draftVoice}
      dirty={dirty}
      voiceHint={voiceHint}
      info={info}
      clearWarning={() => warn('')}
      busyAction={busyAction}
      refresh={refresh}
      close={close}
      onStarted={id => launchMode ? navigate('campaigns', 'overview') : openCall(id)}
    />}
    {modal === 'help' && <Dialog title={page === 'results' ? 'Как работать в CRM' : 'Как работать в Гласе'} onClose={close}>
      <ThemePreference/>
      <WorkspaceGuide crm={page === 'results'} hasContacts={!!contacts.length}
        board={() => { close(); navigate('results') }} table={() => { close(); navigate('results','table') }}
        review={() => { close(); navigate('results','review') }} tasks={() => { close(); navigate('results','tasks') }}
        history={() => { close(); navigate('history') }} campaigns={() => { close(); navigate('campaigns','all') }}/>
      <details className="guide-test"><summary>Как провести тестовый звонок</summary><div className="stack">
      {[
        'Настройте цель, вопросы и данные, которые нужно собрать. Сохраните и опубликуйте версию.',
        t2 ? 'Подключите iPhone с SIM Т2 к серверу по Bluetooth. В разделе «Телефония» обновите статус линии.' : (s.phone.vpnHost ? '' : 'Запустите Asterisk. ') + zoiperSetup(s.phone),
        t2 ? 'Нажмите «Тестовый звонок» и подтвердите условия. Возьмите трубку на втором телефоне. Повторного набора не будет.'
          : 'Когда в разделе «Телефония» появится «Zoiper на связи», нажмите «Тестовый звонок» и подтвердите условия. Вызов поступит на внутреннюю линию. Для набора обычных номеров нужно подключить SIP-транк.',
        'В журнале проверьте запись и источники. В воронке проверьте позиции и дату следующего контакта.'
      ].map((t, i) => <div className="row help-row" key={t}><b className="stepnum">{i + 1}</b><p>{t}</p></div>)}
      <button className="btn primary" onClick={() => { close(); navigate('phone') }}>Перейти к телефонии <ArrowRight /></button></div></details></Dialog>}
  </>
}
createRoot(document.getElementById('root')!).render(<App />)
