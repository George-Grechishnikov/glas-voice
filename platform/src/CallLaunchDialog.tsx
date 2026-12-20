import { useState, type ReactNode } from 'react'
import { PhoneCall, PhoneOff, PhoneOutgoing, ChevronDown } from 'lucide-react'
import { campaignVoices, defaultCallRoute, defaultVoice, isCampaignVoice, spokenVoiceName, voiceName, voiceProblem, type CampaignVoice, type CallRoute } from '../shared.ts'
import { api, Dialog, lineStatus, Spin, zoiperSetup } from './ui.tsx'
import { dialPayload, evaluateDial, unconfirmed, type DialContext, type DialForm } from './call-launch.ts'
import { routeSummary } from './route-summary.ts'
import { newRequestId } from './request-id.ts'
import './call-launch.css'

type Props = {
  context: DialContext
  launchMode: boolean
  dirty: boolean
  draftVoice?: CampaignVoice
  voiceHint: ReactNode
  info: ReactNode
  clearWarning: () => void
  busyAction: (action: () => Promise<void>) => Promise<void>
  refresh: () => Promise<void>
  close: () => void
  onStarted: (id: string) => void
}

type PermissionsProps = {
  context: DialContext
  form: DialForm
  check: ReturnType<typeof evaluateDial>
  setForm: (next: DialForm) => void
}

// Keep disclosures visible before consent. On a disconnected line show
// the connection requirements first and leave the details accessible.
function CallDetails({ ready, children }: { ready: boolean, children: ReactNode }) {
  const body = <div className="call-details">{children}</div>
  if (ready) return body
  return <details className="call-disclosure">
    <summary>Запись и обработка данных <ChevronDown size={16} /></summary>
    {body}
  </details>
}

