import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Archive, ArrowUpRight, Headphones, Undo2, AudioLines, Check, ChevronRight, Clock3, Wrench, X,
  ChartNoAxesColumn, CalendarDays, Phone, FileCheck2, HeadphoneOff, RotateCw } from 'lucide-react'
import type { Call, Campaign, Contact, ToolLog } from '../../shared.ts'
import { analysisStatus } from '../analysis-status.ts'
import { AnalysisProgress } from '../AnalysisProgress.tsx'
import { Conversation, LocalReview, Reanalyze, Recording, type TranscriptView } from '../Conversation.tsx'
import { ReplaySummary, sourceView } from './CallEvidence.tsx'
import { Metrics } from './CallMetrics.tsx'
import { count, duration, heading, callStatus, outcomeText, time, titleDate } from './presentation.ts'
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
  const identity = heading(call, contact)
  const title = !call.company && !contact?.company && call.result?.items.length && !progress
    ? outcomeText(call, zone) : identity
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
      <span><CalendarDays size={14} />{titleDate(call.started, zone)} · {time(call.started, zone, true)}</span>
      <span className="jr-duration"><Clock3 size={14} />{duration(call.durationMs)}</span>
      {call.phone && call.phone !== title && <span><Phone size={13} />{call.phone}</span>}
      {call.company && call.company !== title && <span>При звонке · {call.company}</span>}
      {title !== voiceLabel && <span><AudioLines size={15} />{voiceLabel}</span>}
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

// One segment per transcribed turn in chronological order. The navigator
// cues the text and player, but never starts playback.
function TurnNavigator({ call, position, jump }: { call: Call, position?: number, jump: (ms: number) => void }) {
  const lines = useMemo(() => call.transcript.filter(line => line.source !== 'local' && line.text.trim())
    .sort((a, b) => a.ms - b.ms), [call.transcript])
  if (lines.length < 2) return null
  const seller = lines.filter(line => line.speaker === 'user').length
  const active = position == null ? -1 : lines.findLastIndex(line => line.ms <= position)
  const current = Math.max(0, active)
  const line = lines[current]
  return <div className="jr-map">
    <div className="jr-map-legend">
      <span>Собеседник <b>{seller}</b></span>
      <span>ИИ-менеджер <b>{lines.length - seller}</b></span>
      <span className="jr-map-time">{duration(line.ms)}</span>
    </div>
    <div className="jr-map-rail" title="Каждый штрих — одна реплика. Выберите, чтобы перейти к ней.">
      <div className="jr-map-bars" aria-hidden="true">
        {lines.map((turn, i) => <i key={i} data-speaker={turn.speaker} data-at={active === i} />)}
      </div>
      <input type="range" min={0} max={lines.length - 1} value={current} step={1}
        aria-label="Перейти к реплике" aria-valuetext={`Реплика ${current + 1} из ${lines.length}, ${duration(line.ms)}, ${line.speaker === 'user' ? 'собеседник' : 'ИИ-менеджер'}`}
        onChange={e => jump(lines[e.currentTarget.valueAsNumber].ms)}
        onClick={e => { if (active < 0 && !e.currentTarget.valueAsNumber) jump(lines[0].ms) }} />
    </div>
  </div>
}

