import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Archive, ArrowUpRight, Headphones, Undo2, AudioLines, Check, ChevronRight, Clock3, Wrench, X } from 'lucide-react'
import type { Call, Campaign, Contact, ToolLog } from '../../shared.ts'
import { analysisStatus } from '../analysis-status.ts'
import { AnalysisProgress } from '../AnalysisProgress.tsx'
import { Conversation, LocalReview, Reanalyze, Recording, type TranscriptView } from '../Conversation.tsx'
import { ReplaySummary, sourceView } from './CallEvidence.tsx'
import { Metrics } from './CallMetrics.tsx'
import { count, duration, heading, callStatus, time, titleDate } from './presentation.ts'
import { describeRoute, technicalDetails } from './session-details.ts'

const safeJSON = (obj: unknown) => JSON.stringify(obj, (key, value) =>
  /pass(word)?|authorization|cookie|secret|token|api[-_]?key|credential|пароль/iu.test(key)
    || typeof value === 'string' && /(?:bearer\s+|sk-[\w-]{12,})/iu.test(value) ? '•••' : value, 2)

function toolDomId(id: string) { return 'jr-tool-' + encodeURIComponent(id) }
function Tools({ logs, zone }: { logs: ToolLog[], zone: string }) {
  return <section className="jr-section"><h3><Wrench size={17} />Запросы к инструментам</h3>
    {logs.map(log => <details className="jr-tool" key={log.id} id={toolDomId(log.id)}>
      <summary><ChevronRight size={15} /><b>{log.name}</b>
        <span className="jr-caption">{time(log.at, zone, true)}</span>
        <span className={'jr-badge' + (log.ok ? '' : ' jr-alert')}>{log.ok ? <Check size={13} /> : <X size={13} />}{log.status || 'Ошибка'}</span>
      </summary>
      <dl className="jr-dl">
        <div><dt>ID вызова</dt><dd>{log.id}</dd></div>
        {log.confirmationId && <div><dt>Подтверждение</dt><dd>{log.confirmationId}</dd></div>}
        {log.idempotencyKey && <div><dt>Ключ операции</dt><dd>{log.idempotencyKey}</dd></div>}
      </dl>
      {log.error && <p className="jr-problem">{log.error}</p>}
      <h4>Аргументы</h4><pre>{safeJSON(log.args)}</pre>
      {log.result != null && <><h4>Ответ</h4><pre>{safeJSON(log.result)}</pre></>}
    </details>)}
  </section>
}

type SessionProps = {
  call: Call
  contact?: Contact
  crmLink?: string
  pager: ReactNode
  campaign: Campaign
  latest: boolean
  at?: number
  select: (id: string, ms?: number) => void
  refresh: () => Promise<void>
  go: (id: string, ms: number) => void
  openTraining: boolean
}

type Route = ReturnType<typeof describeRoute>

function recordingNotice(call: Call, info: Route) {
  if (call.source === 'sip-lab' && !call.transcript.length) {
    return 'Со стенда SIP перенесены показатели без аудио и расшифровки.'
  }
  if (call.ended) return 'Для этого звонка аудиозапись не сохранена.'
  if (info.localVoice && call.status === 'dialing') {
    return 'Готовим голос «' + info.voiceLabel + '» перед звонком. Пока можно отменить вызов.'
  }
  return 'Звонок ещё идёт.'
}

function speechkitNotice(call: Call, info: Route) {
  if (call.metrics.localSttFromStart) return 'SpeechKit не подключился. Весь разговор распознавался локально. '
  if (!info.localRescue) return ''
  return call.metrics.speechkitIssue
    ? 'После сбоя SpeechKit распознавание переключилось на локальную модель. '
    : 'Локальный модуль проверил неразобранные реплики. '
}

type HeaderProps = Pick<SessionProps, 'call' | 'contact' | 'crmLink' | 'pager' | 'select' | 'at'> & {
  zone: string
  info: Route
}

