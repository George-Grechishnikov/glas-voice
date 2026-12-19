import { useState, type ReactNode } from 'react'
import { PhoneCall, PhoneOff, PhoneOutgoing, Signal } from 'lucide-react'
import { campaignVoices, defaultCallRoute, defaultVoice, isCampaignVoice, spokenVoiceName, voiceName, voiceProblem, type CampaignVoice, type CallRoute } from '../shared.ts'
import { api, Dialog, lineStatus, Spin, zoiperSetup } from './ui.tsx'
import { dialPayload, evaluateDial, unconfirmed, type DialContext, type DialForm } from './call-launch.ts'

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

function Permissions({ context, form, check, setForm }: PermissionsProps) {
  const { campaign: c, busy, onHold } = context
  const { consent, gigaConsent, yandexConsent, automatic, allowCallback, gigaVoice, callRoute, request } = form
  const { giga, gigaIssue, gigaSpeechkit, canRepeat, missingVoice, speechkit, yandexOnly, speechkitBlocked } = check
  const { start: opens, end: closes, timezone: zone } = c.config.phone
  function setAutomatic(enabled: boolean) {
    setForm(unconfirmed(callRoute, gigaVoice, request, enabled))
  }
  if (!giga && missingVoice) return null
  return giga ? <><label className="check">
    <input type="checkbox" disabled={busy || !!gigaIssue} checked={consent} onChange={e => setForm({ ...form, consent: e.target.checked })} />Участник согласен на {automatic ? 'серию попыток' : 'один звонок'} и запись разговора. Выбран голос «{voiceName(gigaVoice)}».
  </label>
    <label className="check">
      <input type="checkbox" disabled={busy || !!gigaIssue} checked={gigaConsent} onChange={e => setForm({ ...form, gigaConsent: e.target.checked })} />Подтверждаю согласие участника на передачу сценария, обезличенных примеров и текста разговора в GigaChat для этого личного теста.
    </label>
    {gigaSpeechkit && <label className="check">
      <input type="checkbox" disabled={busy || !!gigaIssue} checked={yandexConsent} onChange={e => setForm({ ...form, yandexConsent: e.target.checked })} />Участник согласен передать голос в Яндекс SpeechKit. Подтверждаю оплату распознавания с моего счёта в Yandex Cloud {automatic ? 'за все разрешённые попытки' : 'за один звонок'}.
    </label>}
    {c.config.phone.attempts > 1 && !onHold && <label className="check">
      <input type="checkbox" disabled={busy || !!gigaIssue || !canRepeat && !automatic} checked={automatic} onChange={e => {
        setAutomatic(e.target.checked)
      }} />
      <span>Разрешаю повтор при занятости или отсутствии ответа через {c.config.phone.interval} мин. Всего до {c.config.phone.attempts} попыток с тем же голосом и расходами на выбранные сервисы.
        {!canRepeat && <small> {c.paused ? 'Кампания на паузе.' : 'Доступно с ' + opens + ' до ' + closes + ' (' + zone + ').'}</small>}</span>
    </label>}
    {allowCallback && c.paused && <p role="alert">Кампания на паузе. Откройте окно заново для звонка без перезвона.</p>}
    {c.config.phone.attempts > 1 && !c.paused && <label className="check">
      <input type="checkbox" disabled={busy || !!gigaIssue} checked={allowCallback} onChange={e => setForm({ ...form, allowCallback: e.target.checked })} />
      Разрешаю ещё один звонок, только если собеседник сам попросит и укажет время. Подтверждаю согласие на ту же линию, голос, запись, передачу данных и расходы. Окно {c.config.phone.start}–{c.config.phone.end} ({c.config.phone.timezone}).
    </label>}</> : <>
    <p className="muted">{!speechkit && 'Аудио и текст разговора обрабатываются в OpenAI по тарифу API. '}Запись и результат сохранятся на этом Mac.
      {speechkit && ' Без подключения к SpeechKit вызов отменится.'}
      {speechkit && (yandexOnly ? ' При сбое распознавание может продолжить Whisper на Mac.' : ' В стандартном сценарии «Агроцентр» при сбое распознавание может продолжить Whisper на Mac.')}
      {yandexOnly ? ' OpenAI и внешние действия отключены. Запрет звонить проверим на Mac.' : c.config.tools.some(t => t.enabled) ? ' Разрешены включённые внешние инструменты и передача им данных.' : ''}</p>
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
  const preferredRoute = defaultCallRoute(voice, phone)
  const [form, setForm] = useState(() => unconfirmed(preferredRoute, hasVoice ? voice : defaultVoice, crypto.randomUUID()))
  const { callRoute, gigaVoice, request, automatic, allowCallback } = form
  const check = evaluateDial(context, form, Date.now())
  const { giga, gigaSpeechkit, speechkit, speechkitBlocked, yandexOnly, gigaIssue, canStart } = check

  function changeRoute(route: CallRoute, nextVoice?: CampaignVoice) {
    clearWarning()
    setForm(unconfirmed(route, nextVoice ?? gigaVoice, nextVoice ? crypto.randomUUID() : request))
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

  return <Dialog title={launchMode ? 'Запуск кампании' : 'Тестовый звонок'} onClose={close} locked={busy}>
    <div className="test-line" data-ready={phone.registered && phone.online}>
      <span className="test-icon">{phone.registered ? <PhoneCall size={22} /> : <PhoneOff size={22} />}</span>
      <div>
        <h3>Линия {phone.extension}</h3>
        <span>{lineStatus(phone)}</span>
      </div>
      <button className="btn small" onClick={() => busyAction(async () => {
        await api('phone')
        await refresh()
      })}>Обновить</button>
    </div>
    {!c.version ? <div className="notice">Сначала опубликуйте кампанию.</div> : <>
      <p><strong>{c.config.name} · версия {c.version}</strong><br />{giga ? voiceName(gigaVoice) : voiceLabel} · до 3 минут · внутренняя линия</p>
      {!giga && voiceHint}
      {launchMode && <p className="muted">Сейчас доступна одна внутренняя линия. Звонки по загруженной базе отключены.</p>}
      {(!automatic || giga) && <label className="field"><span>Режим тестового звонка</span>
        <select value={callRoute} disabled={busy} onChange={e => changeRoute(e.target.value as typeof callRoute)}>
          <option value="giga-speechkit">SpeechKit → GigaChat Pro → {voiceName(gigaVoice)}{preferredRoute === 'giga-speechkit' ? ' · по умолчанию' : ' · нужна настройка'}</option>
          <option value="giga">GigaAM-v4 → GigaChat Pro → {voiceName(gigaVoice)}{!phone.gigaamConfigured || !phone.gigaChatConfigured || voiceProblem(gigaVoice, phone) ? ' · нужна настройка' : ''}</option>
          <option value="yandex" disabled={!hasVoice || !phone.speechkitConfigured || !phone.yandexDialogConfigured}>SpeechKit → YandexGPT → {voiceLabel}{preferredRoute === 'yandex' ? ' · по умолчанию' : ''}</option>
          <option value="realtime">OpenAI Realtime → {voiceLabel}</option>
          <option value="speechkit" disabled={!hasVoice || !phone.speechkitConfigured}>SpeechKit → OpenAI Realtime → {voiceLabel}</option>
        </select>
        {!giga && speechkitBlocked && <small>Проверьте настройку {!phone.speechkitConfigured ? 'SpeechKit' : 'YandexGPT'} на Mac и обновите статус.</small>}
      </label>}
      {giga && <>
        <label className="field"><span>Голос для этого звонка</span>
          <select value={gigaVoice} disabled={busy} onChange={e => {
            const v = e.target.value
            if (!isCampaignVoice(v)) return
            changeRoute(callRoute, v)
          }}>
            {campaignVoices.map(v => <option key={v} value={v} disabled={!!voiceProblem(v, phone)}>{voiceName(v)}</option>)}
          </select>
          <small>Представится как «{spokenVoiceName(gigaVoice)}». Опубликованная версия сохранится без изменений.</small>
        </label>
        {gigaIssue && <p role="alert" className="notice error">{gigaIssue}</p>}
        <p role="status" className="hint"><span>
          {gigaSpeechkit ? 'Яндекс SpeechKit получит голос собеседника. Озвучка и запись останутся на Mac. ' : 'Распознавание, озвучка и запись останутся на Mac. '}
          GigaChat Pro получит сценарий, текст разговора и подходящие обезличенные примеры ответа.
          {gigaSpeechkit && phone.gigaamConfigured && ' Если SpeechKit задержится, фразу подхватит GigaAM-v4 на Mac. При задержке GigaChat возможен короткий вопрос по теме.'}
        </span></p>
        <p className="muted">В стандартном сценарии «Агроцентр» сначала проверим, с кем обсуждать продажу зерна. После разговора Mac сверит запись и разнесёт предложения по партиям. Спорные условия останутся на проверке. Просьба о перезвоне попадёт в очередь. Без отдельного разрешения автодозвон отключён.</p>
        <p className="muted">Бесплатный тариф GigaChat предназначен для личных некоммерческих тестов.</p>
      </>}
      {speechkit && !giga && <p role="status" className="notice"><span>
        SpeechKit получит речь собеседника, {yandexOnly ? 'YandexGPT' : 'OpenAI Realtime'} — сценарий и текст диалога.
        {c.config.knowledge.length > 0 ? ' В диалог также могут попасть найденные фрагменты базы знаний.' :
          !c.config.tools.length && ' В стандартном сценарии «Агроцентр» модель может получить один обезличенный пример вопроса на реплику.'}
        {!yandexOnly && ' Вне стандартного сценария «Агроцентр» OpenAI также может получить сведения из предыдущего звонка.'}
        {' '}{yandexOnly ? 'Яндекс' : 'OpenAI'} после звонка разберёт текст по схеме полей без аудио.
        {!yandexOnly && ' OpenAI оплачивается по тарифу API.'} Сверх гранта Яндекса возможны списания.
      </span></p>}
      {!approved && <p role="alert">Версия изменилась. Откройте окно запуска заново.</p>}
      {blocked && <div role="alert" className="notice">На этой линии зафиксирован отказ. Звонок заблокирован.</div>}
      {!blocked && onHold && <div role="status" className="notice">Собеседник попросил закончить прошлый разговор. Автоповтор снят. Перед новым звонком проверьте карточку.</div>}
      {dirty && (giga || hasVoice) && <div className="notice">{!giga && voice !== draftVoice && hasDraftVoice
        ? 'В черновике выбран голос «' + voiceName(draftVoice) + '». Чтобы использовать его, опубликуйте изменения.'
        : 'В звонок войдёт опубликованная версия. Сохраните и опубликуйте изменения, чтобы проверить их.'}</div>}
      {(!phone.registered || !phone.online) && <div className="hint"><Signal size={17} />{!phone.online ? 'Запустите локальный SIP-стенд на Mac.' : zoiperSetup + ' Нажмите «Обновить».'}</div>}
      {phone.online && phone.registered && !blocked && approved &&
        <Permissions context={context} form={form} check={check} setForm={setForm} />}
    </>}{info}
    <button className="btn primary" disabled={!canStart} onClick={start}>
      {busy ? <Spin /> : <PhoneOutgoing />}
      {automatic ? 'Запустить с повторами' : giga && allowCallback ? 'Позвонить с правом перезвона' : 'Позвонить один раз'}
    </button>
  </Dialog>
}