export function Session({ call, contact, crmLink, pager, campaign, at, select, refresh, latest, go, openTraining }: SessionProps) {
  const zone = campaign.config.phone.timezone
  type View = 'talk' | 'summary' | 'tools' | 'metrics'
  const [view, setView] = useState<View>(() => at != null ? 'talk' : call.source === 'sip-lab' ? 'metrics' : call.result ? 'summary' : 'talk')
  const tabs = [['talk', 'Разговор', Headphones], ['summary', 'Итог', FileCheck2],
    ['tools', 'API', Wrench], ['metrics', 'Метрики', ChartNoAxesColumn]] as const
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
  const [failure, setFailure] = useState('')
  const [httpCode, setHttpCode] = useState(0)
  const [track, setTrack] = useState('')
  const [recordingAttempt, retryRecording] = useState(0)
  function reportAudioError(audio: HTMLAudioElement) {
    setPlaying(false)
    const src = audio.currentSrc || audio.src
    if (!src) return
    const channel = new URL(src).searchParams.get('channel')
    setTrack(channel === 'user' ? 'Собеседник' : channel === 'assistant' ? 'ИИ-менеджер' : '')
    setFailure(src)
  }
  useEffect(() => {
    // The browser may finish loading before React has attached the media ref.
    const audio = player.current
    if (audio?.error) reportAudioError(audio)
  }, [call.recording, recordingAttempt])
  useEffect(() => {
    setHttpCode(0)
    if (!failure || new URL(failure).origin !== location.origin) return
    // MediaError often reports a codec problem for HTTP 403. Read the status
    // without fetching the audio again or logging any part of the URL.
    const controller = new AbortController()
    void fetch(failure, { method: 'HEAD', redirect: 'error', signal: controller.signal })
      .then(response => {
        if (!controller.signal.aborted && response.status >= 400 && response.status !== 405)
          setHttpCode(response.status)
      }).catch(() => { /* Keep the generic notice when no HTTP status is available. */ })
    return () => controller.abort()
  }, [failure])
  const audioMessage = httpCode === 403 || httpCode === 401 ? 'Нет доступа к записи' :
    httpCode === 404 ? 'Запись не найдена' : 'Не удалось загрузить запись'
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
  return <article ref={article} className="panel jr-session" data-view={view} data-playing={playing}
    data-audio-error={!!failure}
    onErrorCapture={event => {
      if (event.target instanceof HTMLAudioElement && event.target === player.current) reportAudioError(event.target)
    }}
    onLoadedMetadataCapture={event => { if (event.target === player.current) setFailure('') }}>
    <SessionHeader call={call} contact={contact} crmLink={crmLink} pager={pager} select={select} at={at} zone={zone} info={info} />
    {call.recording && failure && <div className="jr-audio-state">
      <HeadphoneOff size={16} aria-hidden="true" />
      <span role="status">{track && track + ' · '}{audioMessage}{httpCode > 0 && <small>HTTP {httpCode}</small>}</span>
      <button type="button" title="Загрузить общую запись заново" onClick={() => {
        setFailure('')
        retryRecording(attempt => attempt + 1)
      }}><RotateCw size={14} />{track ? 'Общая запись' : 'Повторить'}</button>
    </div>}
    <div className="jr-views" role="group" aria-label="Данные звонка" onKeyDown={event => {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const controls = Array.from(event.currentTarget.querySelectorAll('button'))
      const current = controls.indexOf(event.target as HTMLButtonElement)
      const next = event.key === 'ArrowLeft' ? current - 1 : event.key === 'ArrowRight' ? current + 1 :
        event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1 : null
      if (next == null || current < 0) return
      event.preventDefault()
      const button = controls[(next + controls.length) % controls.length]
      button.focus()
      button.click()
    }}>
      {tabs.map(([key, title, Icon]) => key === 'tools' && !call.tools.length && view !== 'tools' ? null :
        <button type="button" key={key} aria-pressed={key === view} onClick={() => changeView(key)}
          title={key === 'talk' && call.recording ? 'Открыть запись и расшифровку' : undefined}>
          {!(key === 'summary' && view === 'talk' && origin) && <Icon size={16} aria-hidden="true" />}
          {key === 'summary' && view === 'talk' && origin ? <><Undo2 size={14} />К итогу</> : title}
          {key === 'tools' && !!call.tools.length && <small> {call.tools.length}</small>}
          {key === 'talk' && call.ended && call.transcriptState?.complete === false && <i aria-label="Есть пропуски" />}
        </button>)}
    </div>
    {call.recording && <Recording key={recordingAttempt} id={call.id} player={player} position={position} onTime={setPosition} onPlaying={setPlaying} />}
    {view === 'talk' && <TurnNavigator call={call} position={position} jump={jump} />}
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