function Permissions({ context, form, check, setForm }: PermissionsProps) {
  const { campaign: c, busy, onHold } = context
  const t2 = context.phone.transport === 't2'
  const { consent, gigaConsent, yandexConsent, automatic, allowCallback, gigaVoice, callRoute, request } = form
  const { giga, gigaIssue, gigaSpeechkit, canRepeat, missingVoice, speechkit, yandexOnly, speechkitBlocked } = check
  const { start: opens, end: closes, timezone: zone } = c.config.phone
  function setAutomatic(enabled: boolean) {
    setForm(unconfirmed(callRoute, gigaVoice, request, enabled))
  }
  if (!giga && missingVoice) return null
  return giga ? <><label className="check">
    <input type="checkbox" disabled={busy || !!gigaIssue} checked={consent} onChange={e => setForm({ ...form, consent: e.target.checked })} />Участник согласен на {t2 ? 'один мобильный звонок через Т2' : automatic ? 'серию попыток' : 'один звонок'} и запись разговора. {t2 ? 'Подтверждаю расходы по тарифу Т2.' : 'Выбран голос «' + voiceName(gigaVoice) + '».'}
  </label>
    <label className="check">
      <input type="checkbox" disabled={busy || !!gigaIssue} checked={gigaConsent} onChange={e => setForm({ ...form, gigaConsent: e.target.checked })} />Подтверждаю согласие участника на передачу сценария, обезличенных примеров и текста разговора в GigaChat для этого личного теста.
    </label>
    {gigaSpeechkit && <label className="check">
      <input type="checkbox" disabled={busy || !!gigaIssue} checked={yandexConsent} onChange={e => setForm({ ...form, yandexConsent: e.target.checked })} />Участник согласен передать голос в Яндекс SpeechKit. Подтверждаю оплату распознавания с моего счёта в Yandex Cloud {automatic ? 'за все разрешённые попытки' : 'за один звонок'}.
    </label>}
    {!t2 && c.config.phone.attempts > 1 && !onHold && <label className="check">
      <input type="checkbox" disabled={busy || !!gigaIssue || !canRepeat && !automatic} checked={automatic} onChange={e => {
        setAutomatic(e.target.checked)
      }} />
      <span>Разрешаю повтор при занятости или отсутствии ответа через {c.config.phone.interval} мин. Всего до {c.config.phone.attempts} попыток с тем же голосом и расходами на выбранные сервисы.
        {!canRepeat && <small> {c.paused ? 'Кампания на паузе.' : 'Доступно с ' + opens + ' до ' + closes + ' (' + zone + ').'}</small>}</span>
    </label>}
    {allowCallback && c.paused && <p role="alert">Кампания на паузе. Откройте окно заново для звонка без перезвона.</p>}
    {!t2 && c.config.phone.attempts > 1 && !c.paused && <label className="check">
      <input type="checkbox" disabled={busy || !!gigaIssue} checked={allowCallback} onChange={e => setForm({ ...form, allowCallback: e.target.checked })} />
      Разрешаю ещё один звонок, только если собеседник сам попросит и укажет время. Подтверждаю согласие на ту же линию, голос, запись, передачу данных и расходы. Окно {c.config.phone.start}–{c.config.phone.end} ({c.config.phone.timezone}).
    </label>}</> : <>
    <p className="muted">{!speechkit && 'Аудио и текст разговора обрабатываются в OpenAI по тарифу API. '}Запись и результат сохранятся {context.phone.vpnHost ? 'на сервере' : 'на этом Mac'}.
      {speechkit && ' Без подключения к SpeechKit вызов отменится.'}
      {speechkit && (yandexOnly ? ' При сбое распознавание может продолжить локальный Whisper.' : ' В стандартном сценарии «Агроцентр» при сбое распознавание может продолжить локальный Whisper.')}
      {yandexOnly ? ' OpenAI отключён. Проверим запрет на звонки.' : c.config.tools.some(t => t.enabled) ? ' Разрешены включённые внешние инструменты и передача им данных.' : ''}</p>
    {!speechkit && <label className="check"><input type="checkbox" disabled={busy || onHold && !automatic} checked={automatic} onChange={e => { setAutomatic(e.target.checked) }} />Разрешить запланированные перезвоны на эту SIP-линию, всего до {c.config.phone.attempts} попыток по правилам кампании</label>}
    <label className="check"><input type="checkbox" disabled={busy || speechkitBlocked} checked={consent} onChange={e => setForm({ ...form, consent: e.target.checked })} />Участник согласен на {automatic ? 'звонки' : 'один звонок'}, запись и {yandexOnly ? 'передачу звука и текста Яндексу' : speechkit ? 'передачу звука Яндексу и текста в OpenAI для диалога и разбора' : 'обработку данных'}.{!yandexOnly && ' Подтверждаю расходы API.'}</label>
    {yandexOnly && <label className="check"><input type="checkbox" disabled={busy || speechkitBlocked} checked={yandexConsent} onChange={e => setForm({ ...form, yandexConsent: e.target.checked })} />Подтверждаю расходы на один звонок через SpeechKit и YandexGPT без повторов и на один платный автоматический разбор текста в Яндексе.</label>}
  </>
}