function SessionHeader({ call, contact, crmLink, pager, select, at, zone, info }: HeaderProps) {
  const { voiceLabel } = info
  const progress = call.analysisProgress
  const analysis = analysisStatus(call)
  const title = heading(call, contact)
  return <div className="jr-header">
    <div className="jr-line">
      <div className="jr-name"><h2>{title}</h2>
        <span role="status" className={'jr-badge' + (call.status === 'answered' ? '' : ' jr-neutral')} data-state={analysis?.state}>
          {progress ? 'Разговор завершён' : analysis?.label ?? callStatus(call)}
        </span>
      </div>
      {pager}
    </div>
    <div className="jr-meta">
      <span>{titleDate(call.started, zone)} · {time(call.started, zone, true)}</span>
      <span className="jr-duration"><Clock3 size={15} />{duration(call.durationMs)}</span>
      {call.phone && call.phone !== title && <span>{call.phone}</span>}
      {call.company && call.company !== title && <span>При звонке · {call.company}</span>}
      {title !== voiceLabel && <span>{voiceLabel}</span>}
      {crmLink && <a className="jr-crm-link" href={crmLink} onClick={() => select(call.id, at)} title="Открыть текущую карточку контакта">Карточка CRM <ArrowUpRight size={14} /></a>}
    </div>
    {progress && <div className="jr-job">
      <AnalysisProgress job={progress} repeat={!!call.ended} />
    </div>}
    {!progress && !call.recording && <div className="jr-archive"><Archive size={16} />
      {recordingNotice(call, info)}
    </div>}
    {call.error && <p className="jr-problem">{call.error}</p>}
    {progress && <p className="jr-explain">
      {call.ended && 'Пока показана предыдущая версия. '}Итог обновится автоматически.
    </p>}
    {!progress && analysis?.state === 'failed' && <RouteDetails call={call} info={info} />}
  </div>
}

function RouteDetails({ call, info }: { call: Call, info: Route }) {
  const { giga, speechkit, gigaSpeechkit, localRescue, route, analysisSummary } = info
  const analysis = analysisStatus(call)
  if (!giga && !speechkit && call.metrics.transport !== 't2') return null
  return <details className="jr-route" open={analysis?.state === 'failed'}>
    <summary>Связь и разбор</summary>
    <p className="jr-explain">
      {call.metrics.transport === 't2' && 'Т2 · Bluetooth HFP. '}{route}. {gigaSpeechkit && localRescue && 'Резерв GigaAM-v4. '}
      {speechkit && !giga && speechkitNotice(call, info)}{analysisSummary}
      {call.analysis?.status === 'completed' && call.result && ' В карточке ' + count(call.result.items.length, 'позиция', 'позиции', 'позиций') + '.'}
      {call.yandexOnly && ' OpenAI отключён.'}
    </p>
  </details>
}

function SessionMetrics({ call, info }: { call: Call, info: Route }) {
  const technical = technicalDetails(call, info)
  return <><Metrics call={call} />
    <section className="jr-section">
      <h3><AudioLines size={17} />Данные сеанса</h3>
      {analysisStatus(call)?.state !== 'failed' && <RouteDetails call={call} info={info} />}
      <dl className="jr-dl">{technical.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    </section></>
}

function EmptySummary({ call }: { call: Call }) {
  const archive = call.source === 'sip-lab'
  if (call.analysisProgress) return <section className="jr-section jr-no-data">
    <h3>Готовим итог разговора</h3>
    <p>{call.recording ? 'Пока можно послушать запись на вкладке «Разговор».' : 'Можно перейти на другую страницу. Анализ продолжится.'}</p>
  </section>
  return <section className="jr-section jr-no-data">
    <h3>{!call.ended ? 'Разбор ещё не завершён' : archive ? 'Техническая проверка' : 'Нет результата разговора'}</h3>
    <p>{!call.ended ? 'Данные обновятся после обработки звонка.' : archive
      ? 'Этот сеанс проверял связь. Для извлечения условий нужна запись разговора или расшифровка.'
      : call.status === 'answered' ? 'Проверьте доступную запись и текст звонка.'
      : 'На этой попытке собеседник не ответил. Условия сделки не изменились.'}</p>
  </section>
}

export function Session({ call, contact, crmLink, pager, campaign, at, select, refresh, latest, go, openTraining }: SessionProps) {
  const zone = campaign.config.phone.timezone
  type View = 'talk' | 'summary' | 'tools' | 'metrics'
  const [view, setView] = useState<View>(() => at != null ? 'talk' : call.source === 'sip-lab' ? 'metrics' : call.result ? 'summary' : 'talk')
  const tabs = [['talk', 'Разговор'], ['summary', 'Итог'], ['tools', 'API'], ['metrics', 'Метрики']] as const
  const openTool = (id: string) => {
    setView('tools')
    requestAnimationFrame(() => {
      const target = document.getElementById(toolDomId(id))
      if (target instanceof HTMLDetailsElement) { target.open = true; target.scrollIntoView({ block: 'nearest' }) }
    })
  }
  const [origin, setOrigin] = useState<HTMLElement | null>(null)
  const [showSummary, mountSummary] = useState(view === 'summary')
  function changeView(next: View) {
    if (next === 'summary') {
      mountSummary(true)
      const button = origin
      setOrigin(null)
      if (button) {
        player.current?.pause()
        select(call.id)
        requestAnimationFrame(() => {
          if (!button.isConnected) return
          button.focus({ preventScroll: true })
          button.scrollIntoView({ block: 'center' })
        })
      }
    }
    setView(next)
  }
  const article = useRef<HTMLElement>(null)
  const player = useRef<HTMLAudioElement>(null)
  const [position, setPosition] = useState(at)
  const [playing, setPlaying] = useState(false)
  const [transcriptView, openTranscript] = useState<TranscriptView>(() => sourceView(call, at))
  const info = describeRoute(call)
  const { giga } = info
  const showResult = call.result && call.ended
  function jump(ms: number) {
    setPosition(ms)
    const p = player.current
    if (p && p.readyState > 0) p.currentTime = ms / 1000
  }
  function seek(ms: number, target: TranscriptView = sourceView(call, ms)) {
    openTranscript(target)
    if (view !== 'talk') {
      setView('talk')
      requestAnimationFrame(() => {
        const tabs = article.current?.querySelector('.jr-views')
        tabs?.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus({ preventScroll: true })
        tabs?.scrollIntoView({ block: 'start' })
      })
    }
    jump(ms)
    select(call.id, ms)
    // Only explicit clicks play private audio. Navigation and refresh just cue the player.
    const p = player.current
    if (p?.paused && !p.error) void p.play().catch(() => setPlaying(false))
  }
  useEffect(() => {
    if (at != null) { setView('talk'); jump(at) }
  }, [at])
  return <article ref={article} className="panel jr-session" data-view={view} data-playing={playing}>
    <SessionHeader call={call} contact={contact} crmLink={crmLink} pager={pager} select={select} at={at} zone={zone} info={info} />
    {call.recording && <Recording id={call.id} player={player} position={position} onTime={setPosition} onPlaying={setPlaying} />}
    <div className="jr-views" role="group" aria-label="Данные звонка">
      {tabs.map(([key, title]) => key === 'tools' && !call.tools.length && view !== 'tools' ? null :
        <button type="button" key={key} aria-pressed={key === view} onClick={() => changeView(key)}
          title={key === 'talk' && call.recording ? 'Открыть запись и расшифровку' : undefined}>
          {key === 'talk' && call.recording && <Headphones size={15} />}
          {key === 'summary' && view === 'talk' && origin ? <><Undo2 size={14} />К итогу</> : title}
          {key === 'tools' && !!call.tools.length && <small> {call.tools.length}</small>}
          {key === 'talk' && call.ended && call.transcriptState?.complete === false && <i aria-label="Есть пропуски" />}
        </button>)}
    </div>
    {view === 'talk' && <Conversation call={call} position={position} at={at} playing={playing} pause={() => player.current?.pause()}
      initialView={transcriptView} seek={seek} refresh={refresh} latest={latest} go={go} openTraining={openTraining} />}
    {view === 'summary' && !showResult && <EmptySummary call={call} />}
    {showSummary && showResult && <div hidden={view !== 'summary'} onClickCapture={event => {
      // Keep the exact source and expanded quotes when returning from the recording.
      const button = event.target instanceof Element && event.target.closest('button')
      if (button && button.matches('.jr-jump, .offer-clip')) setOrigin(button)
    }}>
      <ReplaySummary active={view === 'summary'} key={call.id + '-' + call.analysisAt} campaign={campaign} call={call} seek={seek} openTool={openTool} />
      {giga && <LocalReview call={call} refresh={refresh} latest={latest} />}
      {latest && !giga && <Reanalyze key={call.id + '-' + call.analysisAt} call={call} refresh={refresh} />}
    </div>}
    {view === 'tools' && (call.tools.length > 0 ? <Tools logs={call.tools} zone={zone} /> : <section className="jr-section jr-no-data">
      <h3>Нет записей о вызовах инструментов</h3>
      <p>{giga ? 'В личном тесте GigaChat справочники и внешние действия отключены.' : 'Здесь появятся обращения к справочникам, ответы внешних сервисов и ID подтверждённых операций.'}</p></section>)}
    {view === 'metrics' && <SessionMetrics call={call} info={info} />}
  </article>
}