export function CallLaunchDialog({ context, launchMode, dirty, draftVoice, voiceHint, info, clearWarning, busyAction, refresh, close, onStarted }: Props) {
  const { campaign: c, phone, busy, blocked, onHold, approved } = context
  const voice = c.config.phone.voice
  const voiceLabel = voiceName(voice)
  const hasVoice = isCampaignVoice(voice)
  const hasDraftVoice = isCampaignVoice(draftVoice)
  const t2 = phone.transport === 't2'
  const preferredRoute = t2 ? 'giga-speechkit' : phone.vpnHost && !phone.speechkitConfigured ? 'giga' : defaultCallRoute(voice, phone)
  const [form, setForm] = useState(() => unconfirmed(preferredRoute, t2 ? 'omni' : hasVoice ? voice : defaultVoice, newRequestId()))
  const { callRoute, gigaVoice, request, automatic, allowCallback } = form
  const check = evaluateDial(context, form, Date.now())
  const { giga, gigaSpeechkit, speechkit, speechkitBlocked, yandexOnly, gigaIssue, canStart } = check
  const summary = routeSummary(callRoute, c.config, t2 || !!phone.vpnHost)

  const ready = phone.registered && phone.online
  const guidance = t2 ? phone.detail || 'Проверьте Bluetooth на iPhone с SIM Т2.' : !phone.online
    ? phone.vpnHost ? 'Проверьте АТС на сервере.' : 'Запустите локальный SIP-стенд на Mac.'
    : zoiperSetup(phone)

  function changeRoute(route: CallRoute, nextVoice?: CampaignVoice) {
    clearWarning()
    setForm(unconfirmed(route, nextVoice ?? gigaVoice, nextVoice ? newRequestId() : request))
  }

  function start() {
    const body = dialPayload(context, form, Date.now())
    if (!body) return
    void busyAction(async () => {
      try {
        const result = await api<{ id: string }>('campaigns/' + c.id + '/dial', body)
        close()
        await refresh()
        onStarted(result.id)
      } finally {
        changeRoute(giga ? callRoute : preferredRoute)
      }
    })
  }

  return <Dialog title={launchMode && !t2 ? 'Запуск кампании' : 'Тестовый звонок'} onClose={close} locked={busy}>
    <div className="test-line" data-ready={ready}>
      <span className="test-icon">{ready ? <PhoneCall size={22} /> : <PhoneOff size={22} />}</span>
      <div>
        <h3>{t2 ? 'iPhone · SIM Т2' : 'Линия ' + phone.extension}</h3>
        <span>{lineStatus(phone)}</span>
      </div>
      <button className="btn small" disabled={busy} onClick={() => busyAction(async () => {
        await api('phone')
        await refresh()
      })}>Обновить</button>
      {!ready && <p className="line-guidance" role="status">{guidance}</p>}
    </div>
    {!c.version ? <div className="notice">Сначала опубликуйте кампанию.</div> : <>
      <div className="call-version"><strong>{c.config.name} · версия {c.version}</strong>
        <span>{t2 ? 'Мобильный звонок' : 'Внутренняя линия'} · до 3 минут{!giga && ' · ' + voiceLabel}</span>
      </div>
      {!giga && voiceHint}
      {t2 ? <><p className="muted">Один звонок на разрешённый тестовый номер. Без повторов и обзвона базы.</p>
        <p>SpeechKit → GigaChat Pro → {voiceName(gigaVoice)}</p></>
        : launchMode && <p className="muted">Сейчас доступна одна внутренняя линия. Звонки по загруженной базе отключены.</p>}
      {!t2 && (!automatic || giga) && <label className="field"><span>Распознавание и диалог</span>
        <select value={callRoute} disabled={busy} onChange={e => changeRoute(e.target.value as typeof callRoute)}>
          <option value="giga-speechkit">SpeechKit → GigaChat Pro</option>
          <option value="giga">GigaAM-v4 → GigaChat Pro</option>
          <option value="yandex" disabled={!hasVoice || !phone.speechkitConfigured || !phone.yandexDialogConfigured}>SpeechKit → YandexGPT</option>
          {!phone.vpnHost && <option value="realtime">OpenAI Realtime</option>}
          {!phone.vpnHost && <option value="speechkit" disabled={!hasVoice || !phone.speechkitConfigured}>SpeechKit → OpenAI Realtime</option>}
        </select>
        {!giga && speechkitBlocked && <small>Проверьте настройку {!phone.speechkitConfigured ? 'SpeechKit' : 'YandexGPT'} и обновите статус.</small>}
      </label>}
      {summary.warning && <p role="status" className="notice">{summary.warning}</p>}
      {giga && <>
        {!t2 && <label className="field"><span>Голос для этого звонка</span>
          <select value={gigaVoice} disabled={busy} onChange={e => {
            const v = e.target.value
            if (!isCampaignVoice(v)) return
            changeRoute(callRoute, v)
          }}>
            {campaignVoices.map(v => <option key={v} value={v} disabled={!!voiceProblem(v, phone)}>{voiceName(v)}</option>)}
          </select>
          {gigaVoice !== voice && <small>Представится как «{spokenVoiceName(gigaVoice)}». Голос кампании не изменится.</small>}
        </label>}
        {gigaIssue && <p role="alert" className="notice error">{gigaIssue}</p>}
      </>}
      <CallDetails ready={ready}>
        <p className="muted" aria-live="polite">
          {summary.analysis}
          {summary.available && ' Можно использовать ' + summary.available + '.'}
          {!summary.warning && !summary.available && ' ' + summary.support}
          {!speechkit && !giga && c.config.knowledge.length > 0 && ' Найденные фрагменты базы знаний могут попасть в OpenAI.'}
        </p>
        {giga && <>
          <p role="status" className="hint"><span>
            {gigaSpeechkit ? 'Яндекс SpeechKit получит голос собеседника. Озвучка и запись останутся' : 'Распознавание, озвучка и запись останутся'}
            {t2 || phone.vpnHost ? ' на сервере. ' : ' на Mac. '}
            GigaChat Pro получит сценарий, текст разговора и подходящие обезличенные примеры ответа.
            {gigaSpeechkit && phone.gigaamConfigured && ' Если SpeechKit задержится, фразу подхватит GigaAM-v4. При задержке GigaChat возможен короткий вопрос по теме.'}
          </span></p>
          {!t2 && <p className="muted">Просьба о перезвоне попадёт в очередь. Без отдельного разрешения автодозвон отключён.</p>}
          <p className="muted">Бесплатный тариф GigaChat предназначен для личных некоммерческих тестов.</p>
        </>}
        {speechkit && !giga && <p role="status" className="notice"><span>
          SpeechKit получит речь собеседника, {yandexOnly ? 'YandexGPT' : 'OpenAI Realtime'} — сценарий и текст диалога.
          {c.config.knowledge.length > 0 ? ' В диалог также могут попасть найденные фрагменты базы знаний.' :
            !c.config.tools.length && ' В стандартном сценарии «Агроцентр» модель может получить один обезличенный пример вопроса на реплику.'}
          {!yandexOnly && ' Вне стандартного сценария «Агроцентр» OpenAI также может получить сведения из предыдущего звонка.'}
          {' '}Для разбора после звонка передаются только текст и схема полей, без аудио.
          {!yandexOnly && ' OpenAI оплачивается по тарифу API.'} Сверх гранта Яндекса возможны списания.
        </span></p>}
      </CallDetails>
      {!approved && <p role="alert">Версия изменилась. Откройте окно запуска заново.</p>}
      {blocked && <div role="alert" className="notice">На этой линии зафиксирован отказ. Звонок заблокирован.</div>}
      {!blocked && onHold && <div role="status" className="notice">Собеседник попросил закончить прошлый разговор. Автоповтор снят. Перед новым звонком проверьте карточку.</div>}
      {dirty && (giga || hasVoice) && <div className="notice">{!giga && voice !== draftVoice && hasDraftVoice
        ? 'В черновике выбран голос «' + voiceName(draftVoice) + '». Чтобы использовать его, опубликуйте изменения.'
        : 'В звонок войдёт опубликованная версия. Сохраните и опубликуйте изменения, чтобы проверить их.'}</div>}
      {ready && !blocked && approved &&
        <Permissions context={context} form={form} check={check} setForm={setForm} />}
    </>}{info}
    <button className="btn primary" disabled={!canStart} onClick={start}>
      {busy ? <Spin /> : <PhoneOutgoing />}
      {automatic ? 'Запустить с повторами' : giga && allowCallback ? 'Позвонить с правом перезвона' : 'Позвонить один раз'}
    </button>
  </Dialog>
}
